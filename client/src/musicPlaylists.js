/**
 * 音乐歌单：网盘 `.db/音乐/playlists.json` 为唯一数据源，本机缓存用于离线与快速启动。
 *
 * 歌单只保存曲目 ID（由网盘路径决定），不复制音频文件；删除网盘音频或重命名后由
 * 页面同步维护歌单引用。写入串行并去抖，失败时保留本机缓存并记录同步提示。
 */

import {useSyncExternalStore} from 'react';
import {api, errorText} from './api.js';
import {CLOUD_PATHS, LEGACY_CLOUD_PATHS, readCloudText} from './cloudData.js';
import {newId} from './notes.js';

export const MUSIC_PLAYLISTS_SIDECAR = CLOUD_PATHS.musicPlaylists;
export const MUSIC_PLAYLISTS_LEGACY = LEGACY_CLOUD_PATHS.musicPlaylists;
export const MUSIC_PLAYLISTS_CACHE = 'music_playlists';
export const MUSIC_PLAYLISTS_VERSION = 1;
export const MAX_PLAYLIST_NAME = 60;

let state = emptyPlaylistFile();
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

export function emptyPlaylistFile() {
    return {version: MUSIC_PLAYLISTS_VERSION, updatedAt: 0, playlists: []};
}

function normalizeName(value) {
    return String(value ?? '').trim().slice(0, MAX_PLAYLIST_NAME);
}

function normalizeTrackIds(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const result = [];
    for (const item of value) {
        const id = String(item ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        result.push(id);
    }
    return result;
}

function normalizePlaylist(value) {
    if (!value || typeof value !== 'object') return null;
    const name = normalizeName(value.name);
    if (!name) return null;
    const createdAt = Number(value.createdAt);
    const updatedAt = Number(value.updatedAt);
    return {
        id: String(value.id || newId()).trim() || newId(),
        name,
        trackIds: normalizeTrackIds(value.trackIds),
        createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : nowMs(),
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : nowMs(),
    };
}

export function normalizePlaylistFile(value) {
    let data = value;
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch {
            data = null;
        }
    }
    if (Array.isArray(data)) data = {playlists: data};
    if (!data || typeof data !== 'object') return emptyPlaylistFile();
    const seen = new Set();
    const playlists = [];
    for (const item of Array.isArray(data.playlists) ? data.playlists : []) {
        const playlist = normalizePlaylist(item);
        if (!playlist) continue;
        if (seen.has(playlist.id)) playlist.id = newId();
        seen.add(playlist.id);
        playlists.push(playlist);
    }
    const rawUpdated = Number(data.updatedAt);
    const itemUpdated = playlists.reduce((max, item) => Math.max(max, item.updatedAt), 0);
    const updatedAt = Number.isFinite(rawUpdated) && rawUpdated > 0
        ? Math.max(rawUpdated, itemUpdated)
        : itemUpdated;
    return {version: MUSIC_PLAYLISTS_VERSION, updatedAt, playlists};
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

export function getMusicPlaylistsFile() {
    return state;
}

export function getMusicPlaylistsSyncError() {
    return syncError;
}

export function useMusicPlaylistsFile() {
    return useSyncExternalStore(subscribe, getMusicPlaylistsFile, getMusicPlaylistsFile);
}

export function useMusicPlaylistsSyncError() {
    return useSyncExternalStore(subscribe, getMusicPlaylistsSyncError, getMusicPlaylistsSyncError);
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
    api.cacheSet(MUSIC_PLAYLISTS_CACHE, JSON.stringify(state)).catch(() => {});
}

function scheduleSave() {
    if (!authorized) return;
    clearSaveTimer();
    saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        void flushMusicPlaylists();
    }, 800);
}

function findPlaylist(id) {
    return state.playlists.find((item) => item.id === id) || null;
}

function commit(nextPlaylists, timestamp = nowMs()) {
    mutationSeq += 1;
    state = {
        version: MUSIC_PLAYLISTS_VERSION,
        updatedAt: timestamp,
        playlists: nextPlaylists,
    };
    cacheState();
    emit();
    scheduleSave();
}

function updatePlaylist(id, updater) {
    let changed = false;
    const timestamp = nowMs();
    const next = state.playlists.map((playlist) => {
        if (playlist.id !== id) return playlist;
        const updated = updater(playlist, timestamp);
        if (!updated || updated === playlist) return playlist;
        changed = true;
        return updated;
    });
    if (!changed) return false;
    commit(next, timestamp);
    return true;
}

