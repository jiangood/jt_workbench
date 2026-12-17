let barEl = null;
let activeCount = 0;
let showTimer = null;
let hideTimer = null;

function ensureBar() {
    if (barEl && barEl.isConnected) return barEl;
    if (typeof document === 'undefined' || !document.body) return null;
    const el = document.createElement('div');
    el.className = 'jt-top-loading-bar';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<i></i>';
    document.body.appendChild(el);
    barEl = el;
    return el;
}

/** 轻量顶部进度条：替代整页遮罩式加载，交互时只给一个不打断阅读的提示。 */
export function startLoadingBar() {
    activeCount += 1;
    if (activeCount !== 1) return;
    if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
    }
    if (showTimer) return;
    showTimer = setTimeout(() => {
        showTimer = null;
        const el = ensureBar();
        if (!el) return;
        el.classList.add('is-active');
    }, 90);
}

export function stopLoadingBar() {
    if (activeCount <= 0) return;
    activeCount -= 1;
    if (activeCount !== 0) return;
    if (showTimer) {
        clearTimeout(showTimer);
        showTimer = null;
    }
    const el = barEl;
    if (!el) return;
    el.classList.remove('is-active');
    el.classList.add('is-done');
    hideTimer = setTimeout(() => {
        hideTimer = null;
        el.classList.remove('is-done');
    }, 220);
}
