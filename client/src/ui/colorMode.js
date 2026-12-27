import {useSyncExternalStore} from 'react';

const QUERY = '(prefers-color-scheme: dark)';

function getSnapshot() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(QUERY).matches;
}

function subscribe(callback) {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
    const media = window.matchMedia(QUERY);
    if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', callback);
        return () => media.removeEventListener('change', callback);
    }
    // 旧版 WebView 兜底
    media.addListener(callback);
    return () => media.removeListener(callback);
}

/** 跟随系统亮/暗色偏好，返回 'light' | 'dark' */
export function useColorMode() {
    const dark = useSyncExternalStore(subscribe, getSnapshot, () => false);
    return dark ? 'dark' : 'light';
}

export function currentColorMode() {
    return getSnapshot() ? 'dark' : 'light';
}
