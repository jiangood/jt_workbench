/**
 * 听书跟随：把正在朗读的句子在正文中高亮，并自动滚动到可见区域。
 *
 * <p>书籍阅读的正文在 epub.js 的 iframe 里，专栏阅读在主页面的 .zsxq-post 里；
 * 两处共用这里的文本定位与滚动逻辑。高亮优先使用 CSS Custom Highlight API
 * （Android WebView / Chrome 105+），不可用时只滚动、不标注。</p>
 */

const HIGHLIGHT_NAME = 'jt-speech'
const HIGHLIGHT_CSS = '::highlight(jt-speech){background-color:rgba(255,196,0,.55);color:inherit;}'
const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

/** 根元素 -> {flat, points}；EPUB 章节正文静态，专栏换文章时根元素会变 */
const mapCache = new WeakMap()

function collectText(node, chars, points) {
    for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 3) {
            const value = child.nodeValue || ''
            for (let index = 0; index < value.length; index++) {
                const ch = value[index]
                if (/\s/.test(ch)) continue
                chars.push(ch)
                points.push({node: child, offset: index})
            }
            continue
        }
        if (child.nodeType !== 1) continue
        const tag = String(child.tagName || '').toUpperCase()
        if (SKIP_TAGS.test(tag)) continue
        collectText(child, chars, points)
    }
}

function textMap(doc, root) {
    const target = root || doc.body || doc.documentElement
    if (!target) return null
    let cached = mapCache.get(target)
    if (cached) return cached
    const chars = []
    const points = []
    collectText(target, chars, points)
    cached = {flat: chars.join(''), points}
    mapCache.set(target, cached)
    return cached
}

/**
 * 在文档里找一段文字对应的 Range。
 * @param from 从扁平文本的哪个位置开始找（用于顺序朗读时跳过重复句）
 */
export function findTextRange(doc, root, text, from = 0) {
    try {
        const needle = String(text || '').replace(/\s+/g, '')
        if (!needle || !doc) return null
        const map = textMap(doc, root)
        if (!map || !map.flat) return null
        let index = map.flat.indexOf(needle, Math.max(0, from))
        if (index < 0 && from > 0) index = map.flat.indexOf(needle)
        if (index < 0) return null
        const start = map.points[index]
        const end = map.points[index + needle.length - 1]
        if (!start || !end) return null
        const range = doc.createRange()
        range.setStart(start.node, start.offset)
        range.setEnd(end.node, end.offset + 1)
        return {range, start: index, end: index + needle.length}
    } catch {
        return null
    }
}

function ensureHighlightStyle(doc) {
    try {
        if (!doc || doc.getElementById('jt-speech-highlight-style')) return
        const style = doc.createElement('style')
        style.id = 'jt-speech-highlight-style'
        style.textContent = HIGHLIGHT_CSS
        ;(doc.head || doc.documentElement).appendChild(style)
    } catch {
        /* 文档已卸载 */
    }
}

export function setSpeechHighlight(doc, range) {
    try {
        const view = doc?.defaultView
        const css = view?.CSS
        const HighlightCtor = view?.Highlight || css?.Highlight
        if (!css?.highlights || typeof HighlightCtor !== 'function') return false
        ensureHighlightStyle(doc)
        css.highlights.set(HIGHLIGHT_NAME, new HighlightCtor(range))
        return true
    } catch {
        return false
    }
}

export function clearSpeechHighlight(doc) {
    try {
        doc?.defaultView?.CSS?.highlights?.delete(HIGHLIGHT_NAME)
    } catch {
        /* 忽略 */
    }
}

/**
 * 把 Range 滚动到容器可视区。
 *
 * @param container 外层滚动容器（epub 的 manager.container 或专栏的 reader-view）
 * @param range     正文文档里的 Range
 * @param frame     正文所在的 iframe（书籍阅读）；主文档传 null
 */
export function scrollRangeIntoView(container, range, frame = null) {
    try {
        if (!container || !range) return
        const rect = range.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        const viewportHeight = container.clientHeight
        if (!viewportHeight) return
        let offset
        if (frame) {
            const frameRect = frame.getBoundingClientRect()
            const innerScroll = frame.contentWindow?.scrollY || 0
            offset = (frameRect.top - containerRect.top) + container.scrollTop + innerScroll + rect.top
        } else {
            offset = container.scrollTop + rect.top - containerRect.top
        }
        const relative = offset - container.scrollTop
        const topBand = viewportHeight * 0.12
        const bottomBand = viewportHeight * 0.72
        if (relative >= topBand && relative <= bottomBand) return
        const target = Math.max(0, offset - viewportHeight * 0.32)
        if (typeof container.scrollTo === 'function') {
            container.scrollTo({top: target, behavior: 'smooth'})
        } else {
            container.scrollTop = target
        }
    } catch {
        /* 章节切换 / 文档已卸载 */
    }
}
