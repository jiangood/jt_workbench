import {message} from 'antd'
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
    link.download = filename || 'image.jpg'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function withExtension(name, contentType) {
    const value = String(name || '图片').trim() || '图片'
    if (/\.[a-z0-9]{2,5}$/i.test(value)) return value
    const mime = String(contentType || '').split(';')[0].trim().toLowerCase()
    if (!mime.startsWith('image/')) return value
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length)
    return ext ? `${value}.${ext}` : value
}

/** 从图片地址 / alt 推导保存文件名（archive 的 blob 地址退回 alt） */
export function imageFilename(src, fallback = '') {
    const raw = String(src || '').trim()
    const baseFallback = String(fallback || '').trim() || '图片'
    if (!raw || /^(?:blob:|data:)/i.test(raw)) return baseFallback
    const clean = raw.split(/[?#]/)[0]
    const tail = clean.split('/').pop() || ''
    if (!tail) return baseFallback
    try {
        return decodeURIComponent(tail) || baseFallback
    } catch {
        return tail || baseFallback
    }
}

/** 下载单张图片：桌面浏览器用 blob 保留文件名，Android App 交给系统下载 */
export async function downloadImage(src, filename) {
    if (!src) return
    const name = filename || '图片'
    if (nativeApp()) {
        anchorDownload(src)
        return
    }
    const hide = message.loading({content: '正在下载图片…', duration: 0})
    try {
        const res = await fetch(src, {credentials: 'include'})
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        if (!blob.size) throw new Error('内容为空')
        saveBlob(blob, withExtension(name, blob.type))
        hide()
        message.success('已开始下载')
    } catch (e) {
        hide()
        anchorDownload(src)
        message.warning(`图片下载失败，已改用浏览器打开${e?.message ? `：${e.message}` : ''}`)
    }
}
