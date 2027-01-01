/**
 * 首页快捷方式：网盘 `.db/首页/shortcuts.json` 为数据源，本机缓存用于快速启动与离线。
 *
 * 快捷方式只保存引用（书籍 ID / 曲目 ID 与轻量快照），不复制书籍或音频文件。
 * 写入串行并去抖，失败时保留本机修改并记录同步提示。
 */

import {useSyncExternalStore} from 'react';
import {api, errorText} from './api.js';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS, readCloudText} from './cloudData.js';

export const HOME_SHORTCUTS_SIDECAR = CLOUD_PATHS.homeShortcuts;
export const HOME_SHORTCUTS_LEGACY = LEGACY_CLOUD_PATHS.homeShortcuts;
export const HOME_SHORTCUTS_CACHE = 'home_shortcuts';
export const HOME_SHORTCUTS_VERSION = 1;

const TRACK_FIELDS = [
    'id', 'title', 'artist', 'album', 'albumArtist', 'folder', 'path', 'filename',
    'format', 'duration', 'size', 'version', 'modifiedTime', 'r2Key',
];

let state = emptyShortcutFile();
let syncError = '';
let authorized = false;
let loaded = false;
let loading = null;
let mutationSeq = 0;
let saveTimer = 0;
let writeChain = Promise.resolve();
const listeners = new Set();

function nowMs() {
    return Date.now();
}

export function emptyShortcutFile() {
    return {version: HOME_SHORTCUTS_VERSION, updatedAt: 0, shortcuts: []};
}

function cleanText(value, max = 160) {
    return String(value ?? '').trim().slice(0, max);
}

function sanitizeTrack(track) {
    if (!track || typeof track !== 'object') return null;
    const out = {};
    for (const field of TRACK_FIELDS) {
        if (track[field] !== undefined) out[field] = track[field];
    }
    return out.id ? out : null;
}

function normalizeShortcut(value) {
    if (!value || typeof value !== 'object') return null;
    const type = value.type === 'book' ? 'book' : (value.type === 'music' ? 'music' : '');
    if (!type) return null;
    const title = cleanText(value.title, 120);
    if (!title) return null;
    const sub = cleanText(value.sub, 120);
    if (type === 'book') {
        const bookId = cleanText(value.bookId, 120);
        const r2Key = cleanText(value.r2Key, 400);
        if (!bookId && !r2Key) return null;
        return {
            id: `book:${bookId || r2Key}`,
            type,
            title,
            sub,
            bookId,
            r2Key,
            version: cleanText(value.version, 120),
        };
    }
    const track = sanitizeTrack(value.track);
    const trackId = cleanText(value.trackId || track?.id, 240);
    if (!trackId) return null;
    return {
        id: `music:${trackId}`,
        type,
        title,
        sub,
        trackId,
        track: track || null,
    };
}

export function normalizeShortcutFile(value) {
    let data = value;
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch {
            data = null;
        }
    }
    if (Array.isArray(data)) data = {shortcuts: data};
    if (!data || typeof data !== 'object') return emptyShortcutFile();
    const seen = new Set();
    const shortcuts = [];
    for (const item of Array.isArray(data.shortcuts) ? data.shortcuts : []) {
        const shortcut = normalizeShortcut(item);
        if (!shortcut || seen.has(shortcut.id)) continue;
        seen.add(shortcut.id);
        shortcuts.push(shortcut);
    }
    const rawUpdated = Number(data.updatedAt);
    return {
        version: HOME_SHORTCUTS_VERSION,
        updatedAt: Number.isFinite(rawUpdated) && rawUpdated > 0 ? rawUpdated : 0,
        shortcuts,
    };
}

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

export function getHomeShortcutsFile() {
    return state;
}

export function useHomeShortcutsFile() {
    return useSyncExternalStore(subscribe, getHomeShortcutsFile, getHomeShortcutsFile);
}

export function useHomeShortcutsSyncError() {
    return useSyncExternalStore(
        subscribe,
        () => syncError,
        () => syncError,
    );
}

function setSyncErrorText(message) {
    const next = String(message || '');
    if (syncError === next) return;
    syncError = next;
    emit();
}

function clearSaveTimer() {
    if (!saveTimer) return;
    window.clearTimeout(saveTimer);
    saveTimer = 0;
}

function cacheState() {
    api.cacheSet(HOME_SHORTCUTS_CACHE, JSON.stringify(state)).catch(() => {});
}

function scheduleSave() {
    if (!authorized) return;
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        void flushHomeShortcuts();
    }, 800);
}

function commit(nextShortcuts, timestamp = nowMs()) {
    mutationSeq += 1;
    state = {
        version: HOME_SHORTCUTS_VERSION,
        updatedAt: timestamp,
        shortcuts: nextShortcuts,
    };
    cacheState();
    emit();
    scheduleSave();
}

