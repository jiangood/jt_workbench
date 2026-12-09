/** Android 壳提供的应用级能力（版本更新等）；普通浏览器不存在 */
export function nativeApp() {
    return typeof window !== 'undefined'
        && window.AndroidApp
        && typeof window.AndroidApp.checkUpdate === 'function'
        ? window.AndroidApp
        : null
}

export function checkAppUpdate() {
    try {
        nativeApp()?.checkUpdate?.()
    } catch {
        /* 旧版本壳没有该接口 */
    }
}
