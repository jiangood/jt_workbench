import {UrlUtils} from '@jiangood/open-admin'

/**
 * 下载整本 EPUB：走服务端 attachment 响应。
 * 浏览器按响应头的文件名保存；Android App 由 WebView 的 DownloadListener 接管，
 * 因此这里不用 blob（blob: 链接会被 App 忽略）。
 */
export function downloadBook(book) {
    if (!book?.id) return
    const href = UrlUtils.contextPath(`/admin/book/download/${encodeURIComponent(book.id)}`)
    const link = document.createElement('a')
    link.href = href
    link.rel = 'noreferrer'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
}
