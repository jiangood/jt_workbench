/**
 * 听书跟随：在 EPUB 正文里标注正在朗读的句子，并自动滚动到可见区域。
 *
 * <p>正文位于 epub.js 的 iframe 中，这里不改动正文 DOM，也不依赖 CSS Custom Highlight API，
 * 而是在每个 iframe 文档里绘制当前句的半透明背景覆盖层。</p>
 */

const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/
const HIGHLIGHT_BG = 'rgba(255,196,0,.30)'

/** 根元素 -> {flat, points} */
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
        const tag = String(child.tagName || child.nodeName || '').toUpperCase()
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
 * <p>epub.js 连续滚动模式下 iframe 高度等于正文高度，iframe 内部不滚动，
 * 所以覆盖层用绝对定位，坐标直接取 Range 的客户端矩形即可。</p>
 */
export function setSpeechHighlight(doc, range, color = HIGHLIGHT_BG) {
    try {
        if (!doc || !range) return false
        const parent = doc.body || doc.documentElement
        if (!parent) return false
        clearSpeechHighlight(doc)
        const rects = Array.from(range.getClientRects())
            .filter(rect => rect.width > 0 && rect.height > 0)
        if (!rects.length) return false
        const win = doc.defaultView
        const scrollX = win?.scrollX || doc.documentElement?.scrollLeft || 0
        const scrollY = win?.scrollY || doc.documentElement?.scrollTop || 0

        const layer = doc.createElement('div')
        layer.setAttribute('data-jt-speech-layer', '1')
        layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;' +
            'z-index:2147483647;pointer-events:none;'
        parent.appendChild(layer)

        for (const rect of rects) {
            const mark = doc.createElement('div')
            mark.style.cssText = [
                'position:absolute',
                `left:${rect.left + scrollX}px`,
                `top:${rect.top + scrollY}px`,
                `width:${rect.width}px`,
                `height:${rect.height}px`,
                'border-radius:3px',
                `background:${color}`,
                'pointer-events:none',
                'box-sizing:border-box',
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
    if (!doc) return
    const layer = layerByDoc.get(doc)
    if (layer?.parentNode) {
        try {
            layer.parentNode.removeChild(layer)
        } catch {
            /* 文档已卸载 */
        }
    }
    layerByDoc.delete(doc)
    try {
        const leftover = doc.querySelectorAll?.('[data-jt-speech-layer]') || []
        for (const el of Array.from(leftover)) {
            el.parentNode?.removeChild(el)
        }
    } catch {
        /* 忽略 */
    }
}

/** 清理一个或多个 epub.js Contents 里的高亮 */
export function clearSpeechHighlights(contents) {
    const list = Array.isArray(contents) ? contents : (contents ? [contents] : [])
    for (const item of list) {
        const doc = item?.document
        if (doc) clearSpeechHighlight(doc)
    }
}

/** 容器 -> {timer, target, viewportHeight}：连续朗读时合并多次跟随 */
const scrollJobs = new WeakMap()

/**
 * 把 Range 滚动到容器可视区。
 *
 * <p>连续朗读时句子可能接连到达，这里合并短时间内的多次跟随，只在最后的目标上滚动一次；
 * 距离较远时直接落位，避免长距离平滑滚动被打断；页面处于后台时暂不滚动，回到前台后再一次性跟随。</p>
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

/** 取消还没执行的跟随滚动，避免停止听书后视口又被拉回去 */
export function cancelScroll(container) {
    const job = container ? scrollJobs.get(container) : null
    if (!job) return
    if (job.timer) {
        window.clearTimeout(job.timer)
        job.timer = 0
    }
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
        if (container.ownerDocument?.hidden) return
        const distance = Math.abs(job.target - container.scrollTop)
        const instant = distance > job.viewportHeight * 1.2
        if (typeof container.scrollTo === 'function') {
            container.scrollTo({top: job.target, behavior: instant ? 'auto' : 'smooth'})
        } else {
            container.scrollTop = job.target
        }
    }
    if (container.ownerDocument?.hidden) return
    if (job.timer) return
    job.timer = window.setTimeout(apply, 90)
}
