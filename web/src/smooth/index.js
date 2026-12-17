import {EventBus, GlobalData, history, matchRoute} from '@jiangood/open-admin';
import {clearRequestCache, installRequestCache} from './requestCache';
import {installScrollMemory} from './scrollMemory';
import './smooth.css';

/**
 * 参考 Quasar PreFetch / LoadingBar 的思路：
 * 1. 首屏渲染后空闲时预加载全部路由分块，并提前拉取主要页面的首屏数据；
 * 2. 路由切换时直接复用已加载的分块与缓存数据，不出现整页「加载中」；
 * 3. 鼠标悬停 / 手机触摸链接时，顺手预取目标页面数据；
 * 4. 真实网络请求只显示顶部细进度条，不阻塞页面操作。
 */

const PAGE_PREFETCHERS = {
    '/': () => import('../pages/index.jsx'),
    '/book': () => import('../pages/book/shelf.jsx'),
    '/zsxq': () => import('../pages/zsxq/index.jsx'),
    '/zsxq/columns': () => import('../pages/zsxq/columns.jsx'),
    '/note': () => import('../pages/note/index.jsx'),
    '/reminder': () => import('../pages/reminder/index.jsx'),
    '/stock': () => import('../pages/stock/index.jsx'),
    '/short': () => import('../pages/short/index.jsx'),
};

const prefetchedPaths = new Map();
const preloadedChunks = new Set();
let chunksScheduled = false;
let dataScheduled = false;
let dataPrefetching = false;
let readyTimer = null;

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

function isLoginRoute() {
    return history.location.pathname === '/login';
}

function isAuthenticated() {
    const info = GlobalData.getLoginInfo?.() || {};
    return Object.keys(info).length > 0;
}

function prefetchPath(path, force = false) {
    const loader = PAGE_PREFETCHERS[path];
    if (!loader || isLoginRoute()) return Promise.resolve();
    if (!force && prefetchedPaths.has(path)) return prefetchedPaths.get(path);
    const task = Promise.resolve()
        .then(() => loader())
        .then(mod => mod?.preFetch?.())
        .catch(() => {})
        .finally(() => {
            prefetchedPaths.set(path, task);
        });
    prefetchedPaths.set(path, task);
    return task;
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

function scheduleDataPrefetch() {
    if (dataScheduled || dataPrefetching) return;
    if (isLoginRoute() || !isAuthenticated()) return;
    dataScheduled = true;
    dataPrefetching = true;
    idle(async () => {
        try {
            // 先确保分块就绪，再按顺序预热主要页面数据，避免和当前页抢带宽
            for (const path of Object.keys(PAGE_PREFETCHERS)) {
                if (isLoginRoute()) break;
                await prefetchPath(path, true);
            }
        } finally {
            dataPrefetching = false;
        }
    }, 2000);
}

function bindLinkPrefetch() {
    if (typeof document === 'undefined') return;
    const handle = event => {
        const target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        const link = target.closest('a[href^="#/"]');
        if (!link) return;
        const raw = link.getAttribute('href') || '';
        const path = raw.slice(1).split('?')[0];
        if (PAGE_PREFETCHERS[path]) {
            prefetchPath(path);
        }
    };
    document.addEventListener('pointerover', handle, {passive: true});
    document.addEventListener('touchstart', handle, {passive: true, capture: true});
}

export function installSmooth(routes) {
    installRequestCache();
    installScrollMemory();

    // 当前首屏路由分块立即预取，其余分块在首屏稳定后空闲加载
    try {
        const current = matchRoute(history.location.pathname)?.component;
        preloadLazyComponent(current);
    } catch {
        /* ignore */
    }
    scheduleChunkPreload(routes);

    EventBus.on('logoutSuccess', () => {
        clearRequestCache();
        prefetchedPaths.clear();
        dataScheduled = false;
    });

    // 登录完成 / 路由切换后触发数据预热
    history.listen(() => {
        if (isLoginRoute()) return;
        scheduleDataPrefetch();
    });

    bindLinkPrefetch();

    const tick = () => {
        if (isLoginRoute() || !isAuthenticated()) return;
        window.clearInterval(readyTimer);
        readyTimer = null;
        scheduleDataPrefetch();
    };
    readyTimer = window.setInterval(tick, 250);
    window.setTimeout(() => {
        if (readyTimer) {
            window.clearInterval(readyTimer);
            readyTimer = null;
        }
    }, 20000);
}

export function prefetchPagePath(path) {
    return prefetchPath(path, true);
}
