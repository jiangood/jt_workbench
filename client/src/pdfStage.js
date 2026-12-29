/**
 * 稳定的 PDF 连续滚动渲染舞台。
 *
 * 设计要点：
 * - 打开文档时一次性建立稳定的页面占位（slot），之后不再整体重建 DOM；
 * - 所有页面按估算比例占位，IntersectionObserver 只渲染视口附近的页面；
 * - 离屏页面释放 canvas 控制内存，回滚时重新渲染；
 * - 缩放/窗口尺寸变化只更新占位尺寸并保持阅读锚点，不重置滚动条；
 * - 新画布渲染完成后原子替换旧画布，避免缩放时白屏闪烁。
 */

const MIN_ZOOM = 1;
const MAX_ZOOM = 3;
const DESKTOP_MAX_WIDTH = 980;
const OBSERVER_MARGIN = '140% 0px';

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}

function contentBox(host, compact) {
    const style = window.getComputedStyle(host);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const availableWidth = Math.max(120, host.clientWidth - padLeft - padRight);
    const width = compact ? availableWidth : Math.min(availableWidth, DESKTOP_MAX_WIDTH);
    const height = Math.max(120, host.clientHeight - padTop - padBottom);
    return {width, height};
}

function pageDisplaySize(ratio, box, fit, zoom) {
    const safeRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : 1.414;
    let baseWidth;
    if (fit === 'page') {
        baseWidth = Math.min(box.width, Math.max(80, box.height - 4) / safeRatio);
    } else {
        baseWidth = box.width;
    }
    const width = Math.max(80, baseWidth * zoom);
    return {width, height: width * safeRatio};
}

function canvasPixelRatio(width, height) {
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    const preferred = Math.min(dpr, 2.5);
    const maxDimension = 4096;
    const maxArea = 9_000_000;
    const areaLimit = Math.sqrt(maxArea / Math.max(1, width * height));
    const ratio = Math.min(
        preferred,
        maxDimension / Math.max(1, width),
        maxDimension / Math.max(1, height),
        areaLimit
    );
    return Math.max(0.75, Math.round(ratio * 100) / 100);
}

