/**
 * 书籍阅读进度的全局内存 + 网盘同步存储。
 *
 * 阅读器与全局听书播放器都可能更新同一份 `book-progress.json`，放在同一个模块里
 * 读写可以避免两处各自持有一份 ref 互相覆盖；本机缓存先落盘，网盘写入串行并去抖。
 */

import {useSyncExternalStore} from 'react';
import {api, errorText} from './api.js';
import {
    BOOKS_PROGRESS_CACHE,
    BOOKS_SIDECAR,
    emptyProgressFile,
    mergeBookProgress,
    mergeProgressFiles,
    moveBookProgress,
    normalizeProgressFile,
    progressFilesEqual,
    removeBookProgress as removeProgressEntry,
} from './books.js';

let state = emptyProgressFile();
let syncError = '';
const listeners = new Set();

let authorized = false;
let hydrated = false;
let hydrating = null;
let preOps = [];

let saveTimer = 0;
let writeChain = Promise.resolve();

function emit() {
    listeners.forEach((listener) => {
        try {
            listener();
        } catch {
            /* 订阅方已卸载 */
        }
    });
}

function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function getBookProgressFile() {
    return state;
}

export function getBookProgressSyncError() {
    return syncError;
}

export function useBookProgressFile() {
    return useSyncExternalStore(subscribe, getBookProgressFile, getBookProgressFile);
}

export function useBookProgressSyncError() {
    return useSyncExternalStore(subscribe, getBookProgressSyncError, getBookProgressSyncError);
}

export function setBookProgressSyncError(message) {
    const next = String(message || '');
    if (syncError === next) return;
    syncError = next;
    emit();
}

function cacheState() {
    api.cacheSet(BOOKS_PROGRESS_CACHE, JSON.stringify(state)).catch(() => {});
}

function clearSaveTimer() {
    if (!saveTimer) return;
    window.clearTimeout(saveTimer);
    saveTimer = 0;
}

function scheduleProgressSave() {
    if (!authorized) return;
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        void flushBookProgress();
    }, 900);
}

function applyOp(base, op) {
    if (op.type === 'update') {
        return mergeBookProgress(base, op.key, op.patch);
    }
    if (op.type === 'move') {
        return moveBookProgress(base, op.oldKey, op.newKey, op.patch, op.bookId);
    }
    if (op.type === 'remove') {
        return removeProgressEntry(base, op.key);
    }
    return base;
}

/** 首次使用前加载本机缓存；若此前已有更新，按顺序重放到缓存之上，避免覆盖其他书籍进度。 */
export function ensureBookProgressLoaded() {
    if (hydrated) return Promise.resolve();
    if (hydrating) return hydrating;
    hydrating = (async () => {
        let base = emptyProgressFile();
        try {
            const raw = await api.cacheGet(BOOKS_PROGRESS_CACHE);
            if (raw != null) base = normalizeProgressFile(raw);
        } catch {
            /* 读不到缓存时使用空进度 */
        }
        const ops = preOps;
        preOps = [];
        for (const op of ops) base = applyOp(base, op);
        state = base;
        hydrated = true;
        hydrating = null;
        emit();
        if (ops.length) {
            cacheState();
            scheduleProgressSave();
        }
    })();
    return hydrating;
}

function mutate(op, next) {
    state = next;
    emit();
    if (!hydrated) {
        preOps.push(op);
        return;
    }
    cacheState();
    scheduleProgressSave();
}

export function updateBookProgress(key, patch) {
    if (!key || !patch || typeof patch !== 'object') return;
    mutate({type: 'update', key, patch}, mergeBookProgress(state, key, patch));
}

export function removeBookProgress(key) {
    if (!key) return;
    mutate({type: 'remove', key}, removeProgressEntry(state, key));
}

export function moveBookProgressKey(oldKey, newKey, patch = {}, bookId = null) {
    if (!oldKey || !newKey) return;
    const next = moveBookProgress(state, oldKey, newKey, patch, bookId);
    mutate({type: 'move', oldKey, newKey, patch, bookId}, next);
}

/** 合并网盘上的进度文件（读取时以较新的 lastReadAt 为准）。 */
export async function mergeRemoteBookProgress(remoteValue) {
    await ensureBookProgressLoaded();
    const remote = normalizeProgressFile(remoteValue);
    const merged = mergeProgressFiles(state, remote);
    if (!progressFilesEqual(merged, state)) {
        state = merged;
        emit();
        cacheState();
    }
    if (!progressFilesEqual(merged, remote)) {
        scheduleProgressSave();
    }
    return merged;
}

/** 立即把当前进度写入网盘；写入失败只记录同步提示，不抛出异常。 */
export function flushBookProgress() {
    clearSaveTimer();
    if (!authorized || !hydrated) return Promise.resolve();
    const snapshot = JSON.stringify(state);
    const run = writeChain.then(() => api.writeText(BOOKS_SIDECAR, snapshot));
    writeChain = run.catch(() => {});
    return run
        .then(() => {
            setBookProgressSyncError('');
        })
        .catch((err) => {
            setBookProgressSyncError(`阅读进度已保存在本机，暂时无法同步到网盘：${errorText(err)}`);
        });
}

export function setBookProgressAuthorized(value) {
    const next = !!value;
    authorized = next;
    if (!next) clearSaveTimer();
}

/** 退出授权/切换账号时清空内存视图，下次授权后重新从缓存加载。 */
export function resetBookProgress() {
    clearSaveTimer();
    preOps = [];
    hydrating = null;
    hydrated = false;
    state = emptyProgressFile();
    syncError = '';
    emit();
}
