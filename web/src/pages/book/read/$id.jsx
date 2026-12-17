import React from 'react'
import {Button, Modal, Spin, message} from 'antd'
import DownloadOutlined from '@ant-design/icons/DownloadOutlined'
import ePub, {EpubCFI} from 'epubjs'
import epubRequest from '../../../components/reader/epubRequest'
import {HttpClient, UrlUtils, getApiOrigin, history} from '@jiangood/open-admin'
import BookReader from '../../../components/reader/BookReader'
import ImageViewer from '../../../components/reader/ImageViewer'
import {
    FONT_STACKS,
    loadPrefs,
    readStorage,
    savePrefs,
    themeOf,
    writeStorage,
} from '../../../components/reader/readerPrefs'
import {chapterProgress} from '../../../components/reader/progress'
import {domToText, openSpeechSettings, splitSpeechText, SpeechPlayer} from '../../../components/reader/speech'
import {
    cancelScroll,
    clearSpeechHighlight,
    findTextRange,
    scrollRangeIntoView,
    setSpeechHighlight,
    textOffsetOf,
} from '../../../components/reader/readerFollow'
import '../../../components/reader/reader.css'
import {downloadBook} from '../download'
import {imageFilename} from '../imagePreview'
import {READING_FLOW_CSS, applyReadingFlow, buildChapterToc} from '../readerFlow'

export const pageMeta = {layout: 'blank', title: '阅读'}

/* ---------------- 偏好 / 常量 ---------------- */

const POS_PREFIX = 'book:reader:pos:'

/**
 * 正文自适应规则：宽表格、长代码、超长链接在窄屏不得撑出横向滚动，
 * 否则右侧边距会被撑破，左右滑动还会把正文带偏。
 *
 * `overflow-anchor: none` 关掉 iframe 内的滚动锚定，避免和 epub.js 的高度补偿叠加
 * （书页往回翻时表现为“过一会儿自己又滚动”）。
 */
const CONTENT_FIT_RULES = {
    'html, body': {
        'overflow-x': 'hidden !important',
        'max-width': '100%',
        'touch-action': 'pan-y',
        'overflow-anchor': 'none',
    },
    'body': {
        'overflow-wrap': 'break-word',
        'word-break': 'break-word',
        'touch-action': 'pan-y',
    },
    'img, svg, video, canvas, iframe': {
        'max-width': '100% !important',
    },
    'table': {
        'max-width': '100% !important',
        'width': 'auto !important',
    },
    'th, td': {
        'white-space': 'normal !important',
        'overflow-wrap': 'break-word',
    },
    'pre': {
        'white-space': 'pre-wrap !important',
        'overflow-wrap': 'anywhere',
    },
}

/**
 * 窄屏正文左右留白：epub.js 会给 body 写死「阅读宽度 / 12」的内边距，
 * 手机竖屏（正文宽 < 600px）每边约 32px，两侧显得空得太多，正文宽度被明显挤窄。
 * 这里只把窄屏收敛到 18px，桌面宽屏保持 epub.js 原留白不变。
 * 用 !important 盖掉 epub.js 写在 body 上的内联 padding；固定版式（pre-paginated）不套用，避免影响整页缩放。
 */
const NARROW_INSET_CSS =
    '@media (max-width: 599px){body{padding-left:18px !important;padding-right:18px !important;}}'

/**
 * 图片（含整页封面）的高度上限，必须按阅读区（外层容器）高度算成像素。
 *
 * 连续滚动模式下 iframe 高度是跟着内容长出来的：在 iframe 里写 `100vh` 会自反馈
 * ——整页封面越高 → iframe 越高 → 上限反而越小，最后把封面压成一条细线（桌面和手机都中招）。
 */
const IMG_LIMIT_FALLBACK = 600

function imageLimitPx(rendition) {
    const stage = rendition?.manager?.container
    const height = Number(stage?.clientHeight || stage?.getBoundingClientRect?.().height)
    if (!Number.isFinite(height) || height <= 0) return IMG_LIMIT_FALLBACK
    return Math.max(160, Math.round(height * 0.95) - 8)
}

/** 把上限写成章节文档上的 CSS 变量，窗口尺寸变化时只刷新变量即可 */
function applyImageLimit(doc, rendition) {
    const limit = `${imageLimitPx(rendition)}px`
    try {
        const root = doc?.documentElement
        if (!root || root.style.getPropertyValue('--rd-img-max') === limit) return
        root.style.setProperty('--rd-img-max', limit)
    } catch {
        /* iframe 尚未就绪：下次渲染再设 */
    }
}

/**
 * 整页封面常写成 `<svg width="100%" height="100%" preserveAspectRatio="none"><image/></svg>`，
 * 按高度收窄后会被拉扁变形。只对「整页仅此一张图」的页面改成等比缩放（居中留白）。
 */
function keepCoverAspect(doc) {
    try {
        const body = doc?.body
        const svg = body?.querySelector('svg')
        if (!svg?.getAttribute('viewBox')) return
        if (String(body.textContent || '').trim()) return
        if (doc.querySelectorAll('img, svg, table, p, h1, h2, h3').length !== 1) return
        if (String(svg.getAttribute('preserveAspectRatio') || '').trim().toLowerCase() !== 'none') return
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    } catch {
        /* 结构异常：保持原书样式 */
    }
}

/** 阅读位置本地兜底：{v: 文件版本, cfi} */
function readLocalPosition(id) {
    try {
        return JSON.parse(readStorage(POS_PREFIX + id) || 'null')
    } catch {
        return null
    }
}

function writeLocalPosition(id, value) {
    writeStorage(POS_PREFIX + id, JSON.stringify(value))
}

