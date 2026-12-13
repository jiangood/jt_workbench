/**
 * 兜底排版：有些自制 EPUB 把整本书导成「一篇正文 + 逐行 <p>」，
 * 每个视觉换行都成了一个段落（行尾停在半句话中间），目录也只有一条「正文」。
 *
 * 这里做两件事，全部只在浏览器端处理：
 * 1. 识别硬换行的「伪段落」，把它们串成正常段落（只加 class、去掉行间空白，
 *    不移动/合并文字节点，因此已保存的阅读位置 CFI 仍然有效）；
 * 2. 把日期行（如 2018-02-06 18:44）当作章节锚点，供阅读页生成目录。
 *
 * 只对「行尾大多是半句话」的文档生效，正常排版的书籍不会命中。
 */

const FINAL_PUNCT = /[。！？!?…]/
const CLOSERS = /["'”’）)】》」』]/
/** 段落里出现这些元素时不算纯文本行（只检查直接子元素，正常排版不会把块级元素塞进 <p>） */
const BLOCK_TAGS = new Set(['IMG', 'SVG', 'IMAGE', 'TABLE', 'DIV', 'SECTION', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'VIDEO', 'AUDIO', 'IFRAME'])
/** 独占一行的日期 / 日期时间：作为章节锚点 */
const DATE_LINE = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/

const MIN_LINES = 60
const MIN_PAIRS = 40
const WRAP_RATIO = 0.35
const MIN_MEDIAN_LENGTH = 30
const MAX_MEDIAN_LENGTH = 70
const MIN_WRAP_LINE_LENGTH = 30

function pad2(value) {
    return String(value).padStart(2, '0')
}

/** 行尾有效的字符（忽略收尾的引号 / 括号） */
function lastChar(text) {
    let value = String(text || '').trim()
    while (value && CLOSERS.test(value[value.length - 1])) value = value.slice(0, -1).trim()
    return value ? value[value.length - 1] : ''
}

/** 独占一行的日期 -> {day, month}；不是日期返回 null */
export function parseChapterDate(text) {
    const m = DATE_LINE.exec(String(text || '').trim())
    if (!m) return null
    const day = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`
    return {day, month: `${m[1]}-${pad2(m[2])}`}
}

/** 中日韩文字之间不需要补空格；两侧都是西文字母 / 数字时才补 */
function needsSpace(left, right) {
    return /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)
}

function median(values) {
    if (!values.length) return 0
    const sorted = [...values].sort((a, b) => a - b)
    const mid = sorted.length >> 1
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * 纯逻辑分析：判断是否硬换行，并给出每一行是否要与上一行串起来。
 *
 * @param lines [{text, plain}] plain 表示段落里只有行内内容（没有图片 / 表格等块级元素）
 */
export function analyzeReadingFlow(lines) {
    const list = (lines || []).map(line => {
        const text = String(line?.text || '').trim()
        return {
            text,
            plain: line?.plain !== false,
            date: parseChapterDate(text),
            empty: !text,
        }
    })

    let pairs = 0
    let wrappedPairs = 0
    const lengths = []
    for (let i = 0; i < list.length; i++) {
        if (!list[i].empty) lengths.push(list[i].text.length)
        if (i === 0) continue
        const prev = list[i - 1]
        const curr = list[i]
        if (!prev.plain || !curr.plain || prev.empty || curr.empty) continue
        if (prev.date || curr.date) continue
        pairs++
        if (prev.text.length >= MIN_WRAP_LINE_LENGTH && !FINAL_PUNCT.test(lastChar(prev.text))) wrappedPairs++
    }

    const wrapped = list.length >= MIN_LINES
        && pairs >= MIN_PAIRS
        && wrappedPairs / pairs >= WRAP_RATIO
        && median(lengths) >= MIN_MEDIAN_LENGTH
        && median(lengths) <= MAX_MEDIAN_LENGTH

    const join = new Array(list.length).fill(false)
    const space = new Array(list.length).fill(false)
    if (wrapped) {
        for (let i = 1; i < list.length; i++) {
            const prev = list[i - 1]
            const curr = list[i]
            if (!prev.plain || !curr.plain || prev.empty || curr.empty) continue
            if (prev.date || curr.date) continue
            if (FINAL_PUNCT.test(lastChar(prev.text))) continue
            join[i] = true
            space[i] = needsSpace(prev.text, curr.text)
        }
    }

    const dates = []
    for (let i = 0; i < list.length; i++) {
        if (list[i].date) dates.push({index: i, day: list[i].date.day, month: list[i].date.month})
    }

    return {wrapped, join, space, dates}
}

/** 阅读页注入的排版样式：续行按行内排版，去掉段间距与缩进；日期行弱化显示 */
export const READING_FLOW_CSS = `
p.jt-flow-join{display:inline!important;margin:0!important;text-indent:0!important}
p.jt-flow-tail{margin-bottom:0!important}
p.jt-flow-space::before{content:' '}
p[data-jt-chapter]{text-indent:0!important;font-size:.82em;opacity:.55;margin:1.1em 0 .5em!important;letter-spacing:.02em}
`

function isWhitespace(node) {
    return node && node.nodeType === 3 && !String(node.nodeValue || '').trim()
}

/** 段落是否只包含行内内容（图片 / 表格等块级元素不能串行） */
function isPlainLine(node) {
    const children = node.children || []
    if (!children.length) return true
    for (let i = 0; i < children.length; i++) {
        if (BLOCK_TAGS.has(children[i].tagName)) return false
    }
    // 少数书会把图片包在 span / a 里，再查一层避免把图片串进段落
    return !node.querySelector('img,svg,image,table,div,section,ul,ol,blockquote,pre,figure,video,audio,iframe')
}

/**
 * 对渲染后的章节文档套用兜底排版，并返回章节锚点。
 *
 * @returns {wrapped, markers: [{id, day, month, node}]}；不命中时 wrapped=false
 */
export function applyReadingFlow(doc) {
    const body = doc?.body || doc?.documentElement
    if (!body) return {wrapped: false, markers: []}
    const nodes = Array.from(doc.querySelectorAll('p'))
    if (!nodes.length) return {wrapped: false, markers: []}

    const lines = nodes.map(node => ({
        text: node.textContent,
        plain: isPlainLine(node),
    }))
    const plan = analyzeReadingFlow(lines)
    if (!plan.wrapped && !plan.dates.length) return {wrapped: false, markers: []}

    const markers = []
    const dateByIndex = new Map(plan.dates.map(date => [date.index, date]))
    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]
        if (plan.wrapped && plan.join[i]) {
            node.classList.add('jt-flow-join')
            if (plan.space[i]) node.classList.add('jt-flow-space')
            const prev = node.previousSibling
            // 行间空白会变成行内空格，串行时直接去掉（不影响元素 / 文字节点的 CFI 结构）
            if (isWhitespace(prev)) prev.remove()
        }
        if (plan.wrapped && plan.join[i + 1]) node.classList.add('jt-flow-tail')
        const info = dateByIndex.get(i)
        if (info) {
            let id = node.getAttribute('data-jt-chapter')
            if (!id) {
                id = node.id || `jt-ch-${i}`
                node.setAttribute('data-jt-chapter', id)
                if (!node.id) node.id = id
            }
            markers.push({id, day: info.day, month: info.month, node})
        }
    }
    return {wrapped: plan.wrapped, markers}
}

/**
 * 日期锚点 -> 目录项（月分组 + 天）。
 * 每个锚点记录 day 目录项的下标，便于滚动时高亮当前章节。
 */
export function buildChapterToc(markers, sectionHref) {
    const file = String(sectionHref || '').split('#')[0]
    const toc = []
    let month = null
    let day = null
    let dayIndex = 0
    for (const marker of markers || []) {
        if (marker.month && marker.month !== month) {
            month = marker.month
            toc.push({label: marker.month, href: `${file}#${marker.id}`, depth: 0})
        }
        if (marker.day !== day) {
            day = marker.day
            dayIndex = toc.length
            toc.push({label: marker.day, href: `${file}#${marker.id}`, depth: 1})
        }
        marker.tocIndex = dayIndex
    }
    return toc
}
