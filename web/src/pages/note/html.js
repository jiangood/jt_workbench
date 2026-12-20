import DOMPurify from 'dompurify'
import {UrlUtils} from '@jiangood/open-admin'

/** 原文链接只允许 http(s)，兼容协议相对地址 */
export function safeExternalUrl(value) {
    const url = String(value ?? '').trim()
    if (/^https?:\/\//i.test(url)) return url
    if (url.startsWith('//')) return `https:${url}`
    return ''
}

/** 原文链接表单校验：允许直接粘贴域名（后端补 https://），拒绝空白与危险协议 */
export function validateSourceUrl(_, value) {
    const url = String(value ?? '').trim()
    if (!url) return Promise.resolve()
    if (/^(javascript|data|vbscript):/i.test(url)) {
        return Promise.reject(new Error('仅支持 http(s) 链接'))
    }
    if (/\s/.test(url)) {
        return Promise.reject(new Error('链接中不能包含空格'))
    }
    return Promise.resolve()
}

/**
 * 渲染结果清洗：去掉脚本/内联样式，图片改走站内文件地址并补齐 context-path。
 *
 * <p>输入是 Markdown 渲染后的 HTML，展示前统一经 DOMPurify 清洗。</p>
 */
export function sanitizeNoteHtml(raw) {
    const safe = DOMPurify.sanitize(String(raw || ''), {
        USE_PROFILES: {html: true},
        FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button'],
        FORBID_ATTR: ['style'],
        ADD_ATTR: ['target', 'loading', 'referrerpolicy'],
    })
    const doc = new DOMParser().parseFromString(safe, 'text/html')

    // 任务列表复选框：只保留不可交互的 checkbox，其他 input 一律移除
    doc.querySelectorAll('input').forEach(input => {
        if ((input.getAttribute('type') || '').toLowerCase() !== 'checkbox') {
            input.remove()
            return
        }
        input.setAttribute('disabled', '')
        input.removeAttribute('name')
        input.removeAttribute('value')
        input.removeAttribute('autofocus')
    })

    doc.querySelectorAll('img').forEach(img => {
        let src = (img.getAttribute('src') || '').trim()
        if (src.startsWith('//')) src = `https:${src}`
        img.removeAttribute('srcset')
        img.removeAttribute('style')
        img.setAttribute('loading', 'lazy')
        img.setAttribute('referrerpolicy', 'no-referrer')
        if (src.startsWith('/file/')) {
            src = `/api/note/file/${src.slice('/file/'.length)}`
        }
        if (src.startsWith('/api/') || src.startsWith('/sys-file/') || src.startsWith('/admin/')) {
            img.setAttribute('src', UrlUtils.contextPath(src))
        } else if (/^https?:\/\//i.test(src)) {
            img.setAttribute('src', src)
        } else {
            img.removeAttribute('src')
        }
    })

    doc.querySelectorAll('a[href]').forEach(link => {
        const href = (link.getAttribute('href') || '').trim()
        if (/^https?:\/\//i.test(href)) {
            link.setAttribute('target', '_blank')
            link.setAttribute('rel', 'noreferrer noopener')
        } else if (href.startsWith('/file/')) {
            link.setAttribute('href', UrlUtils.contextPath(`/api/note/file/${href.slice('/file/'.length)}`))
        } else if (href.startsWith('/')) {
            link.setAttribute('href', UrlUtils.contextPath(href))
        }
    })

    return doc.body.innerHTML
}
