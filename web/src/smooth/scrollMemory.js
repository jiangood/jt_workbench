import {history} from '@jiangood/open-admin';

/**
 * 记住每个路由页面的滚动位置：
 * - 移动端保留页面时滚动位置天然保留；
 * - 从阅读页等 blank 布局返回、页面重新挂载时恢复上次位置，避免回到顶部。
 */
const positions = new Map();

function currentUrl() {
    return history.location.pathname + history.location.search;
}

function visiblePage() {
    if (typeof document === 'undefined') return null;
    const pages = document.querySelectorAll('.oa-page');
    for (const page of pages) {
        if (page.offsetParent !== null || page.getClientRects().length > 0) return page;
    }
    return null;
}

export function installScrollMemory() {
    if (typeof document === 'undefined') return;
    document.addEventListener('scroll', event => {
        const target = event.target;
        if (!target || target.classList?.contains('oa-page') !== true) return;
        const url = currentUrl();
        positions.set(url, target.scrollTop);
    }, {capture: true, passive: true});

    history.listen(() => {
        const url = currentUrl();
        const saved = positions.get(url);
        if (!saved) return;
        const restore = (attempt = 0) => {
            const page = visiblePage();
            if (page && Math.abs(page.scrollTop - saved) > 1) {
                page.scrollTop = saved;
            }
            if (attempt < 6) {
                window.setTimeout(() => restore(attempt + 1), 80);
            }
        };
        window.requestAnimationFrame(() => restore(0));
    });
}
