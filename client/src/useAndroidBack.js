import {useEffect, useRef} from 'react';

/**
 * Android 硬件返回键处理栈：
 * - 同一时刻只注册一个 Tauri 监听，避免多个监听同时触发；
 * - 后注册 / 优先级高的处理器先执行，返回 false 时继续交给下一个处理器；
 * - 没有任何处理器时注销监听，恢复系统默认行为（返回桌面/最小化）。
 */
const entries = [];
let nextId = 1;
let listenerHandle = null;
let listenerPending = false;

function unregisterListener(handle) {
    try {
        const result = handle?.unregister?.();
        if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
        /* ignore */
    }
}

function handleBackButton() {
    const ordered = [...entries].sort((a, b) => (
        (b.priority - a.priority) || (b.id - a.id)
    ));
    for (const entry of ordered) {
        try {
            const result = entry.handlerRef.current?.();
            if (result !== false) return;
        } catch (err) {
            console.error('Android 返回键处理失败', err);
        }
    }
}

function syncListener() {
    const shouldListen = entries.length > 0;
    if (shouldListen && !listenerHandle && !listenerPending) {
        listenerPending = true;
        import('@tauri-apps/api/app')
            .then(({onBackButtonPress}) => onBackButtonPress(handleBackButton))
            .then((handle) => {
                listenerPending = false;
                if (entries.length > 0) listenerHandle = handle;
                else unregisterListener(handle);
            })
            .catch(() => {
                listenerPending = false;
            });
    } else if (!shouldListen && listenerHandle) {
        const handle = listenerHandle;
        listenerHandle = null;
        unregisterListener(handle);
    }
}

/**
 * 注册 Android 返回键处理函数。
 * 处理函数返回 true（或其它非 false 值）表示已消费该次返回键；
 * 返回 false 表示交给下一层处理（例如页面内部返回后再回到上一标签页）。
 */
export function useAndroidBack(handler, {enabled = true, priority = 0} = {}) {
    const handlerRef = useRef(handler);
    handlerRef.current = handler;
    useEffect(() => {
        if (!enabled) return undefined;
        const entry = {id: nextId++, priority, handlerRef};
        entries.push(entry);
        syncListener();
        return () => {
            const index = entries.indexOf(entry);
            if (index >= 0) entries.splice(index, 1);
            syncListener();
        };
    }, [enabled, priority]);
}
