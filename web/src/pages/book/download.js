import {message} from 'antd'
import {UrlUtils} from '@jiangood/open-admin'
import {nativeApp} from '../../components/reader/nativeBridge'

function anchorDownload(href) {
    const link = document.createElement('a')
    link.href = href
    link.rel = 'noreferrer'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
}

function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename || 'book.epub'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    // 部分浏览器开始保存前仍需要 blob URL，延迟释放
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
}

/**
 * 下载整本 EPUB。
 *
 * 桌面浏览器先取回内容再用原文件名保存：服务端默认 302 到对象存储直链，
 * 浏览器会按直链路径生成文件名（中文会变成 %E4...），用 blob 可以避免。
 * Android App 的 WebView 会忽略 blob: 下载，交给 DownloadListener / 系统下载。
 */
export async function downloadBook(book) {
    if (!book?.id) return
    const href = UrlUtils.contextPath(`/admin/book/download/${encodeURIComponent(book.id)}`)
    const filename = book.filename || `${book.title || 'book'}.epub`
    if (nativeApp()) {
        anchorDownload(href)
        return
    }
    const hide = message.loading({content: '正在下载…', duration: 0})
    try {
        const res = await fetch(href)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        if (!blob.size) throw new Error('内容为空')
        saveBlob(blob, filename)
        hide()
        message.success('已开始下载')
    } catch (e) {
        hide()
        // 回退到浏览器原生下载；local=1 优先用服务端缓存的原始文件（文件名由响应头决定）
        anchorDownload(`${href}?local=1`)
        message.warning(`直链下载失败，已改用浏览器下载${e?.message ? `：${e.message}` : ''}`)
    }
}