/** 文件版本：优先取旧约定 key 里的 uuid（换文件才变），否则退回整条 key */
function fileVersion(book) {
    const key = String(book?.r2Key || '')
    const m = key.match(/book\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\//)
    if (m) return m[1]
    return key || `book-${book?.id || ''}-${book?.size || 0}`
}

function flattenToc(items, depth = 0, out = []) {
    for (const item of items || []) {
        const label = String(item?.label ?? '').replace(/\s+/g, ' ').trim()
        if (label && item?.href) out.push({label, href: item.href, depth})
        if (item?.subitems?.length) flattenToc(item.subitems, depth + 1, out)
    }
    return out
}

/** 按 spine href 找目录标题，供听书通知/悬浮条显示章节名 */
function chapterLabelOf(toc, href) {
    const clean = String(href || '').split('#')[0]
    if (!clean) return ''
    const hit = (toc || []).find(item => String(item.href || '').split('#')[0] === clean)
    return hit?.label || ''
}

function fmtSize(bytes) {
    if (!bytes) return '0 KB'
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 将路径按段编码，保留分隔符 `/` */
function encodePathSegments(path) {
    return String(path || '').split('/').map(encodeURIComponent).join('/')
}

function collapsedCfi(contents, range) {
    const point = range.cloneRange()
    point.collapse(true)
    return contents.cfiFromRange(point)
}

/**
 * 取视口上沿的正文位置：用 caret 命中文字得到精确 CFI（epub.js 默认映射对中文长段落只能精确到段落），
 * 同时给出当前章内的滚动比例，供按章节计算进度。
 */
function viewportAnchor(rendition) {
    try {
        const manager = rendition?.manager
        const container = manager?.container
        const views = manager?.views?.displayed?.() || []
        if (!container || !views.length) return null

        const box = container.getBoundingClientRect()
        const axis = manager.settings?.axis || views.find(view => view.settings?.axis)?.settings?.axis || 'vertical'
        const horizontal = axis === 'horizontal'
        const startSide = horizontal ? 'left' : 'top'
        const endSide = horizontal ? 'right' : 'bottom'
        const sizeSide = horizontal ? 'width' : 'height'
        const edge = box[startSide] + 1
        const view = views.find(item => {
            const rect = item.element?.getBoundingClientRect?.()
            return item.contents?.document && rect && rect[endSide] > edge && rect[startSide] < edge
        })
        if (!view) return null

        const contents = view.contents
        const doc = contents.document
        const frame = (view.iframe || view.element).getBoundingClientRect()
        const frameSize = frame[sizeSide]
        const fraction = frameSize > 0
            ? Math.max(0, Math.min(1, (edge - frame[startSide]) / frameSize))
            : 0
        const boundaryCfi = atEnd => {
            const range = doc.createRange()
            range.selectNodeContents(doc.body || doc.documentElement)
            range.collapse(atEnd)
            return collapsedCfi(contents, range)
        }

        const scrollPos = Math.abs(horizontal ? container.scrollLeft : container.scrollTop)
        const scrollSize = horizontal ? container.scrollWidth : container.scrollHeight
        const viewportSize = horizontal ? container.clientWidth : container.clientHeight
        if (scrollPos <= 1 && !view.section.prev()) {
            return {index: view.section.index, cfi: boundaryCfi(false), fraction: 0}
        }
        if (scrollPos + viewportSize >= scrollSize - 2 && !view.section.next()) {
            return {index: view.section.index, cfi: boundaryCfi(true), fraction: 1}
        }

        const cross = horizontal ? frame.height / 2 : frame.width / 2
        let along = Math.max(0, edge - frame[startSide] + 1)
        const maxScan = Math.min(frameSize, Math.max(48, box[sizeSide] / 3))
        for (let scanned = 0; scanned <= maxScan; scanned += 4, along += 4) {
            const x = horizontal ? along : cross
            const y = horizontal ? cross : along
            let range = doc.caretRangeFromPoint?.(x, y) || null
            if (!range && doc.caretPositionFromPoint) {
                const pos = doc.caretPositionFromPoint(x, y)
                if (pos?.offsetNode) {
                    range = doc.createRange()
                    range.setStart(pos.offsetNode, pos.offset)
                }
            }
            if (!range?.startContainer) continue
            return {index: view.section.index, cfi: collapsedCfi(contents, range), fraction}
        }
    } catch {
        /* 固定布局 / 浏览器不支持 caret 命中：回退 epub.js 的位置映射 */
    }
    return null
}

/** 当前视口上沿开始的正文，用于从正在看的位置开始朗读 */
function visibleReadingText(rendition) {
    try {
        const manager = rendition?.manager
        const container = manager?.container
        const views = manager?.views?.displayed?.() || []
        if (!container || !views.length) return null

        const box = container.getBoundingClientRect()
        const axis = manager.settings?.axis || views.find(view => view.settings?.axis)?.settings?.axis || 'vertical'
        const horizontal = axis === 'horizontal'
        const startSide = horizontal ? 'left' : 'top'
        const endSide = horizontal ? 'right' : 'bottom'
        const sizeSide = horizontal ? 'width' : 'height'
        const edge = box[startSide] + 1
        const view = views.find(item => {
            const rect = item.element?.getBoundingClientRect?.()
            return item.contents?.document && rect && rect[endSide] > edge && rect[startSide] < edge
        }) || views.find(item => item.contents?.document)
        if (!view) return null

        const doc = view.contents.document
        const body = doc.body || doc.documentElement
        const frame = (view.iframe || view.element).getBoundingClientRect()
        const cross = horizontal ? frame.height / 2 : frame.width / 2
        let along = Math.max(0, edge - frame[startSide] + 1)
        const maxScan = Math.min(frame[sizeSide], Math.max(48, box[sizeSide] / 3))
        let hit = null
        for (let scanned = 0; scanned <= maxScan && !hit; scanned += 4, along += 4) {
            const x = horizontal ? along : cross
            const y = horizontal ? along : cross
            hit = doc.caretRangeFromPoint?.(x, y) || null
            if (!hit && doc.caretPositionFromPoint) {
                const pos = doc.caretPositionFromPoint(x, y)
                if (pos?.offsetNode) {
                    hit = doc.createRange()
                    hit.setStart(pos.offsetNode, pos.offset)
                }
            }
            if (hit && !hit.startContainer) hit = null
        }

        const tail = doc.createRange()
        tail.selectNodeContents(body)
        if (hit?.startContainer) {
            try {
                tail.setStart(hit.startContainer, hit.startOffset)
            } catch {
                /* 点在边界外：整章朗读 */
            }
        }
        return {
            index: Number.isInteger(view.section?.index) ? view.section.index : 0,
            text: domToText(tail.cloneContents()),
            anchor: hit?.startContainer ? {node: hit.startContainer, offset: hit.startOffset} : null,
        }
    } catch {
        return null
    }
}

/** 已渲染视图里的章节正文 */
function renderedSectionText(rendition, index) {
    try {
        const views = rendition?.manager?.views?.displayed?.() || []
        const view = views.find(item => item.section?.index === index && item.contents?.document)
        const doc = view?.contents?.document
        return doc ? domToText(doc.body || doc.documentElement) : ''
    } catch {
        return ''
    }
}

/** 章节正文：优先取渲染后的文档，未渲染时按章节文档兜底 */
async function sectionSpeechText(epub, rendition, index) {
    const rendered = renderedSectionText(rendition, index)
    if (rendered.trim()) return rendered
    try {
        const section = epub.spine.get(index)
        if (!section) return ''
        if (!section.document) await section.load(epub.load.bind(epub))
        const doc = section.document
        return doc ? domToText(doc.body || doc.documentElement) : ''
    } catch {
        return ''
    }
}

/** 兜底目录：日期锚点按正文顺序排列，用 CFI 二分查找当前所在章节 */
const cfiTool = new EpubCFI()

function flowAnchorAt(anchors, cfi) {
    if (!anchors?.length) return null
    if (!cfi) return anchors[0]
    let low = 0
    let high = anchors.length - 1
    let hit = 0
    while (low <= high) {
        const mid = (low + high) >> 1
        let compared = 0
        try {
            compared = cfiTool.compare(anchors[mid].cfi, cfi)
        } catch {
            compared = 0
        }
        if (compared <= 0) {
            hit = mid
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return anchors[hit]
}

/** 章节第一个文字节点的 CFI，用于听书后台续读时记录阅读位置 */
function sectionStartCfi(section) {
    try {
        const doc = section?.document
        if (!doc) return null
        const walker = doc.createTreeWalker(doc.body || doc.documentElement, 4)
        let node = null
        while (walker.nextNode()) {
            if (String(walker.currentNode.nodeValue || '').trim()) {
                node = walker.currentNode
                break
            }
        }
        if (!node) return null
        const range = doc.createRange()
        range.setStart(node, 0)
        range.collapse(true)
        return section.cfiFromRange(range) || null
    } catch {
        return null
    }
}

function postJson(path, body) {
    return fetch(UrlUtils.contextPath('/' + path), {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
    }).then(res => res.ok).catch(() => false)
}

async function fetchJson(path) {
    try {
        const res = await fetch(UrlUtils.contextPath('/' + path), {credentials: 'include'})
        if (!res.ok) return null
        const type = res.headers.get('content-type') || ''
        if (!type.includes('json')) return null
        return await res.json()
    } catch {
        return null
    }
}

/** 串行节流上报：相同值不重复发，攒 wait 毫秒再发，离页时 flush；失败自动重试。 */
function createReporter(send, wait, same = (a, b) => a === b) {
    let last
    let pending
    let timer = 0
    let flying = false
    const schedule = () => {
        if (!timer && pending !== undefined) timer = window.setTimeout(flush, wait)
    }
    const flush = () => {
        if (timer) {
            clearTimeout(timer)
            timer = 0
        }
        if (flying || pending === undefined) return
        const value = pending
        pending = undefined
        if (last !== undefined && same(value, last)) return
        flying = true
        Promise.resolve(send(value)).then(ok => {
            if (ok) last = value
            else if (pending === undefined) pending = value
        }).catch(() => {
            if (pending === undefined) pending = value
        }).finally(() => {
            flying = false
            schedule()
        })
    }
    return {
        report(value) {
            if (value === undefined || value === null) return
            if (pending !== undefined && same(value, pending)) return
            pending = value
            schedule()
        },
        flush,
    }
}

/* ---------------- 阅读页 ---------------- */

export default function BookReadPage({params}) {
    const id = params?.id

    const [book, setBook] = React.useState(null)
    const [error, setError] = React.useState('')
    const [loading, setLoading] = React.useState(true)
    const [loadingText, setLoadingText] = React.useState('正在加载书目…')
    const [loadPct, setLoadPct] = React.useState(0)
    const [ready, setReady] = React.useState(false)
    const [nextLoading, setNextLoading] = React.useState(false)

    const [prefs, setPrefs] = React.useState(loadPrefs)
    const [chapter, setChapter] = React.useState('')
    const [toc, setToc] = React.useState([])
    const [tocCurrent, setTocCurrent] = React.useState(-1)
    const [tocOpen, setTocOpen] = React.useState(false)
    const [settingsOpen, setSettingsOpen] = React.useState(false)
    const [imageViewer, setImageViewer] = React.useState(null)
    const [autoSec, setAutoSec] = React.useState(0)
    const [speechStatus, setSpeechStatus] = React.useState('idle')

    const viewRef = React.useRef(null)
    const renditionRef = React.useRef(null)
    const epubRef = React.useRef(null)
    const lastLocRef = React.useRef(null)
    const totalSectionsRef = React.useRef(0)
    const prefsRef = React.useRef(prefs)
    const uiOpenRef = React.useRef(false)
    const reportersRef = React.useRef(null)
    const playerRef = React.useRef(null)
    const speechIndexRef = React.useRef(0)
    const speechLabelRef = React.useRef('')
    const tocRef = React.useRef([])
    const speechPositionRef = React.useRef(null)
    const followRef = React.useRef({section: -1, lastEnd: 0, doc: null})
    /** 兜底排版（硬换行串段 + 日期目录）：{active, anchors, toc} */
    const flowRef = React.useRef({active: false, anchors: [], toc: []})
    /** 最近朗读的句子 / 它的 CFI：回到前台时用它重新定位，避免跳回章首 */
    const lastSpeechRef = React.useRef(null)
    const lastCfiRef = React.useRef(null)
    /** 与书目信息并行发起的 open 请求，避免串行等待两次网络往返 */
    const openRequestRef = React.useRef(null)

    prefsRef.current = prefs
    uiOpenRef.current = tocOpen || settingsOpen || !!imageViewer
    speechLabelRef.current = chapter || ''
    tocRef.current = toc

    React.useEffect(() => {
        savePrefs(prefs)
    }, [prefs])

    React.useEffect(() => {
        document.title = book?.title ? `${book.title} · 阅读` : '阅读'
    }, [book])

    /* ---------- 载入书目：同时并行准备 EPUB 缓存，减少首次打开等待 ---------- */
    React.useEffect(() => {
        let cancelled = false
        setLoading(true)
        setLoadingText('正在加载书目…')
        const openRequest = id
            ? {id, promise: fetchJson(`admin/book/open/${encodeURIComponent(id)}`)}
            : null
        openRequestRef.current = openRequest
        HttpClient.get(`admin/book/info/${id}`).then(rs => {
            if (!cancelled) setBook(rs.data)
        }).catch(e => {
            if (!cancelled) {
                setError(e?.message || '书目加载失败')
                setLoading(false)
            }
        })
        return () => {
            cancelled = true
            if (openRequestRef.current === openRequest) openRequestRef.current = null
        }
    }, [id])

    /* ---------- 当前字号 / 主题写到 epub iframe ---------- */
    const applyContentStyle = React.useCallback(contents => {
        const doc = contents?.document
        if (!doc) return
        const p = prefsRef.current
        const t = themeOf(p)
        try {
            doc.documentElement.style.fontSize = `${p.size}px`
            const paint = (prop, value) => {
                doc.documentElement.style[prop] = value
                if (doc.body) doc.body.style[prop] = value
            }
            paint('color', t.epub.color || '')
            paint('background', t.epub.background || '')
            if (doc.body) {
                doc.body.style.fontFamily = FONT_STACKS[p.family] || ''
                doc.body.style.fontWeight = Number(p.weight) === 400 ? '' : String(p.weight)
            }
        } catch {
            /* iframe 尚未就绪：relocated 后会再刷一次 */
        }
    }, [])

    const applyEpubStyle = React.useCallback((rendition = renditionRef.current) => {
        if (!rendition) return
        const p = prefsRef.current
        const t = themeOf(p)
        try {
            rendition.themes.override('color', t.epub.color || '')
            rendition.themes.override('background', t.epub.background || '')
            rendition.themes.fontSize(`${p.size}px`)
            if (p.family === 'default') rendition.themes.removeOverride('font-family')
            else rendition.themes.font(p.family === 'serif' ? FONT_STACKS.serif : FONT_STACKS.sans)
            if (Number(p.weight) === 400) rendition.themes.removeOverride('font-weight')
            else rendition.themes.override('font-weight', String(p.weight), true)
        } catch {
            /* 主题接口异常按原书样式显示 */
        }
        try {
            rendition.views().forEach(view => {
                if (view?.document) applyContentStyle({document: view.document})
            })
        } catch {
            /* 视图还没渲染 */
        }
    }, [applyContentStyle])

    React.useEffect(() => {
        applyEpubStyle()
    }, [prefs, applyEpubStyle])

    /* ---------- 自动翻页 ---------- */
    React.useEffect(() => {
        if (!ready || !autoSec) return undefined
        const timer = window.setInterval(() => {
            if (document.hidden || uiOpenRef.current) return
            const rendition = renditionRef.current
            if (!rendition) return
            const loc = rendition.currentLocation?.()
            if (loc?.atEnd) {
                setAutoSec(0)
                return
            }
            rendition.next().catch(() => {
            })
        }, autoSec * 1000)
        return () => window.clearInterval(timer)
    }, [ready, autoSec])

    /* ---------- 打开 EPUB ---------- */
    React.useEffect(() => {
        if (!book) return undefined
        if (!id) {
            setError('链接里缺少图书 id')
            setLoading(false)
            return undefined
        }
        if (!book.r2Key) {
            setError('这本书还没有可阅读的内容，回书架点「上传」后即可阅读。')
            setLoading(false)
            return undefined
        }

        const localVersion = fileVersion(book)
        const savedPosition = readLocalPosition(id)

        let disposed = false
        setImageViewer(null)
        flowRef.current = {active: false, anchors: [], toc: []}
        playerRef.current?.stop()
        let latestPosition = null
        let navTocCount = null
        let saveTimer = 0
        let paintTimer = 0
        let themeTimer = 0
        const cleanupFns = []

        const persistLatest = () => {
            if (!latestPosition) return
            writeLocalPosition(id, latestPosition)
            reportersRef.current?.position.report({
                cfi: latestPosition.cfi,
                chapter: latestPosition.chapter,
                progress: latestPosition.progress,
            })
        }

        // 打开即记一次「最近阅读」，待读 → 阅读中；失败不影响阅读
        HttpClient.post(`admin/book/reading/${id}`, null, null, {toastError: false, toastSuccess: false}).catch(() => {
        })

        const run = async () => {
            try {
                setLoading(true)
                setLoadPct(0)
                setLoadingText('正在准备阅读…')

                // 服务端确保 EPUB 已缓存到本地并返回入口 OPF 路径（首次会下载整本，之后命中本地缓存；
                // 请求已与书目信息并行发起，这里直接复用）
                const pendingOpen = openRequestRef.current?.id === id ? openRequestRef.current : null
                const openRs = await (pendingOpen
                    ? pendingOpen.promise
                    : fetchJson(`admin/book/open/${encodeURIComponent(id)}`))
                if (disposed) return
                const openData = openRs?.data || openRs
                if (openRs?.success === false || !openData?.opfPath) {
                    throw new Error(openRs?.message || openData?.message || '准备阅读失败，请稍后重试')
                }

                const version = openData.version || localVersion
                // 换文件后旧位置失效：只恢复同一版本下保存的 CFI / 章节
                const serverMatch = book.readCfiVersion === version
                const localMatch = savedPosition?.v === version
                const startCfi = (serverMatch && book.readCfi) || (localMatch && savedPosition?.cfi) || null
                const startChapter = (serverMatch && book.readChapter)
                    || (localMatch && savedPosition?.chapter) || null

                const positionReporter = createReporter(
                    ({cfi, chapter, progress}) => postJson(`admin/book/position/${id}`, {cfi, chapter, version, progress}),
                    1500,
                    (a, b) => a?.cfi === b?.cfi && a?.chapter === b?.chapter && a?.progress === b?.progress,
                )
                reportersRef.current = {position: positionReporter}
                speechPositionRef.current = (index, href) => {
                    const section = epubRef.current?.spine?.get(index)
                    const cfi = sectionStartCfi(section)
                    const total = totalSectionsRef.current
                    const pct = total > 0 ? chapterProgress(index, 0, total) : 0
                    if (cfi) {
                        latestPosition = {v: version, cfi, chapter: href, progress: pct}
                        writeLocalPosition(id, latestPosition)
                        positionReporter.report({cfi, chapter: href, progress: pct})
                    } else if (latestPosition) {
                        // 拿不到 CFI 时至少把章节记下来，下次从章节开头继续
                        latestPosition = {...latestPosition, chapter: href}
                    }
                }

                const opfUrl = UrlUtils.contextPath(
                    `/admin/book/resource/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${encodePathSegments(openData.opfPath)}`)

                setLoadingText('正在打开…')
                // 客户端内嵌前端与线上 API 跨源：epub.js 的请求必须始终携带会话 Cookie
                const epub = ePub(opfUrl, {
                    openAs: 'opf',
                    requestCredentials: true,
                    requestMethod: epubRequest,
                })
                epubRef.current = epub
                const openBroken = new Promise((_, reject) => {
                    epub.on('openFailed', err => reject(err instanceof Error ? err : new Error('这本书解析失败（不是有效的 EPUB 文件）')))
                })

                // 默认提前 500px 才开始拼下一节；放大到约 1.5 屏，减少滚到底部才看到空白等待
                const preloadOffset = Math.max(1200, Math.min(2400, Math.round((viewRef.current?.clientHeight || 800) * 1.5)))
                const rendition = epub.renderTo(viewRef.current, {
                    width: '100%',
                    height: '100%',
                    spread: 'none',
                    flow: 'scrolled-doc',
                    manager: 'continuous',
                    offset: preloadOffset,
                })
                renditionRef.current = rendition
                applyEpubStyle(rendition)

                /* ---- 连续滚动预加载：提前取下一节文档、样式与图片，并提示等待状态 ---- */
                const PREFETCH_AHEAD = 2
                const MAX_PREFETCH_IMAGES = 8
                const MAX_PREFETCH_STYLES = 4
                const prefetchedSections = new Set()
                const prefetchedImages = new Set()
                const prefetchedStyles = new Set()
                const keepAliveImages = new Set()
                let prefetchTimer = 0
                let prefetchIdle = null
                let nextLoadingShown = false
                let interactive = false

                const cancelPrefetch = () => {
                    if (prefetchTimer) {
                        clearTimeout(prefetchTimer)
                        prefetchTimer = 0
                    }
                    if (prefetchIdle != null) {
                        try {
                            if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(prefetchIdle)
                            else clearTimeout(prefetchIdle)
                        } catch {
                            /* 已取消 */
                        }
                        prefetchIdle = null
                    }
                }

                const resolveAssetUrl = (raw, base) => {
                    const value = String(raw || '').trim()
                    if (!value || value.startsWith('#') || /^(?:data|blob|javascript):/i.test(value)) return null
                    try {
                        const url = new URL(value, base || window.location.href)
                        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
                        return url.href
                    } catch {
                        return null
                    }
                }

                const prefetchStyle = url => {
                    if (!url || prefetchedStyles.has(url)) return
                    prefetchedStyles.add(url)
                    let sameOrigin = false
                    try {
                        sameOrigin = new URL(url).origin === getApiOrigin()
                    } catch {
                        /* 非法地址：跳过 */
                    }
                    try {
                        fetch(url, {
                            credentials: sameOrigin ? 'include' : 'omit',
                            priority: 'low',
                        }).catch(() => {
                            prefetchedStyles.delete(url)
                        })
                    } catch {
                        prefetchedStyles.delete(url)
                    }
                }

                const warmSectionResources = section => {
                    if (disposed) return
                    const doc = section?.document
                    if (!doc) return
                    const base = section.url || window.location.href
                    let styles = 0
                    try {
                        for (const link of Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'))) {
                            if (styles >= MAX_PREFETCH_STYLES) break
                            const url = resolveAssetUrl(link.getAttribute('href'), base)
                            if (!url) continue
                            prefetchStyle(url)
                            styles += 1
                        }
                    } catch {
                        /* 文档结构异常：忽略样式预取 */
                    }
                    let images = 0
                    try {
                        for (const el of Array.from(doc.querySelectorAll('img[src], image'))) {
                            if (images >= MAX_PREFETCH_IMAGES) break
                            const isSvg = el.tagName.toLowerCase() === 'image'
                            const raw = isSvg
                                ? (el.getAttribute('href') || el.getAttribute('xlink:href') || '')
                                : (el.getAttribute('src') || '')
                            const url = resolveAssetUrl(raw, base)
                            if (!url || prefetchedImages.has(url)) continue
                            prefetchedImages.add(url)
                            images += 1
                            const img = new Image()
                            img.decoding = 'async'
                            try {
                                img.fetchPriority = 'low'
                            } catch {
                                /* 老浏览器忽略 */
                            }
                            const release = () => keepAliveImages.delete(img)
                            img.onload = release
                            img.onerror = release
                            keepAliveImages.add(img)
                            img.src = url
                        }
                    } catch {
                        /* 文档结构异常：忽略图片预取 */
                    }
                }

                const prefetchSection = section => {
                    if (disposed || !section) return
                    const index = section.index
                    if (prefetchedSections.has(index)) return
                    prefetchedSections.add(index)
                    try {
                        // 与 epub.js 渲染走同一条 load 路径：文档缓存到 section.contents 后，
                        // 滚动拼接下一节时不用再等章节 XHR，直接生成 iframe。
                        section.load(epub.load.bind(epub)).then(() => {
                            if (!disposed) warmSectionResources(section)
                        }, () => {
                            prefetchedSections.delete(index)
                        })
                    } catch {
                        prefetchedSections.delete(index)
                    }
                }

                const prefetchFrom = index => {
                    if (disposed) return
                    let section = epub.spine?.get?.(index)
                    if (!section) return
                    for (let i = 0; i < PREFETCH_AHEAD; i++) {
                        section = section.next?.()
                        if (!section) break
                        prefetchSection(section)
                    }
                }

                const schedulePrefetch = index => {
                    if (disposed) return
                    cancelPrefetch()
                    const run = () => {
                        prefetchIdle = null
                        prefetchFrom(index)
                    }
                    if (typeof window.requestIdleCallback === 'function') {
                        try {
                            prefetchIdle = window.requestIdleCallback(run, {timeout: 600})
                            return
                        } catch {
                            /* 回退到定时器 */
                        }
                    }
                    prefetchTimer = window.setTimeout(() => {
                        prefetchTimer = 0
                        run()
                    }, 120)
                }

                /** 下一节是否处于「已触发加载、尚未渲染完成」状态（图片多的章节会一直等到图片加载完） */
                const isNextPending = () => {
                    const manager = rendition.manager
                    const container = manager?.container
                    const views = manager?.views
                    const all = views?.all?.() || []
                    const last = views?.last?.()
                    if (!container || !last) return false
                    // epub.js 已把下一节 view 插进来，正在加载章节文档/图片
                    if (!last.displayed) return true
                    const next = last.section?.next?.()
                    if (!next) return false
                    const nextView = all.find(view => view.section?.index === next.index)
                    if (nextView) return !nextView.displayed
                    // 已滚到预加载触发区间内，epub.js 即将/正在拼下一节
                    const distance = container.scrollHeight - container.scrollTop - container.clientHeight
                    return distance <= preloadOffset + 2
                }

                const updateNextHint = () => {
                    if (disposed || !interactive) return
                    const pending = isNextPending()
                    if (pending) {
                        if (!nextLoadingShown) {
                            nextLoadingShown = true
                            setNextLoading(true)
                        }
                    } else if (nextLoadingShown) {
                        nextLoadingShown = false
                        setNextLoading(false)
                    }
                }
                cleanupFns.push(() => {
                    cancelPrefetch()
                    keepAliveImages.forEach(img => {
                        img.onload = null
                        img.onerror = null
                    })
                    keepAliveImages.clear()
                    if (nextLoadingShown) {
                        nextLoadingShown = false
                        setNextLoading(false)
                    }
                })

                const go = dir => {
                    const current = renditionRef.current
                    if (!current) return
                    try {
                        const task = dir === 'next' ? current.next() : current.prev()
                        task?.catch?.(() => {
                        })
                    } catch {
                        /* 到书首 / 书末 */
                    }
                }

                /* ---- EPUB 图片兜底：相对路径 / 大小写 / 编码不一致时按 archive 逐张重解析 ---- */
                const resolveEpubImage = async (raw, chapterHref) => {
                    const chapterDir = String(chapterHref || '').includes('/')
                        ? chapterHref.slice(0, chapterHref.lastIndexOf('/') + 1) : ''
                    const tidy = path => {
                        const out = []
                        for (const part of path.split('/')) {
                            if (!part || part === '.') continue
                            if (part === '..') out.pop()
                            else out.push(part)
                        }
                        return out.join('/')
                    }
                    const bare = raw.split(/[?#]/)[0]
                    const variants = new Set([tidy(chapterDir + bare), tidy(bare)])
                    try {
                        variants.add(tidy(chapterDir + decodeURIComponent(bare)))
                    } catch {
                        /* 非法百分号编码：按原样试 */
                    }
                    const archive = epubRef.current?.archive
                    if (!archive) return null
                    for (const rel of variants) {
                        if (!rel || !epubRef.current) continue
                        const abs = epubRef.current.resolve(rel, false)
                        if (!abs) continue
                        try {
                            const url = await archive.createUrl(abs)
                            if (typeof url === 'string' && url) return url
                        } catch {
                            /* 不在 zip 里：试下一个候选 */
                        }
                    }
                    return null
                }

                const openImagePreview = (src, alt) => {
                    if (disposed || !src) return
                    setImageViewer({
                        src,
                        alt: alt || '图片',
                        name: imageFilename(src, alt || '图片'),
                    })
                }

                /** 章节 iframe 内的图片点击：弹出大图预览（事件委托，兼容后加载的图片） */
                const bindImagePreview = contents => {
                    const doc = contents?.document
                    if (!doc || doc.__jtImagePreviewBound) return
                    doc.__jtImagePreviewBound = true
                    doc.addEventListener('click', e => {
                        if (disposed) return
                        const el = e.target?.closest?.('img, image')
                        if (!el || el.getAttribute('data-rd-img') === 'missing') return
                        const isSvg = el.tagName.toLowerCase() === 'image'
                        let src = isSvg
                            ? String(el.getAttribute('href') || el.getAttribute('xlink:href') || '')
                            : String(el.currentSrc || el.getAttribute('src') || '')
                        src = src.trim()
                        if (!src || /^javascript:/i.test(src)) return
                        try {
                            src = new URL(src, doc.baseURI).href
                        } catch {
                            /* 保留原地址 */
                        }
                        e.preventDefault()
                        e.stopPropagation()
                        openImagePreview(src, el.getAttribute('alt') || el.getAttribute('aria-label') || '')
                    })
                }

                const fixContentImages = contents => {
                    const doc = contents?.document
                    if (!doc) return
                    applyImageLimit(doc, rendition)
                    try {
                        contents.addStylesheetRules?.({
                            img: {
                                'max-height': 'var(--rd-img-max, none) !important',
                                'object-fit': 'contain',
                                cursor: 'zoom-in',
                            },
                            svg: {'max-height': 'var(--rd-img-max, none) !important'},
                            'svg image, image': {cursor: 'zoom-in'},
                            'img[data-rd-img="missing"]': {
                                'min-height': '64px',
                                'min-width': '64px',
                                background: 'rgba(127,127,127,.12)',
                                'border-radius': '4px',
                                cursor: 'default',
                            },
                        })
                    } catch {
                        /* 老版本没有 addStylesheetRules */
                    }
                    bindImagePreview(contents)
                    keepCoverAspect(doc)
                    const chapterHref = epubRef.current?.spine?.get(contents.sectionIndex)?.href || ''
                    for (const el of Array.from(doc.querySelectorAll('img, image'))) {
                        const isSvg = el.tagName.toLowerCase() === 'image'
                        const raw = String(el.getAttribute(isSvg ? 'xlink:href' : 'src') || el.getAttribute('href') || '').trim()
                        if (!raw || /^(?:blob:|data:|https?:)/i.test(raw)) continue
                        // archive 模式下按 zip 条目兜底解析；unpacked 模式资源已按真实路径服务，交给浏览器正常加载
                        if (!epubRef.current?.archive) continue
                        resolveEpubImage(raw, chapterHref).then(url => {
                            if (disposed) return
                            if (!url) {
                                el.setAttribute('data-rd-img', 'missing')
                                return
                            }
                            if (isSvg) {
                                el.setAttribute('href', url)
                                el.setAttribute('xlink:href', url)
                            } else {
                                el.setAttribute('src', url)
                            }
                            el.setAttribute('data-rd-img', 'ok')
                        })
                    }
                }

                /** 自制 EPUB 兜底排版：硬换行串段，日期行作为章节锚点生成目录 */
                const activateReadingFlow = (contents, flow) => {
                    try {
                        const section = epubRef.current?.spine?.get(contents.sectionIndex)
                        if (!section) return
                        const anchors = flow.markers.map(marker => {
                            let cfi = null
                            try {
                                cfi = section.cfiFromElement(marker.node)
                            } catch {
                                cfi = null
                            }
                            return {id: marker.id, day: marker.day, month: marker.month, cfi}
                        }).filter(marker => marker.cfi)
                        flowRef.current = {
                            active: true,
                            sectionIndex: contents.sectionIndex,
                            anchors,
                            toc: [],
                        }
                        maybeBuildFlowToc()
                    } catch {
                        /* 兜底排版异常不影响正常阅读 */
                    }
                }

                /**
                 * 只有整本书一节、原目录几乎为空（自制 EPUB 常只有一条「正文」）时，
                 * 才用日期行重建目录；正常分章的书继续用原书目录。
                 */
                const maybeBuildFlowToc = () => {
                    const flow = flowRef.current
                    if (!flow.active || flow.toc?.length) return
                    if ((epubRef.current?.spine?.spineItems?.length || 0) > 1) return
                    if ((flow.anchors?.length || 0) < 3) return
                    if (navTocCount != null && navTocCount > 1) return
                    const section = epubRef.current?.spine?.get(flow.sectionIndex)
                    if (!section?.href) return
                    const toc = buildChapterToc(flow.anchors, section.href)
                    flowRef.current = {...flow, toc}
                    setToc(toc)
                }

                const scheduleEpubStyle = () => {
                    if (themeTimer) return
                    themeTimer = window.setTimeout(() => {
                        themeTimer = 0
                        if (!disposed) applyEpubStyle()
                    }, 150)
                }

                rendition.hooks.content.register(contents => {
                    const doc = contents?.document
                    if (!doc) return
                    try {
                        if (doc.defaultView?.frameElement) doc.defaultView.frameElement.style.touchAction = 'pan-y'
                        contents.addStylesheetRules?.(CONTENT_FIT_RULES)
                        // 固定版式是整页缩放排版，不能再加正文内边距
                        if (rendition.layout?.()?.name !== 'pre-paginated') {
                            contents.addStylesheetCss?.(NARROW_INSET_CSS, 'jt-reader-inset')
                        }
                    } catch {
                        /* 跨域 / 异常：忽略滚动样式兜底 */
                    }
                    applyContentStyle(contents)
                    fixContentImages(contents)
                    // 硬换行 / 单篇导出的 EPUB：串成正常段落，并从日期行生成章节锚点
                    const flow = applyReadingFlow(doc)
                    if (flow.wrapped) contents.addStylesheetCss?.(READING_FLOW_CSS, 'jt-reader-flow')
                    if (flow.wrapped || flow.markers.length >= 3) activateReadingFlow(contents, flow)
                })

                /* ---- 目录：把 href 映射到 spine 序号，用于高亮当前章 ---- */
                const nav = await Promise.race([epub.loaded.navigation.catch(() => null), openBroken])
                const tocItems = flattenToc(nav?.toc)
                navTocCount = tocItems.length
                // 兜底目录已生成时不再用原书（往往只有一条「正文」）的目录覆盖
                if (!flowRef.current.toc?.length) setToc(tocItems)
                const spineIndex = href => {
                    if (!href) return -1
                    const clean = String(href).split('#')[0]
                    try {
                        let section = epub.spine.get(href) || epub.spine.get(clean)
                        if (!section) {
                            const name = clean.split('/').pop()
                            section = epub.spine.spineItems.find(item =>
                                String(item.href).split('#')[0].split('/').pop() === name)
                        }
                        return Number.isInteger(section?.index) ? section.index : -1
                    } catch {
                        return -1
                    }
                }
                const tocIndexed = tocItems
                    .map(item => ({...item, index: spineIndex(item.href)}))
                    .filter(item => item.index >= 0)
                    .sort((a, b) => a.index - b.index)
                totalSectionsRef.current = epub.spine?.spineItems?.length || 0

                const paintLocation = loc => {
                    if (disposed) return
                    if (loc) lastLocRef.current = loc
                    if (paintTimer) return
                    paintTimer = window.setTimeout(() => {
                        paintTimer = 0
                        if (disposed) return
                        const current = lastLocRef.current
                        const anchor = viewportAnchor(rendition)
                        const index = Number.isInteger(anchor?.index)
                            ? anchor.index
                            : (Number.isInteger(current?.start?.index) ? current.start.index : 0)
                        const cfi = anchor?.cfi || current?.start?.cfi
                        const total = totalSectionsRef.current
                        const fraction = Number.isFinite(anchor?.fraction) ? anchor.fraction : 0

                        let pct = 0
                        if (total > 0) pct = chapterProgress(index, fraction, total)

                        const flow = flowRef.current
                        if (flow?.active && flow.anchors?.length && flow.toc?.length) {
                            // 单篇导出的书：同一章节里还有日期分节，按 CFI 找当前所在日期
                            const flowAnchor = flowAnchorAt(flow.anchors, cfi)
                            setChapter(flowAnchor?.day || '')
                            setTocCurrent(flowAnchor ? (flowAnchor.tocIndex ?? 0) : 0)
                        } else {
                            let hit = null
                            for (const item of tocIndexed) {
                                if (item.index <= index) hit = item
                                else break
                            }
                            setChapter(hit?.label || (totalSectionsRef.current ? `第 ${index + 1} 节` : ''))
                            setTocCurrent(hit ? tocIndexed.indexOf(hit) : -1)
                        }

                        if (cfi) {
                            const sectionHref = epubRef.current?.spine?.get(index)?.href || null
                            latestPosition = {v: version, cfi, chapter: sectionHref, progress: pct}
                            if (saveTimer) clearTimeout(saveTimer)
                            saveTimer = window.setTimeout(() => {
                                saveTimer = 0
                                if (!disposed) persistLatest()
                            }, 600)
                        }
                    }, 120)
                }

                rendition.on('relocated', loc => {
                    if (disposed) return
                    lastLocRef.current = loc
                    paintLocation(loc)
                    scheduleEpubStyle()
                    updateNextHint()
                })
                rendition.on('rendered', section => {
                    if (disposed) return
                    schedulePrefetch(section?.index)
                    updateNextHint()
                })
                rendition.on('resized', () => {
                    // 阅读区高度变了：图片上限跟着变，避免沿用旧的像素上限
                    try {
                        rendition.views().forEach(view => {
                            applyImageLimit(view?.document, rendition)
                            keepCoverAspect(view?.document)
                        })
                    } catch {
                        /* 视图还没渲染 */
                    }
                    paintLocation(lastLocRef.current)
                    updateNextHint()
                })

                // 手机触摸滚动不一定会触发 epub.js 的 relocated；直接监听外层滚动容器补算视口锚点。
                const scroller = rendition.manager?.container
                const onScroll = () => {
                    paintLocation(lastLocRef.current)
                    updateNextHint()
                }
                scroller?.addEventListener('scroll', onScroll, {passive: true})
                cleanupFns.push(() => scroller?.removeEventListener('scroll', onScroll))

                const onKey = e => {
                    if (uiOpenRef.current) return
                    const tag = e.target?.tagName?.toLowerCase()
                    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp'
                        || (e.key === ' ' && e.shiftKey)) {
                        e.preventDefault()
                        go('prev')
                    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown'
                        || e.key === ' ') {
                        e.preventDefault()
                        go('next')
                    }
                }
                window.addEventListener('keydown', onKey)
                cleanupFns.push(() => window.removeEventListener('keydown', onKey))
                rendition.on('keydown', e => {
                    if (uiOpenRef.current) return
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp'
                        || (e.key === ' ' && e.shiftKey)) go('prev')
                    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown'
                        || e.key === ' ') go('next')
                })

                /* ---- 恢复上次阅读位置（云端优先，本地兜底） ---- */
                setLoadingText('正在恢复阅读位置…')
                let restored = false
                let restoredCfi = null
                if (startCfi) {
                    try {
                        await rendition.display(startCfi)
                        restored = true
                        restoredCfi = startCfi
                    } catch {
                        /* CFI 失效：退回章节开头 */
                    }
                }
                if (!restored && startChapter) {
                    try {
                        await rendition.display(startChapter)
                        restored = true
                    } catch {
                        /* 章节已不存在：回第一页 */
                    }
                }
                if (!restored) await rendition.display()
                if (disposed) return

                // 连续滚动模式首屏布局完成前，CFI 定位可能被归零：等一帧后再定位一次。
                if (restoredCfi) {
                    await new Promise(resolve => window.setTimeout(resolve, 160))
                    if (disposed) return
                    try {
                        await rendition.display(restoredCfi)
                    } catch {
                        /* 二次定位失败：保留章节开头 */
                    }
                }

                paintLocation(rendition.currentLocation?.() || null)
                applyEpubStyle(rendition)
                interactive = true
                setReady(true)
                setLoading(false)
                window.setTimeout(updateNextHint, 0)
            } catch (err) {
                if (disposed || err?.name === 'AbortError') return
                setError(err?.message || '打开 EPUB 失败')
                setLoading(false)
            }
        }

        run()

        const flushAll = () => {
            persistLatest()
            try {
                reportersRef.current?.position.flush()
            } catch {
                /* 忽略 */
            }
        }
        const onPageHide = () => flushAll()
        const onVisibilityChange = () => {
            if (document.visibilityState === 'hidden') {
                flushAll()
                return
            }
            // 听书在后台续读时页面可能没有翻页，回到前台后跟随到当前朗读的句子
            const player = playerRef.current
            const rendition = renditionRef.current
            if (!player?.active || !rendition) return
            const sectionIndex = speechIndexRef.current
            const section = epubRef.current?.spine?.get(sectionIndex)
            if (!section) return
            const shown = (rendition.manager?.views?.displayed?.() || [])
                .some(view => view.section?.index === sectionIndex && view.contents?.document)
            if (shown) {
                // 同一章节：不要重新 display（会跳回章首再滚回来），等前台布局稳定后只把当前句重新定位一次
                window.setTimeout(() => {
                    if (!player.active) return
                    const current = lastSpeechRef.current
                    if (current?.text && current.section === speechIndexRef.current) {
                        handleSpeechChunk(current.text)
                    }
                }, 120)
                return
            }
            // 后台已续读到别的章节：直接定位到当前句所在的 CFI，没有就退回章节开头
            const cfi = lastCfiRef.current?.section === sectionIndex ? lastCfiRef.current.cfi : null
            try {
                const displayed = rendition.display(cfi || section.href)
                if (displayed?.then) {
                    displayed.then(() => {
                        if (!player.active) return
                        const current = lastSpeechRef.current
                        if (current?.text && current.section === speechIndexRef.current) {
                            handleSpeechChunk(current.text)
                        }
                    }).catch(() => {
                        /* 章节已不可用：保持当前位置 */
                    })
                }
            } catch {
                /* 章节已不可用：保持当前位置 */
            }
        }
        window.addEventListener('pagehide', onPageHide)
        document.addEventListener('visibilitychange', onVisibilityChange)

        return () => {
            disposed = true
            flushAll()
            window.removeEventListener('pagehide', onPageHide)
            document.removeEventListener('visibilitychange', onVisibilityChange)
            if (saveTimer) clearTimeout(saveTimer)
            if (paintTimer) clearTimeout(paintTimer)
            if (themeTimer) clearTimeout(themeTimer)
            cleanupFns.forEach(fn => {
                try {
                    fn()
                } catch {
                    /* 已销毁 */
                }
            })
            try {
                renditionRef.current?.destroy()
            } catch {
                /* 已销毁 */
            }
            renditionRef.current = null
            try {
                epubRef.current?.destroy()
            } catch {
                /* 已销毁 */
            }
            epubRef.current = null
            lastLocRef.current = null
            latestPosition = null
            reportersRef.current = null
            speechPositionRef.current = null
        }
    }, [book, id, applyEpubStyle, applyContentStyle])

    /* ---------- 交互 ---------- */

    const openBookmark = href => {
        setTocOpen(false)
        playerRef.current?.stop()
        try {
            renditionRef.current?.display(href)?.catch?.(() => {
            })
        } catch {
            /* 目录项失效 */
        }
    }

    /** 设置抽屉回传完整偏好：宽度变化时让 epub.js 重排 */
    const applyPrefs = next => {
        const widthChanged = next.width !== prefs.width
        setPrefs(next)
        if (!widthChanged) return
        window.setTimeout(() => {
            try {
                renditionRef.current?.resize()
            } catch {
                /* 等下一次窗口变化自然重排 */
            }
        }, 120)
    }

    /* ---------- 听书（Android 原生 TTS） ---------- */

    const startSpeech = React.useCallback(() => {
        const player = playerRef.current
        const rendition = renditionRef.current
        if (!player || !rendition) return
        if (!player.supported) {
            message.warning('当前客户端不支持语音朗读')
            return
        }
        const start = visibleReadingText(rendition)
        const chunks = splitSpeechText(start?.text)
        if (!chunks.length) {
            message.info('当前章节没有可朗读的文字')
            return
        }
        speechIndexRef.current = Number.isInteger(start?.index) ? start.index : 0
        // 让第一句从视口位置往后找，避免命中章节里更早的同名句子而先滚错位置
        const views = rendition.manager?.views?.displayed?.() || []
        const view = views.find(item => item.section?.index === speechIndexRef.current && item.contents?.document)
        const startDoc = view?.contents?.document
        if (startDoc) {
            const startRoot = startDoc.body || startDoc.documentElement
            followRef.current = {
                section: speechIndexRef.current,
                lastEnd: start?.anchor
                    ? textOffsetOf(startDoc, startRoot, start.anchor.node, start.anchor.offset)
                    : 0,
                doc: startDoc,
            }
        }
        lastSpeechRef.current = null
        lastCfiRef.current = null
        player.start(chunks, speechLabelRef.current)
    }, [])

    /** 一章读完自动续读下一章，直到书末或被停止 */
    const speakNextChapter = React.useCallback(async () => {
        const player = playerRef.current
        if (!player?.active) return
        const rendition = renditionRef.current
        const epub = epubRef.current
        if (!rendition || !epub) {
            player.stop()
            return
        }
        const total = epub.spine?.spineItems?.length || 0
        let index = speechIndexRef.current
        while (player.active && index + 1 < total) {
            index += 1
            const section = epub.spine.get(index)
            if (!section) break
            speechIndexRef.current = index
            // 锁屏/后台时 rendition.display 可能被浏览器的渲染节流卡住，
            // 因此先直接解析章节文档取正文，再把翻页作为非阻塞的界面跟随。
            const text = await sectionSpeechText(epub, rendition, index)
            if (!player.active) return
            speechPositionRef.current?.(index, section.href)
            const chunks = splitSpeechText(text)
            if (chunks.length) {
                if (!document.hidden) {
                    // 前台阅读时先翻页，保证第一句的高亮能找到对应视图；
                    // 后台渲染可能被节流，锁屏时直接续读，回到前台再跟随。
                    try {
                        await rendition.display(section.href)
                    } catch {
                        /* 翻页失败不阻断朗读 */
                    }
                    if (!player.active) return
                }
                player.append(chunks, chapterLabelOf(tocRef.current, section.href) || `第 ${index + 1} 节`)
                return
            }
            try {
                await rendition.display(section.href)
            } catch {
                break
            }
            if (!player.active) return
        }
        player.stop()
        message.info('已读完这本书')
    }, [])

    const toggleSpeech = React.useCallback(() => {
        const player = playerRef.current
        if (!player) return
        if (player.active) player.toggle()
        else startSpeech()
    }, [startSpeech])

    const stopSpeech = React.useCallback(() => {
        playerRef.current?.stop()
    }, [])

    const changeSpeechRate = React.useCallback(rate => {
        playerRef.current?.setRate(rate)
    }, [])

    const changeSpeechVolume = React.useCallback(volume => {
        playerRef.current?.setVolume(volume)
    }, [])

    const handleSpeechError = React.useCallback((msg, code) => {
        if (code === 'no-engine' || code === 'no-voice') {
            Modal.confirm({
                title: code === 'no-engine' ? '未安装可用的语音引擎' : '缺少中文语音包',
                content: msg,
                okText: '去系统设置',
                cancelText: '取消',
                onOk: openSpeechSettings,
            })
        } else {
            message.error(msg)
        }
    }, [])

    /** 高亮正在朗读的句子，并把阅读视口滚到它附近 */
    const handleSpeechChunk = React.useCallback((text) => {
        if (text) {
            lastSpeechRef.current = {text, section: speechIndexRef.current}
        } else {
            lastSpeechRef.current = null
            lastCfiRef.current = null
        }
        const rendition = renditionRef.current
        if (!rendition) return
        const views = rendition.manager?.views?.displayed?.() || []
        if (!text) {
            cancelScroll(rendition.manager?.container)
            views.forEach(view => clearSpeechHighlight(view.contents?.document))
            if (followRef.current.doc) clearSpeechHighlight(followRef.current.doc)
            followRef.current = {section: -1, lastEnd: 0, doc: null}
            return
        }
        const sectionIndex = speechIndexRef.current
        const view = views.find(item => item.section?.index === sectionIndex && item.contents?.document)
        if (!view) return
        const doc = view.contents.document
        const root = doc.body || doc.documentElement
        if (!root) return
        if (followRef.current.section !== sectionIndex || followRef.current.doc !== doc) {
            if (followRef.current.doc && followRef.current.doc !== doc) {
                clearSpeechHighlight(followRef.current.doc)
            }
            followRef.current = {section: sectionIndex, lastEnd: 0, doc}
        }
        const from = Math.max(0, followRef.current.lastEnd - 40)
        const hit = findTextRange(doc, root, text, from)
        if (!hit) return
        followRef.current.lastEnd = hit.end
        setSpeechHighlight(doc, hit.range)
        scrollRangeIntoView(rendition.manager?.container, hit.range, view.iframe || view.element)
        try {
            lastCfiRef.current = {section: sectionIndex, cfi: collapsedCfi(view.contents, hit.range)}
        } catch {
            lastCfiRef.current = null
        }
    }, [])

    React.useEffect(() => {
        const player = new SpeechPlayer({
            onState: setSpeechStatus,
            onDrained: () => {
                void speakNextChapter()
            },
            onNotice: msg => message.info(msg),
            onError: handleSpeechError,
            onChunk: handleSpeechChunk,
        })
        playerRef.current = player
        return () => {
            player.stop()
            playerRef.current = null
        }
    }, [speakNextChapter, handleSpeechError, handleSpeechChunk])

    /* ---------- 渲染 ---------- */

    const title = book?.title || book?.filename || '阅读'
    // 阅读时以章节名为主，作者不占顶栏空间
    const subtitle = chapter || ''

    return <BookReader
        title={title}
        subtitle={subtitle}
        backTitle='返回书架'
        onBack={() => history.push('/book/shelf')}
        toc={toc}
        tocOpen={tocOpen}
        onOpenToc={() => setTocOpen(true)}
        onCloseToc={() => setTocOpen(false)}
        tocCurrent={tocCurrent}
        onSelectToc={item => openBookmark(item.href)}
        tocEmptyText='这本书没有目录信息，向上/向下滚动即可继续阅读'
        menuItems={book?.r2Key ? [{
            key: 'download',
            label: '下载 EPUB',
            icon: <DownloadOutlined/>,
            onClick: () => downloadBook(book),
        }] : []}
        prefs={prefs}
        onChangePrefs={applyPrefs}
        settingsOpen={settingsOpen}
        onSettingsOpenChange={setSettingsOpen}
        autoSec={autoSec}
        onAutoSecChange={setAutoSec}
        settingsTip={<>
            上下滚动阅读：滚轮 / 触控板 / 触摸滑动，方向键上下或翻页键滚动一屏。<br/>
            阅读位置会自动保存，换设备可继续读。
        </>}
        speechStatus={speechStatus}
        onSpeechToggle={toggleSpeech}
        onSpeechStop={stopSpeech}
        onSpeechRateChange={changeSpeechRate}
        onSpeechVolumeChange={changeSpeechVolume}
    >
        <>
            <div className='reader-stage'>
                <div className='reader-view' ref={viewRef}/>

                {loading && <div className='reader-mask'>
                    <Spin/>
                    <div className='reader-mask-title'>{title}</div>
                    <div className='reader-mask-text'>{loadingText}</div>
                    {loadPct > 0 && loadPct < 100 && <div className='reader-mask-bar'>
                        <div style={{width: `${loadPct}%`}}/>
                    </div>}
                </div>}

                {!loading && error && <div className='reader-mask'>
                    <div className='reader-error-box'>
                        <h2>无法打开这本书</h2>
                        <p>{error}</p>
                        <Button type='primary' onClick={() => history.push('/book/shelf')}>返回书架</Button>
                        <Button style={{marginLeft: 8}} onClick={() => window.location.reload()}>重试</Button>
                    </div>
                </div>}

                {!loading && !error && nextLoading && <div className='reader-next-loading' role='status'>
                    <Spin size='small'/>
                    <span>正在加载下一页…</span>
                </div>}
            </div>

            {imageViewer && <ImageViewer src={imageViewer.src}
                                        alt={imageViewer.alt}
                                        name={imageViewer.name}
                                        onClose={() => setImageViewer(null)}/>}
        </>
    </BookReader>
}
