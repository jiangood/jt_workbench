import {UrlUtils} from '@jiangood/open-admin'

/** 豆瓣图片有防盗链，统一走后端代理；相对地址补上 contextPath */
export function coverSrc(url) {
    const src = String(url || '').trim()
    if (!src) return null
    try {
        const parsed = new URL(src, window.location.origin)
        const host = parsed.hostname.toLowerCase()
        if (host === 'douban.com' || host.endsWith('.douban.com')
            || host === 'doubanio.com' || host.endsWith('.doubanio.com')) {
            return UrlUtils.contextPath(`/admin/book/cover/proxy?url=${encodeURIComponent(src)}`)
        }
    } catch {
        /* 非法 URL 交给 img 兜底 */
    }
    return src.startsWith('/') ? UrlUtils.contextPath(src) : src
}
