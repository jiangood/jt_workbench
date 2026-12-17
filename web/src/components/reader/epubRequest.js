/**
 * epub.js 默认请求器在跨源场景（Tauri 客户端：https://tauri.localhost → 线上 API）
 * 不会携带会话 Cookie（XHR 未设置 withCredentials），OPF / 章节 / 资源请求会被判未登录而 401，
 * 阅读页因此报「Cannot load book at ...」。这里给 epub.js 提供始终携带凭证的请求实现。
 *
 * 接口与 epubjs/src/utils/request.js 保持一致：
 * (url, type, withCredentials, headers) => Promise<...>
 */
function isXml(type) {
    return type === 'xml' || type === 'opf' || type === 'ncx'
}

function parseMarkup(markup, mime) {
    if (typeof markup === 'string' && markup.charCodeAt(0) === 0xFEFF) {
        markup = markup.slice(1)
    }
    return new DOMParser().parseFromString(markup, mime)
}

function extensionOf(url) {
    try {
        const pathname = new URL(url, window.location.href).pathname
        const name = pathname.slice(pathname.lastIndexOf('/') + 1)
        const dot = name.lastIndexOf('.')
        return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
    } catch {
        return ''
    }
}

export default function requestWithCredentials(url, type, _withCredentials, headers) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        // 跨源（Tauri 客户端）必须显式声明携带凭证，同源下等同于默认行为
        xhr.withCredentials = true

        if (!type) type = extensionOf(url)
        if (type === 'blob') xhr.responseType = 'blob'
        else if (type === 'binary') xhr.responseType = 'arraybuffer'

        xhr.open('GET', url, true)
        if (type === 'json') xhr.setRequestHeader('Accept', 'application/json')
        if (isXml(type)) xhr.overrideMimeType('text/xml')
        for (const name in headers || {}) {
            if (Object.prototype.hasOwnProperty.call(headers, name)) {
                xhr.setRequestHeader(name, headers[name])
            }
        }

        xhr.onreadystatechange = () => {
            if (xhr.readyState !== XMLHttpRequest.DONE) return
            const okStatus = xhr.status === 200 || xhr.status === 0
            if (!okStatus) {
                reject({status: xhr.status, message: xhr.response, stack: new Error().stack})
                return
            }
            try {
                let result
                if (type === 'blob' || type === 'binary') {
                    result = xhr.response
                } else if (isXml(type)) {
                    result = parseMarkup(xhr.responseText, 'text/xml')
                } else if (type === 'xhtml') {
                    result = parseMarkup(xhr.responseText, 'application/xhtml+xml')
                } else if (type === 'html' || type === 'htm') {
                    result = parseMarkup(xhr.responseText, 'text/html')
                } else if (type === 'json') {
                    result = JSON.parse(xhr.responseText)
                } else {
                    result = xhr.responseText
                }
                resolve(result)
            } catch (e) {
                reject(e)
            }
        }
        xhr.onerror = e => reject(e)
        xhr.send()
    })
}
