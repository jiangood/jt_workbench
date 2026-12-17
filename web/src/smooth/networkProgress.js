import {HttpClient} from '@jiangood/open-admin';
import {startLoadingBar, stopLoadingBar} from './loadingBar';

let installed = false;

/**
 * 只做请求生命周期提示（顶部细进度条），不缓存、不改参数、不改返回值，
 * 接口行为与原始 HttpClient 完全一致。
 */
export function installNetworkProgress() {
    if (installed || !HttpClient || typeof HttpClient.ajax !== 'function') return;
    installed = true;
    const rawAjax = HttpClient.ajax.bind(HttpClient);

    HttpClient.ajax = function ajaxWithProgress(settings) {
        if (!settings || typeof settings.url !== 'string') return rawAjax(settings);
        startLoadingBar();
        let result;
        try {
            result = rawAjax(settings);
        } catch (error) {
            stopLoadingBar();
            throw error;
        }
        if (result && typeof result.then === 'function') {
            return result.finally(() => stopLoadingBar());
        }
        stopLoadingBar();
        return result;
    };
}
