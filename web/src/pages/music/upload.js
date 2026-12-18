import {HttpClient, apiUrl} from '@jiangood/open-admin'

function filterHeaders(headers) {
    const out = {}
    if (!headers) return out
    const forbidden = new Set(['host', 'content-length'])
    Object.entries(headers).forEach(([key, value]) => {
        if (value == null || forbidden.has(String(key).toLowerCase())) return
        out[String(key)] = String(value)
    })
    return out
}

function hasHeader(headers, name) {
    const target = String(name).toLowerCase()
    return Object.keys(headers).some(key => key.toLowerCase() === target)
}

function xhrPut(url, data, headers, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('PUT', url, true)
        xhr.withCredentials = false
        Object.entries(headers || {}).forEach(([key, value]) => {
            try {
                xhr.setRequestHeader(key, value)
            } catch {
                /* 浏览器禁止设置的头忽略 */
            }
        })
        xhr.upload.onprogress = event => {
            if (!onProgress || !event.lengthComputable) return
            onProgress(Math.floor((event.loaded / event.total) * 100))
        }
        xhr.onerror = () => {
            const error = new Error('分片上传失败：网络错误或跨域配置异常')
            error.directPutFailed = true
            reject(error)
        }
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(xhr.getResponseHeader('ETag'))
                return
            }
            const error = new Error(`分片上传失败：HTTP ${xhr.status}`)
            error.directPutFailed = true
            reject(error)
        }
        xhr.send(data)
    })
}

function uploadByProxy(file, onProgress) {
    const form = new FormData()
    form.append('file', file)
    form.append('isPublic', 'false')
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', apiUrl('/sys-file/upload'), true)
        xhr.withCredentials = true
        xhr.upload.onprogress = event => {
            if (!onProgress || !event.lengthComputable) return
            onProgress(Math.floor((event.loaded / event.total) * 100))
        }
        xhr.onerror = () => reject(new Error('上传失败：网络错误'))
        xhr.onload = () => {
            let body = null
            try {
                body = JSON.parse(xhr.responseText || '{}')
            } catch {
                reject(new Error('上传失败：响应解析错误'))
                return
            }
            if (xhr.status >= 200 && xhr.status < 300 && body?.success) {
                resolve(body?.data?.objectName)
            } else if (xhr.status === 401) {
                reject(new Error(body?.message || '登录已过期'))
            } else {
                reject(new Error(body?.message || `上传失败（HTTP ${xhr.status}）`))
            }
        }
        xhr.send(form)
    })
}

async function uploadMultipart(file, info, onProgress) {
    const partSize = Number(info.partSize) || 5 * 1024 * 1024
    const totalParts = Math.max(1, Math.ceil(file.size / partSize))
    const parts = []
    let uploadedBytes = 0
    try {
        for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
            const start = (partNumber - 1) * partSize
            const end = Math.min(start + partSize, file.size)
            const blob = file.slice(start, end)
            const partRs = await HttpClient.post('sys-file/direct-upload/multipart/part-url', {
                objectName: info.objectName,
                uploadId: info.uploadId,
                partNumber,
            }, null, {autoShowErrorMessage: false})
            const pinfo = partRs?.data || {}
            const headers = filterHeaders(pinfo.headers)
            const etag = await xhrPut(pinfo.uploadUrl, blob, headers, partPercent => {
                if (!onProgress) return
                const current = uploadedBytes + (blob.size * partPercent) / 100
                onProgress(Math.min(99, Math.floor((current / file.size) * 100)))
            })
            if (!etag) throw new Error('分片上传未返回 ETag')
            parts.push({partNumber, etag: etag.replace(/"/g, '')})
            uploadedBytes += blob.size
            onProgress?.(Math.min(99, Math.floor((uploadedBytes / file.size) * 100)))
        }
        const completeRs = await HttpClient.post('sys-file/direct-upload/multipart/complete', {
            objectName: info.objectName,
            uploadId: info.uploadId,
            parts,
        }, null, {autoShowErrorMessage: false})
        onProgress?.(100)
        return completeRs?.data?.objectName || info.objectName
    } catch (error) {
        try {
            await HttpClient.post('sys-file/direct-upload/multipart/abort', {
                objectName: info.objectName,
                uploadId: info.uploadId,
            }, null, {autoShowErrorMessage: false})
        } catch {
            /* 忽略清理失败 */
        }
        throw error
    }
}

async function uploadPut(file, info, onProgress) {
    const headers = filterHeaders(info.headers)
    if (file.type && !hasHeader(headers, 'content-type')) headers['Content-Type'] = file.type
    try {
        await xhrPut(info.uploadUrl, file, headers, onProgress)
    } catch (error) {
        error.directPutFailed = true
        throw error
    }
    const completeRs = await HttpClient.post('sys-file/direct-upload/complete', {
        objectName: info.objectName,
    }, null, {autoShowErrorMessage: false})
    onProgress?.(100)
    return completeRs?.data?.objectName || info.objectName
}

/**
 * 上传音频文件并返回对象存储 objectName。
 * 优先走框架 SysFile 直传（S3 大文件自动 5MB 分片），本地存储或直传失败时回退代理上传。
 */
export async function uploadAudioFile(file, onProgress) {
    let preparedInfo = null
    try {
        const prepareRs = await HttpClient.post('sys-file/direct-upload/prepare', {
            originName: file.name,
            size: file.size,
            isPublic: false,
            contentType: file.type || undefined,
        }, null, {autoShowErrorMessage: false})
        preparedInfo = prepareRs?.data || {}
    } catch (error) {
        // 仅当后端明确返回不支持/方法不存在时回退代理上传，权限等其他错误直接抛出
        if (error?.code === 404 || error?.code === 405) {
            return uploadByProxy(file, onProgress)
        }
        throw error
    }
    if (!preparedInfo.supported) {
        return uploadByProxy(file, onProgress)
    }
    try {
        if (preparedInfo.mode === 'multipart') {
            return await uploadMultipart(file, preparedInfo, onProgress)
        }
        return await uploadPut(file, preparedInfo, onProgress)
    } catch (error) {
        if (error?.directPutFailed && preparedInfo.mode !== 'multipart') {
            return uploadByProxy(file, onProgress)
        }
        if (error?.directPutFailed) {
            return uploadByProxy(file, onProgress)
        }
        throw error
    }
}
