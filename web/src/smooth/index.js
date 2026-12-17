import {history, matchRoute} from '@jiangood/open-admin';
import {installNetworkProgress} from './networkProgress';
import {installScrollMemory} from './scrollMemory';
import './smooth.css';

/**
 * 参考 Quasar PreFetch / LoadingBar 的思路，但不改动接口语义：
 * 1. 首屏渲染后空闲时预加载全部路由分块，切换页面不再出现 React.lazy 整页加载态；
 * 2. 移动端保留最近访问的页面，并恢复滚动位置；
 * 3. 真实网络请求只在顶部显示细进度条，不阻塞页面操作。
 */

const preloadedChunks = new Set();
let chunksScheduled = false;

function idle(fn, timeout = 1200) {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => fn(), {timeout});
    } else {
        setTimeout(fn, 120);
    }
}

function preloadLazyComponent(component) {
    if (!component || component.__jtPreloaded) return;
    const payload = component._payload;
    if (!payload || payload._status !== -1 || typeof payload._result !== 'function') return;
    component.__jtPreloaded = true;
    try {
        // React.lazy 内部初始化：让分块提前加载并写入 lazy payload，首次渲染可直接同步命中
        component._init(payload);
    } catch {
        // lazy 首次初始化会抛出 thenable 触发 Suspense；这里提前预取后忽略即可
    }
}

function preloadAllChunks(routes) {
    if (preloadedChunks.has('all')) return;
    preloadedChunks.add('all');
    for (const route of routes || []) {
        preloadLazyComponent(route?.component);
    }
}

function scheduleChunkPreload(routes) {
    if (chunksScheduled) return;
    chunksScheduled = true;
    const run = () => {
        setTimeout(() => idle(() => preloadAllChunks(routes), 1500), 60);
    };
    if (document.readyState === 'complete') run();
    else window.addEventListener('load', run, {once: true});
}

export function installSmooth(routes) {
    installNetworkProgress();
    installScrollMemory();

    // 当前首屏路由分块立即预取，其余分块在首屏稳定后空闲加载
    try {
        const current = matchRoute(history.location.pathname)?.component;
        preloadLazyComponent(current);
    } catch {
        /* ignore */
    }
    scheduleChunkPreload(routes);
}
