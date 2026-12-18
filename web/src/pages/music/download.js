import {message} from 'antd'
import {UrlUtils} from '@jiangood/open-admin'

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
    link.download = filename || 'music.mp3'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
}

/** 纯 Web 端只提供下载，不内嵌音频播放器。 */
export async function downloadMusic(music) {
    if (!music?.id) return
    const href = UrlUtils.contextPath(`/music/download/${encodeURIComponent(music.id)}`)
    const filename = music.filename || `${music.title || 'music'}.${music.format || 'mp3'}`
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
        anchorDownload(`${href}`)
        message.warning(`直链下载失败，已改用浏览器下载${e?.message ? `：${e.message}` : ''}`)
    }
}