export function loadHomeShortcuts(force = false) {
    if (!authorized) return Promise.resolve(state);
    if (loading) return loading;
    if (loaded && !force) return Promise.resolve(state);
    loaded = true;
    const startSeq = mutationSeq;
    loading = (async () => {
        try {
            if (!force) {
                const cachedRaw = await api.cacheGet(HOME_SHORTCUTS_CACHE).catch(() => null);
                if (cachedRaw != null && mutationSeq === startSeq) {
                    const cached = normalizeShortcutFile(cachedRaw);
                    if (cached.shortcuts.length || cached.updatedAt > state.updatedAt) {
                        state = cached;
                        emit();
                    }
                }
            }
            let remote = null;
            try {
                const remoteRaw = await readCloudText(HOME_SHORTCUTS_SIDECAR, HOME_SHORTCUTS_LEGACY);
                if (remoteRaw != null && String(remoteRaw).trim()) {
                    remote = normalizeShortcutFile(remoteRaw);
                }
            } catch (err) {
                if (mutationSeq === startSeq) {
                    setSyncErrorText(`快捷方式已加载本机缓存，暂时无法访问网盘：${errorText(err)}`);
                }
                return state;
            }
            if (mutationSeq !== startSeq) {
                scheduleSave();
                return state;
            }
            if (remote && remote.updatedAt > state.updatedAt) {
                state = remote;
                mutationSeq += 1;
                cacheState();
                emit();
                setSyncErrorText('');
            } else {
                const hasUnsynced = state.updatedAt > (remote?.updatedAt || 0)
                    || (state.shortcuts.length > 0 && (!remote || remote.shortcuts.length === 0));
                if (hasUnsynced) {
                    scheduleSave();
                } else if (remote) {
                    state = remote;
                    cacheState();
                    emit();
                }
                setSyncErrorText('');
            }
        } finally {
            loading = null;
        }
        return state;
    })();
    return loading;
}

export function flushHomeShortcuts() {
    clearSaveTimer();
    if (!authorized) return Promise.resolve();
    const snapshot = JSON.stringify(state);
    const run = writeChain.then(() => api.writeText(HOME_SHORTCUTS_SIDECAR, snapshot));
    writeChain = run.catch(() => {});
    return run
        .then(() => setSyncErrorText(''))
        .catch((err) => {
            setSyncErrorText(`快捷方式已保存在本机，暂时无法同步到网盘：${errorText(err)}`);
        });
}

export function setHomeShortcutsAuthorized(value) {
    const next = !!value;
    if (authorized === next) return;
    authorized = next;
    clearSaveTimer();
    mutationSeq += 1;
    loaded = false;
    loading = null;
    state = emptyShortcutFile();
    syncError = '';
    emit();
    if (next) void loadHomeShortcuts();
}

export function addHomeShortcut(raw) {
    const shortcut = normalizeShortcut(raw);
    if (!shortcut) return false;
    if (state.shortcuts.some((item) => item.id === shortcut.id)) return false;
    commit([...state.shortcuts, shortcut]);
    return true;
}

export function removeHomeShortcut(id) {
    const key = String(id || '');
    if (!key || !state.shortcuts.some((item) => item.id === key)) return false;
    commit(state.shortcuts.filter((item) => item.id !== key));
    return true;
}

export function toggleHomeShortcut(raw) {
    const shortcut = normalizeShortcut(raw);
    if (!shortcut) return false;
    if (state.shortcuts.some((item) => item.id === shortcut.id)) {
        removeHomeShortcut(shortcut.id);
        return false;
    }
    return addHomeShortcut(shortcut);
}

export function isHomeShortcut(id) {
    return state.shortcuts.some((item) => item.id === id);
}

export function bookShortcutId(bookId) {
    return `book:${String(bookId || '')}`;
}

export function musicShortcutId(trackId) {
    return `music:${String(trackId || '')}`;
}

export function bookShortcutOf(book) {
    if (!book?.id && !book?.r2Key) return null;
    const title = cleanText(book.title || book.filename || String(book.r2Key || '').split('/').pop(), 120);
    if (!title) return null;
    return {
        type: 'book',
        title,
        sub: '书籍',
        bookId: book.id || '',
        r2Key: book.r2Key || '',
        version: book.version || '',
    };
}

export function musicShortcutOf(track) {
    if (!track?.id) return null;
    const title = cleanText(track.title || track.filename || track.id, 120);
    const sub = cleanText([track.artist, track.album].filter(Boolean).join(' · ') || '音乐', 120);
    return {
        type: 'music',
        title,
        sub,
        trackId: track.id,
        track: sanitizeTrack(track),
    };
}
