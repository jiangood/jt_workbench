/**
 * PDF 文本提取与段落重建。
 *
 * <p>pdf.js 的 textContent 按行给出文本项（hasEOL 标记换行），直接拼接会把同一段中的
 * 每一行当成句子，听书时逐行朗读、断句不连贯。这里根据行坐标把换行折回段落：
 * 同一段内的行按中英文规则拼接，段落之间插入换行。</p>
 */

const TERMINAL_PUNCTUATION = /[。！？!?；;…:：.][”’"'）)】》」』]*$/

function finiteNumber(value) {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
}

function isWhitespaceChar(ch) {
    return /\s/.test(ch)
}

function median(values) {
    const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
    if (!list.length) return 0
    const mid = Math.floor(list.length / 2)
    return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2
}

function mostCommonValue(values, precision = 1) {
    if (!values.length) return {value: 0, count: 0}
    const buckets = new Map()
    for (const value of values) {
        const key = Math.round(value / precision) * precision
        const bucket = buckets.get(key) || {sum: 0, count: 0}
        bucket.sum += value
        bucket.count += 1
        buckets.set(key, bucket)
    }
    let best = {value: values[0], count: 0}
    for (const bucket of buckets.values()) {
        if (bucket.count > best.count) {
            best = {value: bucket.sum / bucket.count, count: bucket.count}
        }
    }
    return best
}

function makeLine(parts) {
    if (!parts.length) return null
    const raw = parts.map((part) => part.str).join('')
    const trimmed = raw.trim()
    if (!trimmed) return null
    const trimStart = raw.length - raw.trimStart().length
    const trimEnd = raw.trimEnd().length
    const visibleParts = []
    let cursor = 0
    for (const part of parts) {
        const start = cursor
        const end = cursor + part.str.length
        cursor = end
        if (end <= trimStart || start >= trimEnd) continue
        const from = Math.max(start, trimStart)
        const to = Math.min(end, trimEnd)
        const str = part.str.slice(from - start, to - start)
        if (!str) continue
        visibleParts.push({...part, outputStr: str})
    }
    if (!visibleParts.length) return null
    const first = visibleParts[0]
    const last = visibleParts[visibleParts.length - 1]
    const heights = visibleParts.map((part) => part.height).filter((height) => height > 0)
    return {
        raw,
        trimStart,
        trimEnd,
        parts,
        visibleParts,
        text: trimmed,
        x: first.x,
        endX: last.endX,
        y: first.y,
        height: heights.length ? median(heights) : 0,
    }
}

/** 按 hasEOL 与基线变化把文本项分组成行 */
export function buildPdfLines(items) {
    const lines = []
    let current = []
    let currentY = null
    let currentHeight = 0
    let ordinal = 0

    const flush = () => {
        const line = makeLine(current)
        if (line) lines.push(line)
        current = []
        currentY = null
        currentHeight = 0
    }

    for (const item of items || []) {
        if (!item || item.str === undefined) continue
        const itemOrdinal = ordinal
        ordinal += 1
        const str = String(item.str ?? '')
        const transform = item.transform || []
        const x = finiteNumber(transform[4])
        const y = finiteNumber(transform[5])
        const width = finiteNumber(item.width)
        const height = finiteNumber(item.height) || Math.abs(finiteNumber(transform[3]))
        if (str) {
            // 少数 PDF 没有可靠 hasEOL：同一文本项基线明显变化时也另起一行
            if (current.length && Number.isFinite(currentY)) {
                const threshold = Math.max(currentHeight, height) * 0.6
                if (threshold > 0 && Math.abs(y - currentY) > threshold) flush()
            }
            if (!current.length) {
                currentY = y
                currentHeight = height
            } else if (height > currentHeight) {
                currentHeight = height
            }
            current.push({ordinal: itemOrdinal, str, x, y, width, endX: x + width, height})
        }
        if (item.hasEOL) flush()
    }
    flush()
    return lines
}

/** 同一段内两行拼接是否需要补空格（中文直接相连，英文补空格） */
function needsSpaceBetween(prevText, nextText) {
    const last = prevText[prevText.length - 1] || ''
    const first = nextText[0] || ''
    if (!last || !first) return false
    const asciiAlnum = /[A-Za-z0-9]/
    if (asciiAlnum.test(last) && asciiAlnum.test(first)) return true
    if (asciiAlnum.test(last) && /[(\["']/.test(first)) return true
    if (asciiAlnum.test(first) && /[,.;:!?)"'\]]/.test(last)) return true
    return false
}

function endsParagraph(text) {
    return TERMINAL_PUNCTUATION.test(String(text || '').trim())
}

function lineSpacing(lines, bodyHeight) {
    const gaps = []
    for (let i = 1; i < lines.length; i += 1) {
        const gap = lines[i - 1].y - lines[i].y
        if (gap > Math.max(1, bodyHeight * 0.5) && gap < Math.max(80, bodyHeight * 6)) {
            gaps.push(gap)
        }
    }
    if (!gaps.length) return bodyHeight > 0 ? bodyHeight * 2 : 0
    const common = mostCommonValue(gaps, 0.5)
    if (common.count >= 2) return common.value
    return median(gaps)
}

/**
 * 把一页的文本项重建为段落文本，并返回每个文本项在结果中的字符区间，
 * 供阅读页高亮与听书切块共用同一份文本。
 */
export function pdfPageTextFromItems(items) {
    const lines = buildPdfLines(items)
    if (!lines.length) return {text: '', segments: [], lines: []}

    const bodyHeight = median(lines.map((line) => line.height).filter((height) => height > 0)) || 0
    const isHeading = (line) => bodyHeight > 0 && line.height > bodyHeight * 1.3

    const bodyLines = lines.filter((line) => !isHeading(line))
    const leftCommon = mostCommonValue(bodyLines.length ? bodyLines.map((line) => line.x) : lines.map((line) => line.x), 2)
    const bodyLeft = leftCommon.count ? leftCommon.value : (lines[0]?.x || 0)
    const bodyRight = Math.max(...lines.map((line) => line.endX), bodyLeft)
    const contentWidth = Math.max(1, bodyRight - bodyLeft)
    const leading = lineSpacing(lines, bodyHeight)
    const lineWidth = (line) => Math.max(0, line.endX - bodyLeft)
    // 目录、列表等每行都是独立短行，按行断开而不是折回同一段
    const shortBodyLines = bodyLines.filter((line) => lineWidth(line) < contentWidth * 0.85).length
    const sparseLayout = bodyLines.length >= 3 && shortBodyLines / bodyLines.length >= 0.6

    const startsParagraph = new Array(lines.length).fill(true)
    for (let i = 1; i < lines.length; i += 1) {
        const prev = lines[i - 1]
        const line = lines[i]
        const gap = prev.y - line.y
        const prevHeading = isHeading(prev)
        const curHeading = isHeading(line)

        if (prevHeading !== curHeading) {
            startsParagraph[i] = true
            continue
        }
        if (curHeading) {
            startsParagraph[i] = false
            continue
        }

        const bigGap = leading > 0 && gap > Math.max(leading * 1.16, leading + 1.5)
        if (bigGap) {
            startsParagraph[i] = true
            continue
        }

        if (sparseLayout) {
            startsParagraph[i] = lineWidth(prev) < contentWidth * 0.9
            continue
        }

        const indented = line.x - bodyLeft > Math.max(4, line.height * 0.6)
        const shortPrevious = lineWidth(prev) < contentWidth * 0.75
        const prevEnds = endsParagraph(prev.text)
        startsParagraph[i] = prevEnds && (indented || shortPrevious)
    }

    let text = ''
    const segments = []
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (i > 0) {
            if (startsParagraph[i]) {
                text += '\n'
            } else if (needsSpaceBetween(lines[i - 1].text, line.text)) {
                text += ' '
            }
        }
        let rawCursor = 0
        for (const part of line.parts) {
            const partStart = rawCursor
            const partEnd = rawCursor + part.str.length
            rawCursor = partEnd
            if (partEnd <= line.trimStart || partStart >= line.trimEnd) continue
            const from = Math.max(partStart, line.trimStart)
            const to = Math.min(partEnd, line.trimEnd)
            const str = part.str.slice(from - partStart, to - partStart)
            if (!str) continue
            const start = text.length
            text += str
            segments.push({ordinal: part.ordinal, start, end: start + str.length})
        }
    }
    return {text, segments, lines}
}

/** 一页 PDF 的可朗读文本（段落以换行分隔） */
export function pdfPageText(items) {
    return pdfPageTextFromItems(items).text
}
