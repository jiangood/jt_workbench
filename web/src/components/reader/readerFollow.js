/**
 * 听书跟随：把正在朗读的句子在正文中标注出来，并自动滚动到可见区域。
 *
 * <p>书籍阅读的正文在 epub.js 的 iframe 里，专栏阅读在主页面的 .zsxq-post 里；
 * 两处共用这里的文本定位与滚动逻辑。标注使用覆盖层绘制当前句的半透明背景，
 * 不改动正文 DOM，也不依赖 CSS Custom Highlight API。</p>
 */

const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

/** 根元素 -> {flat, points}；EPUB 章节正文静态，专栏换文章时根元素会变 */
const mapCache = new WeakMap()

/** 文档 -> 当前覆盖层；每句话更新时整体替换 */
const layerByDoc = new WeakMap()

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

/**
 * 在当前句的位置绘制半透明背景覆盖层，不改正文 DOM。
 *
 * @param container 主文档阅读时传滚动容器（相对内容定位）；EPUB iframe 传 null（固定定位）
 */
export function setSpeechHighlight(doc, range, container = null) {
    try {
        if (!doc || !range) return false
        const parent = container || doc.body || doc.documentElement
        if (!parent) return false
        clearSpeechHighlight(doc)
        const rects = Array.from(range.getClientRects())
            .filter(rect => rect.width > 0 && rect.height > 0)
        if (!rects.length) return false
        const fixed = !container
        const containerRect = container ? container.getBoundingClientRect() : null
        const scrollLeft = container ? container.scrollLeft : 0
        const scrollTop = container ? container.scrollTop : 0

        const layer = doc.createElement('div')
        layer.setAttribute('data-jt-speech-layer', '1')
        layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;' +
            'z-index:2147483647;pointer-events:none;'
        parent.appendChild(layer)

        for (const rect of rects) {
            const left = fixed ? rect.left : (rect.left - containerRect.left + scrollLeft)
            const top = fixed ? rect.top : (rect.top - containerRect.top + scrollTop)
            const mark = doc.createElement('div')
            mark.style.cssText = [
                `position:${fixed ? 'fixed' : 'absolute'}`,
                `left:${left}px`,
                `top:${top}px`,
                `width:${rect.width}px`,
                `height:${rect.height}px`,
                'border-radius:3px',
                'background:rgba(255,196,0,.30)',
                'pointer-events:none',
            ].join(';')
            layer.appendChild(mark)
        }
        layerByDoc.set(doc, layer)
        return true
    } catch {
        return false
    }
}

export function clearSpeechHighlight(doc) {
    const layer = doc ? layerByDoc.get(doc) : null
    if (layer?.parentNode) {
        try {
            layer.parentNode.removeChild(layer)
        } catch {
            /* 文档已卸载 */
        }
    }
    if (doc) layerByDoc.delete(doc)
}

/**
 * 文档中某个位置之前的字符数（忽略空白），与 findTextRange 使用的扁平下标一致。
 * 用于从视口位置开始朗读时，让第一句从当前位置往后找，避免命中更早的同名句子。
 */
export function textOffsetOf(doc, root, node, offset) {
    try {
        const target = root || doc?.body || doc?.documentElement
        if (!target || !node) return 0
        const range = doc.createRange()
        range.selectNodeContents(target)
        range.setEnd(node, offset)
        const chars = []
        collectText(range.cloneContents(), chars, [])
        return chars.length
    } catch {
        return 0
    }
}

/** 容器 -> {timer, target, viewportHeight}：连续朗读时合并多次跟随 */
const scrollJobs = new WeakMap()

/**
 * 把 Range 滚动到容器可视区。
 *
 * <p>连续朗读时句子可能接连到达，这里合并短时间内的多次跟随，只在最后的目标上滚动一次；
 * 距离较远时直接落位，避免长距离平滑滚动被打断；页面处于后台时暂不滚动，回到前台后再一次性跟随。</p>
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
        scheduleScroll(container, Math.max(0, offset - viewportHeight * 0.32), viewportHeight)
    } catch {
        /* 章节切换 / 文档已卸载 */
    }
}

/**
 * 取消还没执行的跟随滚动。
 *
 * <p>跟随滚动是延迟 90ms 才落位的：停止听书（或用户自己滚走）时如果正好有一次在排队，
 * 它会按上一次朗读的位置把视口拽回去，看起来就像“停下来了还会自己滚”。</p>
 */
export function cancelScroll(container) {
    const job = container ? scrollJobs.get(container) : null
    if (!job) return
    if (job.timer) {
        window.clearTimeout(job.timer)
        job.timer = 0
    }
    // 目标对齐到当前位置：即使有残留的动画也不会继续往旧目标滚
    job.target = container.scrollTop
}

function scheduleScroll(container, target, viewportHeight) {
    let job = scrollJobs.get(container)
    if (!job) {
        job = {timer: 0, target: 0, viewportHeight: 0}
        scrollJobs.set(container, job)
    }
    job.target = target
    job.viewportHeight = viewportHeight
    const apply = () => {
        if (job.timer) {
            window.clearTimeout(job.timer)
            job.timer = 0
        }
        // 页面不可见时布局/滚动位置不可靠，等回到前台后再一次性跟随
        if (container.ownerDocument?.hidden) return
        const distance = Math.abs(job.target - container.scrollTop)
        const instant = distance > job.viewportHeight * 1.2
        if (typeof container.scrollTo === 'function') {
            container.scrollTo({top: job.target, behavior: instant ? 'auto' : 'smooth'})
        } else {
            container.scrollTop = job.target
        }
    }
    // 后台时不滚动：避免回到前台后补播一串滚动动画
    if (container.ownerDocument?.hidden) return
    if (job.timer) return
    job.timer = window.setTimeout(apply, 90)
}
