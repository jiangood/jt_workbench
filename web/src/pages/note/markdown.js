import {marked} from 'marked'
import {sanitizeNoteHtml} from './html'

/**
 * Markdown -> 安全 HTML（笔记详情与预览共用）。
 *
 * <p>marked 只负责语法渲染，输出统一交给 DOMPurify 清洗；
 * 图片、链接的站内路径与安全属性由 sanitizeNoteHtml 处理。</p>
 */
export function renderMarkdown(markdown) {
    const source = String(markdown ?? '')
    if (!source.trim()) return ''
    const html = marked.parse(source, {gfm: true, breaks: true, async: false})
    return sanitizeNoteHtml(html)
}
