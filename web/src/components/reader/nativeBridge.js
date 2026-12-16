/** Android 壳提供的应用级能力（版本更新等）；普通浏览器不存在 */
export function nativeApp() {
    return typeof window !== 'undefined'
        && window.AndroidApp
        && typeof window.AndroidApp.checkUpdate === 'function'
        ? window.AndroidApp
        : null
}

/** 壳提供的更新能力：Android 为 window.AndroidApp，Windows 桌面端为 window.JTDesktop */
export function updateClient() {
    if (typeof window === 'undefined') return null
    if (window.AndroidApp && typeof window.AndroidApp.checkUpdate === 'function') return window.AndroidApp
    if (window.JTDesktop && typeof window.JTDesktop.checkUpdate === 'function') return window.JTDesktop
    return null
}

export function hasUpdateChecker() {
    return updateClient() !== null
}

export function checkAppUpdate() {
    try {
        updateClient()?.checkUpdate?.()
    } catch {
        /* 旧版本壳没有该接口 */
    }
}