/** 首次授权后读取本机缓存，再与网盘文件按 updatedAt 对齐。 */
export function loadMusicPlaylists(force = false) {
    if (!authorized) return Promise.resolve(state);
    if (loading) return loading;
    if (loaded && !force) return Promise.resolve(state);
    loaded = true;
    const startSeq = mutationSeq;
    loading = (async () => {
        try {
            if (!force) {
                const cachedRaw = await api.cacheGet(MUSIC_PLAYLISTS_CACHE).catch(() => null);
                if (cachedRaw != null && mutationSeq === startSeq) {
                    const cached = normalizePlaylistFile(cachedRaw);
                    if (cached.playlists.length || cached.updatedAt > state.updatedAt) {
                        state = cached;
                        emit();
                    }
                }
            }
            let remote = null;
            try {
                const remoteRaw = await readCloudText(MUSIC_PLAYLISTS_SIDECAR, MUSIC_PLAYLISTS_LEGACY);
                if (remoteRaw != null && String(remoteRaw).trim()) {
                    remote = normalizePlaylistFile(remoteRaw);
                }
            } catch (err) {
                if (mutationSeq === startSeq) {
                    setSyncErrorText(`歌单已加载本机缓存，暂时无法访问网盘：${errorText(err)}`);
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
                    || (state.playlists.length > 0 && (!remote || remote.playlists.length === 0));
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

export function flushMusicPlaylists() {
    clearSaveTimer();
    if (!authorized) return Promise.resolve();
    const snapshot = JSON.stringify(state);
    const run = writeChain.then(() => api.writeText(MUSIC_PLAYLISTS_SIDECAR, snapshot));
    writeChain = run.catch(() => {});
    return run
        .then(() => setSyncErrorText(''))
        .catch((err) => {
            setSyncErrorText(`歌单已保存在本机，暂时无法同步到网盘：${errorText(err)}`);
        });
}

/** 退出授权或切换账号时清空内存视图，避免把旧账号歌单写入新目录。 */
export function setMusicPlaylistsAuthorized(value) {
    const next = !!value;
    if (authorized === next) return;
    authorized = next;
    clearSaveTimer();
    mutationSeq += 1;
    loaded = false;
    loading = null;
    state = emptyPlaylistFile();
    syncError = '';
    emit();
    if (next) void loadMusicPlaylists();
}

export function createPlaylist(rawName, initialTrackIds = []) {
    const name = normalizeName(rawName);
    if (!name) throw new Error('请输入歌单名称');
    const lower = name.toLowerCase();
    if (state.playlists.some((item) => item.name.toLowerCase() === lower)) {
        throw new Error('已存在同名歌单');
    }
    const timestamp = nowMs();
    const playlist = {
        id: newId(),
        name,
        trackIds: normalizeTrackIds(initialTrackIds),
        createdAt: timestamp,
        updatedAt: timestamp,
    };
    commit([...state.playlists, playlist], timestamp);
    return playlist;
}

export function renamePlaylist(id, rawName) {
    const name = normalizeName(rawName);
    if (!name) throw new Error('请输入歌单名称');
    const target = findPlaylist(id);
    if (!target) throw new Error('歌单不存在或已删除');
    const lower = name.toLowerCase();
    if (state.playlists.some((item) => item.id !== id && item.name.toLowerCase() === lower)) {
        throw new Error('已存在同名歌单');
    }
    if (target.name === name) return target;
    let result = null;
    updatePlaylist(id, (playlist, timestamp) => {
        result = {...playlist, name, updatedAt: timestamp};
        return result;
    });
    return result;
}

export function deletePlaylist(id) {
    const target = findPlaylist(id);
    if (!target) return false;
    commit(state.playlists.filter((item) => item.id !== id));
    return true;
}

export function addTracksToPlaylist(id, rawTrackIds) {
    const target = findPlaylist(id);
    if (!target) throw new Error('歌单不存在或已删除');
    const incoming = normalizeTrackIds(rawTrackIds);
    if (!incoming.length) return 0;
    const existing = new Set(target.trackIds);
    const additions = incoming.filter((trackId) => !existing.has(trackId));
    if (!additions.length) return 0;
    updatePlaylist(id, (playlist, timestamp) => ({
        ...playlist,
        trackIds: [...playlist.trackIds, ...additions],
        updatedAt: timestamp,
    }));
    return additions.length;
}

export function removeTrackFromPlaylist(id, trackId) {
    const target = findPlaylist(id);
    if (!target || !target.trackIds.includes(trackId)) return false;
    return updatePlaylist(id, (playlist, timestamp) => ({
        ...playlist,
        trackIds: playlist.trackIds.filter((item) => item !== trackId),
        updatedAt: timestamp,
    }));
}

export function movePlaylistTrack(id, trackId, delta) {
    const target = findPlaylist(id);
    if (!target) return false;
    const index = target.trackIds.indexOf(trackId);
    const nextIndex = index + Number(delta || 0);
    if (index < 0 || nextIndex < 0 || nextIndex >= target.trackIds.length || nextIndex === index) {
        return false;
    }
    const trackIds = [...target.trackIds];
    [trackIds[index], trackIds[nextIndex]] = [trackIds[nextIndex], trackIds[index]];
    return updatePlaylist(id, (playlist, timestamp) => ({
        ...playlist,
        trackIds,
        updatedAt: timestamp,
    }));
}

export function removeTrackFromAllPlaylists(trackId) {
    const id = String(trackId || '').trim();
    if (!id) return 0;
    const timestamp = nowMs();
    let removed = 0;
    const next = state.playlists.map((playlist) => {
        if (!playlist.trackIds.includes(id)) return playlist;
        removed += 1;
        return {
            ...playlist,
            trackIds: playlist.trackIds.filter((item) => item !== id),
            updatedAt: timestamp,
        };
    });
    if (!removed) return 0;
    commit(next, timestamp);
    return removed;
}

/** 音频文件重命名后曲目 ID 会变化，把歌单中的旧引用迁移到新 ID。 */
export function replaceTrackIdInPlaylists(oldId, newIdValue) {
    const from = String(oldId || '').trim();
    const to = String(newIdValue || '').trim();
    if (!from || !to || from === to) return 0;
    const timestamp = nowMs();
    let replaced = 0;
    const next = state.playlists.map((playlist) => {
        if (!playlist.trackIds.includes(from)) return playlist;
        replaced += 1;
        const trackIds = [];
        for (const id of playlist.trackIds) {
            const mapped = id === from ? to : id;
            if (!trackIds.includes(mapped)) trackIds.push(mapped);
        }
        return {...playlist, trackIds, updatedAt: timestamp};
    });
    if (!replaced) return 0;
    commit(next, timestamp);
    return replaced;
}