export function createPdfStage(host, options = {}) {
    const callbacks = {
        onPageChange: options.onPageChange || null,
    };

    let disposed = false;
    let session = 0;
    let doc = null;
    let entries = new Map();
    let order = [];
    let visible = new Set();
    let queue = [];
    let queueSet = new Set();
    let processing = false;
    let observer = null;
    let resizeObserver = null;
    let scrollRaf = 0;
    let resizeTimer = 0;
    let layoutVersion = 0;
    let box = {width: 320, height: 480};
    let fit = options.fit === 'page' ? 'page' : 'width';
    let zoom = clamp(Number(options.zoom) || 1, MIN_ZOOM, MAX_ZOOM);
    let compact = !!options.compact;
    let currentPage = 1;
    let lastWidth = 0;
    let lastHeight = 0;

    function clearTimer() {
        if (resizeTimer) {
            clearTimeout(resizeTimer);
            resizeTimer = 0;
        }
    }

    function cancelEntryTask(entry) {
        if (!entry) return;
        try {
            entry.renderTask?.cancel?.();
        } catch {
            /* 取消渲染失败不影响布局 */
        }
    }

    function releaseEntry(entry) {
        if (!entry) return;
        cancelEntryTask(entry);
        entry.canvas = null;
        entry.renderedVersion = -1;
        try {
            entry.slot?.replaceChildren();
        } catch {
            /* ignore */
        }
    }

    function applyEntrySize(entry) {
        const size = pageDisplaySize(entry.ratio, box, fit, zoom);
        entry.width = size.width;
        entry.height = size.height;
        if (entry.slot) {
            entry.slot.style.width = `${size.width.toFixed(2)}px`;
            entry.slot.style.height = `${size.height.toFixed(2)}px`;
        }
    }

    function enqueue(page) {
        if (!entries.has(page) || queueSet.has(page)) return;
        queue.push(page);
        queueSet.add(page);
    }

    function captureAnchor(clientX, clientY) {
        if (!host || !order.length) return null;
        const rect = host.getBoundingClientRect();
        const cx = Number.isFinite(clientX) ? clientX : rect.left + host.clientWidth / 2;
        const cy = Number.isFinite(clientY) ? clientY : rect.top + host.clientHeight / 2;
        const contentX = host.scrollLeft + (cx - rect.left);
        const contentY = host.scrollTop + (cy - rect.top);

        let lo = 0;
        let hi = order.length - 1;
        let best = order[0];
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const entry = order[mid];
            if (entry.slot.offsetTop <= contentY) {
                best = entry;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        const slotRect = best.slot.getBoundingClientRect();
        const pageLeft = slotRect.left - rect.left + host.scrollLeft;
        const pageTop = slotRect.top - rect.top + host.scrollTop;
        const width = Math.max(1, slotRect.width);
        const height = Math.max(1, slotRect.height);
        return {
            page: best.page,
            relX: clamp((contentX - pageLeft) / width, 0, 1),
            relY: clamp((contentY - pageTop) / height, 0, 1),
            vx: cx - rect.left,
            vy: cy - rect.top,
        };
    }

    function restoreAnchor(anchor) {
        if (!anchor || !host) return;
        const entry = entries.get(anchor.page);
        if (!entry) return;
        const rect = host.getBoundingClientRect();
        const slotRect = entry.slot.getBoundingClientRect();
        const pageLeft = slotRect.left - rect.left + host.scrollLeft;
        const pageTop = slotRect.top - rect.top + host.scrollTop;
        const targetLeft = pageLeft + anchor.relX * slotRect.width - anchor.vx;
        const targetTop = pageTop + anchor.relY * slotRect.height - anchor.vy;
        host.scrollLeft = Math.max(0, targetLeft);
        host.scrollTop = Math.max(0, targetTop);
    }

    function scrollToPage(page, emit) {
        if (!host || !doc) return currentPage;
        const target = clamp(Math.round(Number(page)) || 1, 1, doc.numPages || 1);
        const entry = entries.get(target);
        if (!entry) return currentPage;
        const rect = host.getBoundingClientRect();
        const slotRect = entry.slot.getBoundingClientRect();
        const top = Math.max(0, slotRect.top - rect.top + host.scrollTop - 8);
        host.scrollLeft = 0;
        host.scrollTop = top;
        currentPage = target;
        if (emit) {
            callbacks.onPageChange?.(target, (target / Math.max(1, doc.numPages)) * 100);
        }
        enqueue(target);
        enqueue(target - 1);
        enqueue(target + 1);
        processQueue();
        return target;
    }

    async function open(newDoc, initialPage) {
        clear();
        const mySession = session;
        if (!host || !newDoc || disposed) return false;

        let firstRatio = 1.414;
        try {
            const firstPage = await newDoc.getPage(1);
            const viewport = firstPage.getViewport({scale: 1});
            if (viewport.width > 0 && viewport.height > 0) {
                firstRatio = viewport.height / viewport.width;
            }
        } catch {
            firstRatio = 1.414;
        }
        if (disposed || mySession !== session) return false;

        doc = newDoc;
        entries = new Map();
        order = [];
        visible = new Set();
        queue = [];
        queueSet = new Set();
        processing = false;
        layoutVersion = 0;
        currentPage = clamp(Math.round(Number(initialPage)) || 1, 1, Math.max(1, doc.numPages || 1));

        const fragment = document.createDocumentFragment();
        for (let i = 1; i <= (doc.numPages || 0); i += 1) {
            const slot = document.createElement('div');
            slot.className = 'pdf-page-wrap';
            slot.dataset.page = String(i);
            const entry = {
                page: i,
                slot,
                ratio: firstRatio,
                canvas: null,
                renderedVersion: -1,
                rendering: false,
                renderTask: null,
                width: 0,
                height: 0,
            };
            entries.set(i, entry);
            order.push(entry);
            fragment.appendChild(slot);
        }
        host.replaceChildren(fragment);

        applyLayout(null);
        scrollToPage(currentPage, false);

        if (typeof IntersectionObserver !== 'undefined') {
            const observerSession = session;
            observer = new IntersectionObserver((observations) => {
                if (disposed || observerSession !== session) return;
                onIntersect(observations);
            }, {
                root: host,
                rootMargin: OBSERVER_MARGIN,
            });
            for (const entry of order) observer.observe(entry.slot);
        } else {
            // 极老 WebView 兜底：只渲染当前页附近
            for (let p = currentPage - 2; p <= currentPage + 2; p += 1) {
                if (entries.has(p)) visible.add(p);
            }
            enqueue(currentPage);
            processQueue();
        }
        return true;
    }

    function onIntersect(observations) {
        if (disposed || !doc) return;
        for (const observation of observations) {
            const page = Number(observation.target?.dataset?.page);
            const entry = entries.get(page);
            if (!entry) continue;
            if (observation.isIntersecting) {
                visible.add(page);
                if (!entry.canvas || entry.renderedVersion !== layoutVersion) enqueue(page);
            } else {
                visible.delete(page);
                queueSet.delete(page);
                queue = queue.filter((p) => p !== page);
                releaseEntry(entry);
            }
        }
        processQueue();
    }

    async function renderEntry(entry, mySession) {
        if (!doc || !host) return;
        const entryVersion = layoutVersion;
        entry.rendering = true;
        try {
            const page = await doc.getPage(entry.page);
            if (disposed || mySession !== session) return;
            if (entryVersion !== layoutVersion) return;
            const base = page.getViewport({scale: 1});
            if (!(base.width > 0 && base.height > 0)) return;
            const actualRatio = base.height / base.width;
            if (Number.isFinite(actualRatio) && actualRatio > 0
                && Math.abs(actualRatio - entry.ratio) > 0.002) {
                const hostRect = host.getBoundingClientRect();
                const slotRect = entry.slot.getBoundingClientRect();
                const oldTop = slotRect.top - hostRect.top + host.scrollTop;
                const oldHeight = slotRect.height;
                entry.ratio = actualRatio;
                applyEntrySize(entry);
                if (oldTop < host.scrollTop + 4) {
                    host.scrollTop = Math.max(0, host.scrollTop + (entry.height - oldHeight));
                }
            }
            if (!visible.has(entry.page) && entry.page !== currentPage) return;
            if (entry.renderedVersion === layoutVersion && entry.canvas) return;

            const displayWidth = entry.width;
            const displayHeight = entry.height;
            if (!(displayWidth > 0 && displayHeight > 0)) return;
            const pixelRatio = canvasPixelRatio(displayWidth, displayHeight);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.floor(displayWidth * pixelRatio));
            canvas.height = Math.max(1, Math.floor(displayHeight * pixelRatio));
            canvas.className = 'pdf-canvas';
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            const scale = displayWidth / base.width;
            const viewport = page.getViewport({scale});
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.scale(pixelRatio, pixelRatio);
            const renderTask = page.render({canvasContext: ctx, viewport});
            entry.renderTask = renderTask;
            await renderTask.promise;
            entry.renderTask = null;
            if (disposed || mySession !== session) return;
            if (entryVersion !== layoutVersion) return;
            if (!visible.has(entry.page) && entry.page !== currentPage) return;
            entry.canvas = canvas;
            entry.renderedVersion = entryVersion;
            if (entry.slot.isConnected) entry.slot.replaceChildren(canvas);
        } catch (err) {
            if (err?.name !== 'RenderingCancelledException') {
                console.warn('PDF 页面渲染失败', entry.page, err);
            }
        } finally {
            entry.rendering = false;
            entry.renderTask = null;
        }
    }

    function processQueue() {
        if (disposed || processing || !doc) return;
        processing = true;
        const mySession = session;
        (async () => {
            try {
                while (!disposed && mySession === session && doc) {
                    let nextEntry = null;
                    while (queue.length) {
                        const page = queue.shift();
                        queueSet.delete(page);
                        const entry = entries.get(page);
                        if (!entry) continue;
                        if (!visible.has(page) && page !== currentPage) continue;
                        if (entry.rendering) continue;
                        if (entry.canvas && entry.renderedVersion === layoutVersion) continue;
                        nextEntry = entry;
                        break;
                    }
                    if (!nextEntry) break;
                    await renderEntry(nextEntry, mySession);
                }
            } finally {
                if (mySession === session) processing = false;
            }
        })();
    }

    function applyLayout(anchor) {
        if (!host) return;
        box = contentBox(host, compact);
        for (const entry of order) applyEntrySize(entry);
        layoutVersion += 1;
        for (const entry of entries.values()) cancelEntryTask(entry);
        queue = [];
        queueSet = new Set();
        if (anchor) restoreAnchor(anchor);
        lastWidth = host.clientWidth;
        lastHeight = host.clientHeight;
        const pages = new Set(visible);
        pages.add(currentPage);
        pages.add(currentPage - 1);
        pages.add(currentPage + 1);
        for (const page of pages) enqueue(page);
        processQueue();
    }

    function relayout(anchor) {
        if (!doc) return;
        applyLayout(anchor === undefined ? captureAnchor() : anchor);
    }

    function setFit(nextFit) {
        const value = nextFit === 'page' ? 'page' : 'width';
        if (value === fit) return fit;
        const anchor = doc ? captureAnchor() : null;
        fit = value;
        if (doc) applyLayout(anchor);
        return fit;
    }

    function setZoom(nextZoom, clientX, clientY) {
        const raw = Number(nextZoom);
        const value = clamp(Math.round((Number.isFinite(raw) ? raw : zoom) * 100) / 100, MIN_ZOOM, MAX_ZOOM);
        if (Math.abs(value - zoom) < 0.01) return zoom;
        const anchor = doc ? captureAnchor(clientX, clientY) : null;
        zoom = value;
        if (doc) applyLayout(anchor);
        return zoom;
    }

    function setCompact(nextCompact) {
        const value = !!nextCompact;
        if (value === compact) return compact;
        const anchor = doc ? captureAnchor() : null;
        compact = value;
        if (doc) applyLayout(anchor);
        return compact;
    }

    function configure(next = {}) {
        if (next.fit !== undefined) fit = next.fit === 'page' ? 'page' : 'width';
        if (next.zoom !== undefined) {
            const raw = Number(next.zoom);
            zoom = clamp(Number.isFinite(raw) ? raw : zoom, MIN_ZOOM, MAX_ZOOM);
        }
        if (next.compact !== undefined) compact = !!next.compact;
        if (doc) applyLayout(captureAnchor());
    }

    function goToPage(page, opts = {}) {
        if (!doc) return currentPage;
        return scrollToPage(page, opts.emit !== false);
    }

    /**
     * 翻页按钮：连续滚动下当前页未看完时先滚完当前页剩余部分；
     * 到达页顶/页底边界时不再重置到当前页顶部。
     */
    function stepPage(dir) {
        if (!doc || !host) return currentPage;
        const entry = entries.get(currentPage);
        const rect = host.getBoundingClientRect();
        if (dir > 0) {
            if (entry) {
                const slotRect = entry.slot.getBoundingClientRect();
                const viewportBottom = rect.top + host.clientHeight;
                if (slotRect.bottom > viewportBottom + 1) {
                    const slotBottom = slotRect.bottom - rect.top + host.scrollTop;
                    const alignBottom = slotBottom - host.clientHeight + 16;
                    const maxStep = host.scrollTop + Math.max(120, host.clientHeight * 0.88);
                    host.scrollTop = Math.max(host.scrollTop + 1, Math.min(alignBottom, maxStep));
                    return currentPage;
                }
            }
            if (currentPage >= (doc.numPages || 1)) return currentPage;
            return scrollToPage(currentPage + 1, true);
        }
        if (entry) {
            const slotRect = entry.slot.getBoundingClientRect();
            if (slotRect.top - rect.top < -4) {
                const slotTop = slotRect.top - rect.top + host.scrollTop;
                host.scrollTop = Math.max(0, slotTop - 8);
                return currentPage;
            }
        }
        if (currentPage <= 1) return currentPage;
        return scrollToPage(currentPage - 1, true);
    }

    function clear() {
        session += 1;
        clearTimer();
        if (scrollRaf) {
            cancelAnimationFrame(scrollRaf);
            scrollRaf = 0;
        }
        doc = null;
        if (observer) {
            try { observer.disconnect(); } catch { /* ignore */ }
            observer = null;
        }
        for (const entry of entries.values()) cancelEntryTask(entry);
        entries = new Map();
        order = [];
        visible = new Set();
        queue = [];
        queueSet = new Set();
        processing = false;
        layoutVersion = 0;
        if (host) {
            try {
                host.replaceChildren();
                host.scrollLeft = 0;
                host.scrollTop = 0;
            } catch { /* ignore */ }
        }
    }

    function onScroll() {
        if (!doc || !order.length || disposed) return;
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            if (!doc || !order.length || disposed) return;
            const refY = host.scrollTop + host.clientHeight * 0.3;
            let lo = 0;
            let hi = order.length - 1;
            let best = order[0];
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const entry = order[mid];
                if (entry.slot.offsetTop <= refY) {
                    best = entry;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            const page = best.page;
            if (page !== currentPage) {
                currentPage = page;
                callbacks.onPageChange?.(page, (page / Math.max(1, doc.numPages)) * 100);
            }
        });
    }

    host.addEventListener('scroll', onScroll, {passive: true});

    if (typeof ResizeObserver !== 'undefined') {
        lastWidth = host.clientWidth;
        lastHeight = host.clientHeight;
        resizeObserver = new ResizeObserver(() => {
            if (disposed || !host) return;
            const width = host.clientWidth;
            const height = host.clientHeight;
            if (!doc) {
                lastWidth = width;
                lastHeight = height;
                return;
            }
            const widthChanged = Math.abs(width - lastWidth) > 1;
            const heightChanged = fit === 'page' && Math.abs(height - lastHeight) > 1;
            lastWidth = width;
            lastHeight = height;
            if (!widthChanged && !heightChanged) return;
            clearTimer();
            resizeTimer = setTimeout(() => {
                resizeTimer = 0;
                if (disposed || !doc) return;
                applyLayout(captureAnchor());
            }, 120);
        });
        resizeObserver.observe(host);
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        clear();
        clearTimer();
        if (resizeObserver) {
            try { resizeObserver.disconnect(); } catch { /* ignore */ }
            resizeObserver = null;
        }
        host.removeEventListener('scroll', onScroll);
    }

    return {
        open,
        clear,
        dispose,
        configure,
        relayout,
        setFit,
        setZoom,
        setCompact,
        goToPage,
        stepPage,
        captureAnchor,
        getFit: () => fit,
        getZoom: () => zoom,
        getCurrentPage: () => currentPage,
        hasDocument: () => !!doc,
    };
}
