/**
 * 阅读进度：书籍与专栏统一按「章节序号 + 章内比例」计算。
 * 不依赖正文字数，避免为统计进度扫描全书；代价是长短章节的权重相同。
 */
export function chapterProgress(index, fraction, total) {
    const count = Number(total) || 0
    if (count <= 0) return 0
    const pos = (Number(index) || 0) + (Number(fraction) || 0)
    return Math.round(Math.max(0, Math.min(1, pos / count)) * 100)
}

/** 「当前 / 总数」文案；index 从 0 开始，unit 为「章」或「篇」 */
export function chapterPosition(index, total, unit = '章') {
    const count = Number(total) || 0
    if (count <= 0) return `— / — ${unit}`
    const no = Math.max(0, Math.min(count, (Number(index) || 0) + 1))
    return `${no} / ${count} ${unit}`
}
