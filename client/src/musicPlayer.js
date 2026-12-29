import {useRef, useSyncExternalStore} from 'react';
import {api, errorText} from './api.js';
import {
    MUSIC_FX_CACHE,
    MUSIC_LAST_TRACK_CACHE,
    MUSIC_LIST_CACHE,
    MUSIC_PREFS_CACHE,
    extensionOf,
    formatSupportInfo,
    mimeForTrack,
    normalizeBluetoothAutoPlayDevices,
    normalizePlayerPrefs,
    parseLrc,
    sidecarPath,
    sortTracksByName,
    trackCacheInfo,
} from './music.js';
import {
    attachAudioFx,
    configureAudioFx,
    getAudioFxState,
    loadAudioFx,
    resumeAudioFx,
    subscribeAudioFx,
} from './audioFx.js';
import {registerMusicStopper, stopSpeechForMusic} from './playbackBus.js';

const initialState = {
    queue: [],
    currentTrack: null,
    isPlaying: false,
    isBuffering: false,
    isPreparing: false,
    isStreaming: false,
    downloadProgress: null,
    positionMs: 0,
    durationMs: 0,
    lyricLines: [],
    lyricLoading: false,
    playerError: null,
    notice: null,
    repeatMode: 'off',
    shuffleEnabled: false,
    playbackSpeed: 1,
    sleepTimerRemainingMs: null,
    sleepTimerAfterCurrent: false,
    cacheInfo: {},
    audioBackend: 'html',
    exclusiveSupported: false,
    exclusiveMode: false,
    replayGain: 'off',
    autoPlayBluetooth: true,
    bluetoothAutoPlayDevices: [],
};

export const PLAY_MODES = ['order', 'all', 'one', 'shuffle'];

export function playModeLabel(mode) {
    if (mode === 'all') return '列表循环';
    if (mode === 'one') return '单曲循环';
    if (mode === 'shuffle') return '随机播放';
    return '顺序播放';
}

export function resolvePlayMode(value = state) {
    if (value?.shuffleEnabled) return value.repeatMode === 'one' ? 'one' : 'shuffle';
    if (value?.repeatMode === 'one') return 'one';
    if (value?.repeatMode === 'all') return 'all';
    return 'order';
}

let state = initialState;
const listeners = new Set();

function getState() {
    return state;
}

function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function setState(patch) {
    const next = typeof patch === 'function' ? patch(state) : patch;
    state = {...state, ...next};
    listeners.forEach((listener) => listener());
    syncSystemPlayback();
}

export function useMusicPlayer() {
    return useSyncExternalStore(subscribe, getState, getState);
}

export function useMusicSelector(selector, equality = Object.is) {
    const selectorRef = useRef(selector);
    selectorRef.current = selector;
    const cacheRef = useRef({state: null, value: null, ready: false});
    const getSnapshot = () => {
        if (cacheRef.current.ready && cacheRef.current.state === state) {
            return cacheRef.current.value;
        }
        const next = selectorRef.current(state);
        if (cacheRef.current.ready && equality(cacheRef.current.value, next)) {
            cacheRef.current.state = state;
            return cacheRef.current.value;
        }
        cacheRef.current = {state, value: next, ready: true};
        return next;
    };
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

let audio = null;
let blobUrl = null;
let sourceSeq = 0;
let playSeq = 0;
let activeFilename = null;
let activeSourceKind = null;
let activeStreamToken = null;
let fallbackTried = false;
let pendingSeekMs = null;
let tickHandle = null;
let prefsLoaded = false;
const dirtyPrefKeys = new Set();
let progressListenerReady = false;
let serviceListenerReady = false;
let serviceSignature = '';
let serviceCommandChain = Promise.resolve();
let shuffleOrder = [];
let sleepDeadline = null;
let sleepInterval = null;

// 原生音频引擎状态（Windows 为 libmpv，Android 为 Media3 ExoPlayer）
let mpvDetectPromise = null;
let mpvStatus = null;
let mpvAvailable = false;
let mpvPolling = false;
let mpvEndedHandled = false;
let mpvQueuedNext = null;
let mpvNextApplied = undefined;
let mpvLoopApplied = undefined;
let mpvPlaybackStarted = false;
let nativeQueueSignature = '';
let mpvFxSubscribed = false;

function buildProtocolUrl(filename) {
    try {
        const internals = window.__TAURI_INTERNALS__;
        if (internals && typeof internals.convertFileSrc === 'function') {
            return internals.convertFileSrc(filename, 'jtaudio');
        }
    } catch {
        /* 回退到字节 URL */
    }
    return null;
}

function revokeBlobUrl() {
    if (!blobUrl) return;
    try {
        URL.revokeObjectURL(blobUrl);
    } catch {
        /* ignore */
    }
    blobUrl = null;
}

function clearNotice() {
    setState({notice: null, playerError: null});
}

export {clearNotice};

function ensureTicker() {
    if (tickHandle || typeof window === 'undefined') return;
    tickHandle = window.setInterval(() => {
        if (mpvAvailable) {
            void pollMpvState();
            return;
        }
        if (!audio || !state.currentTrack) return;
        const pos = Math.max(0, Math.round((audio.currentTime || 0) * 1000));
        const dur = Number.isFinite(audio.duration) && audio.duration > 0
            ? Math.round(audio.duration * 1000)
            : state.durationMs;
        if (Math.abs(pos - state.positionMs) > 40 || dur !== state.durationMs) {
            setState({positionMs: pos, durationMs: dur});
        }
    }, 250);
}

function ensurePrefs() {
    if (prefsLoaded) return;
    prefsLoaded = true;
    configureAudioFx({
        onChange: (value) => api.cacheSet(MUSIC_FX_CACHE, JSON.stringify(value)).catch(() => {}),
    });
    api.cacheGet(MUSIC_FX_CACHE).then((raw) => {
        if (raw) loadAudioFx(raw);
    }).catch(() => {});
    api.cacheGet(MUSIC_PREFS_CACHE).then((raw) => {
        if (!raw) return;
        const prefs = normalizePlayerPrefs(raw);
        const patch = {};
        if (!dirtyPrefKeys.has('repeatMode') || !dirtyPrefKeys.has('shuffle')) {
            let repeatMode = prefs.repeatMode;
            let shuffle = prefs.shuffle;
            if (shuffle && repeatMode === 'one') shuffle = false;
            else if (shuffle) repeatMode = 'all';
            if (!dirtyPrefKeys.has('repeatMode')) patch.repeatMode = repeatMode;
            if (!dirtyPrefKeys.has('shuffle')) patch.shuffleEnabled = shuffle;
        }
        if (!dirtyPrefKeys.has('playbackSpeed')) patch.playbackSpeed = prefs.playbackSpeed;
        if (!dirtyPrefKeys.has('exclusiveMode')) patch.exclusiveMode = prefs.exclusiveMode;
        if (!dirtyPrefKeys.has('replayGain')) patch.replayGain = prefs.replayGain;
        if (!dirtyPrefKeys.has('autoPlayBluetooth')) patch.autoPlayBluetooth = prefs.autoPlayBluetooth;
        if (!dirtyPrefKeys.has('bluetoothAutoPlayDevices')) {
            patch.bluetoothAutoPlayDevices = prefs.bluetoothAutoPlayDevices;
        }
        if (!Object.keys(patch).length) return;
        setState(patch);
        if ('playbackSpeed' in patch) applySpeed();
        if ('exclusiveMode' in patch) applyOutputSettings();
        if ('replayGain' in patch && mpvAvailable) applyReplayGainSettings();
        if ('shuffleEnabled' in patch && patch.shuffleEnabled) {
            const currentId = state.currentTrack?.id;
            if (currentId) resetShuffleOrder(currentId, state.queue);
        }
    }).catch(() => {});
}

function persistPrefs(changedKey = '') {
    if (changedKey) dirtyPrefKeys.add(changedKey);
    const prefs = {
        repeatMode: state.repeatMode,
        shuffle: state.shuffleEnabled,
        playbackSpeed: state.playbackSpeed,
        exclusiveMode: state.exclusiveMode,
        replayGain: state.replayGain,
        autoPlayBluetooth: state.autoPlayBluetooth !== false,
        bluetoothAutoPlayDevices: state.bluetoothAutoPlayDevices || [],
    };
    api.cacheSet(MUSIC_PREFS_CACHE, JSON.stringify(prefs)).catch(() => {});
}

function setupProgressListener() {
    if (progressListenerReady || typeof window === 'undefined') return;
    progressListenerReady = true;
    import('@tauri-apps/api/event')
        .then(({listen}) => listen('music-cache-progress', (event) => {
            const payload = event?.payload;
            if (!payload || !state.currentTrack || payload.id !== state.currentTrack.id) return;
            if (payload.done) {
                setState({downloadProgress: null});
                return;
            }
            const total = Number(payload.total) || 0;
            const received = Number(payload.received) || 0;
            const percent = total > 0
                ? Math.min(100, Math.max(0, Math.round((received / total) * 100)))
                : (payload.percent != null ? Math.max(0, Math.min(100, Number(payload.percent))) : null);
            setState({downloadProgress: {received, total, percent}});
        }).catch(() => {}))
        .catch(() => {});
}

function enqueueServiceCall(call) {
    serviceCommandChain = serviceCommandChain.then(call).catch(() => {});
}

function syncSystemPlayback(force = false) {
    const track = state.currentTrack;
    if (!track) {
        if (force || serviceSignature) {
            serviceSignature = '';
            enqueueServiceCall(() => api.musicServiceStop());
        }
        return;
    }
    const payload = {
        title: track.title || '未命名音乐',
        artist: track.artist || '',
        album: track.album || '',
        playing: !!state.isPlaying && !state.isPreparing,
        durationMs: Math.round(state.durationMs || 0),
        positionMs: Math.round(state.positionMs || 0),
        speed: Number(state.playbackSpeed) || 1,
    };
    const positionKey = payload.playing ? '' : Math.round(payload.positionMs / 1000);
    const signature = [
        track.id || '',
        payload.title,
        payload.artist,
        payload.album,
        payload.playing ? '1' : '0',
        payload.durationMs,
        positionKey,
        payload.speed,
    ].join('|');
    if (!force && signature === serviceSignature) return;
    serviceSignature = signature;
    enqueueServiceCall(() => api.musicServiceSync(payload));
}

function setupServiceControlListener() {
    if (serviceListenerReady || typeof window === 'undefined') return;
    serviceListenerReady = true;
    import('@tauri-apps/api/core')
        .then(({addPluginListener}) => addPluginListener('music-service', 'music-control', (payload) => {
            const action = String(payload?.action || '');
            if (action === 'play') {
                if (!state.isPlaying && state.currentTrack) togglePlayPause();
            } else if (action === 'pause') {
                if (state.isPlaying) togglePlayPause();
            } else if (action === 'toggle') {
                togglePlayPause();
            } else if (action === 'prev') {
                playSibling(-1);
            } else if (action === 'next') {
                playSibling(1);
            } else if (action === 'stop') {
                stopAndClear();
            } else if (action.startsWith('seek:')) {
                const ms = Number(action.slice(5));
                if (Number.isFinite(ms)) seekTo(ms);
            } else if (action === 'bluetooth-auto-play') {
                void handleBluetoothAutoPlay(payload);
            }
        }))
        .catch(() => {});
}

function maybePromptBluetoothPermission() {
    if (typeof window === 'undefined' || !window.__TAURI_INTERNALS__) return;
    const key = 'jt.bluetoothAutoPlay.permissionAsked.v1';
    try {
        if (window.localStorage.getItem(key) === '1') return;
    } catch {
        return;
    }
    api.appInfo().then((info) => {
        if (info?.platform !== 'android') return;
        if (state.autoPlayBluetooth === false) return;
        try {
            window.localStorage.setItem(key, '1');
        } catch {
            /* ignore */
        }
        api.musicServiceRequestBluetoothPermission().catch(() => {});
    }).catch(() => {});
}

export function initMusicPlayer() {
    ensurePrefs();
    ensureTicker();
    setupProgressListener();
    setupAutoCacheListener();
    setupServiceControlListener();
    maybePromptBluetoothPermission();
    void detectAudioEngine();
}

function setupAutoCacheListener() {
    if (typeof window === 'undefined' || window.__jtAutoCacheListenerReady) return;
    window.__jtAutoCacheListenerReady = true;
    import('@tauri-apps/api/event')
        .then(({listen}) => listen('music-auto-cache-item', (event) => {
            const payload = event?.payload;
            if (!payload?.id || payload.error) return;
            const result = payload.result || {};
            if (!(Number(result.cachedSize || 0) > 0)) return;
            const existing = state.cacheInfo?.[payload.id] || {};
            const merged = {
                ...existing,
                ...result,
                ...(payload.lyricCached
                    ? {lyricCached: true, lyricCachedVersion: payload.lyricCachedVersion ?? null}
                    : {}),
            };
            updateCacheInfo(payload.id, merged);
            applyEvictedIds(result);
            if (payload.id === state.currentTrack?.id) {
                setState({downloadProgress: null});
            }
        }).catch(() => {}))
        .catch(() => {});
}

function closeStreamSession() {
    if (activeStreamToken) {
        const token = activeStreamToken;
        activeStreamToken = null;
        api.musicStreamClose(token).catch(() => {});
    }
}

function applySpeed() {
    if (mpvAvailable) {
        api.audioEngineSetSpeed(state.playbackSpeed).catch(() => {});
        return;
    }
    if (!audio) return;
    try {
        audio.defaultPlaybackRate = state.playbackSpeed;
        audio.playbackRate = state.playbackSpeed;
    } catch {
        /* ignore */
    }
}

function syncMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
        const track = state.currentTrack;
        if (!track) {
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.playbackState = 'none';
            return;
        }
        if (typeof MediaMetadata !== 'undefined') {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: track.title || '未命名音乐',
                artist: track.artist || '',
                album: track.album || '',
            });
        }
        navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
        navigator.mediaSession.setActionHandler('play', () => togglePlayPause());
        navigator.mediaSession.setActionHandler('pause', () => togglePlayPause());
        navigator.mediaSession.setActionHandler('previoustrack', () => playSibling(-1));
        navigator.mediaSession.setActionHandler('nexttrack', () => playSibling(1));
        navigator.mediaSession.setActionHandler('seekto', (details) => {
            if (details && details.seekTime != null) seekTo(details.seekTime * 1000);
        });
    } catch {
        /* 忽略浏览器不支持的部分 */
    }
}

function updateCacheInfo(id, info) {
    if (!id || !info) return;
    const clean = {
        cachedSize: Number(info.cachedSize) || 0,
        cachedVersion: info.cachedVersion ?? null,
        cachedAt: info.cachedAt ?? null,
        cacheStale: !!info.cacheStale,
        cachedFilename: info.cachedFilename ?? null,
        cachedFormat: info.cachedFormat ?? null,
        audioQuality: info.audioQuality ?? state.cacheInfo?.[id]?.audioQuality ?? null,
        lyricCached: !!info.lyricCached,
        lyricCachedVersion: info.lyricCachedVersion ?? null,
    };
    if (info.title != null) clean.title = info.title;
    if (info.artist != null) clean.artist = info.artist;
    if (info.album != null) clean.album = info.album;
    if (info.duration != null) clean.duration = info.duration;
    if (info.hasTags != null) clean.hasTags = !!info.hasTags;
    setState({cacheInfo: {...state.cacheInfo, [id]: clean}});
    if (mpvAvailable && state.currentTrack) queueMpvNext(state.currentTrack, state.queue);
}

function detectAudioEngine() {
    if (mpvDetectPromise) return mpvDetectPromise;
    mpvDetectPromise = api.audioEngineStatus()
        .then((status) => {
            mpvStatus = status || null;
            const backend = String(status?.backend || 'html');
            const nativeBackend = backend === 'libmpv' || backend === 'exoplayer';
            mpvAvailable = !!(status?.available && nativeBackend);
            const exclusiveSupported = !!status?.exclusiveSupported && mpvAvailable;
            setState({
                audioBackend: mpvAvailable ? backend : 'html',
                exclusiveSupported,
            });
            if (mpvAvailable) {
                applyOutputSettings();
                applyReplayGainSettings();
                api.audioEngineSetSpeed(state.playbackSpeed).catch(() => {});
                if (backend === 'libmpv') {
                    api.audioEngineSetFx(getAudioFxState()).catch(() => {});
                    if (!mpvFxSubscribed) {
                        mpvFxSubscribed = true;
                        subscribeAudioFx((fx) => {
                            if (mpvAvailable && mpvStatus?.backend === 'libmpv') {
                                api.audioEngineSetFx(fx).catch(() => {});
                            }
                        });
                    }
                }
            }
            return mpvAvailable;
        })
        .catch(() => {
            mpvAvailable = false;
            return false;
        });
    return mpvDetectPromise;
}

function applyOutputSettings() {
    if (!mpvAvailable) return;
    const exclusive = !!state.exclusiveMode && !!state.exclusiveSupported;
    api.audioEngineSetOutput(exclusive).catch(() => {});
}

function applyReplayGainSettings() {
    if (!mpvAvailable) return;
    api.audioEngineSetReplayGain(state.replayGain).catch(() => {});
}

export function setExclusiveMode(enabled) {
    const value = !!enabled && !!state.exclusiveSupported;
    setState({exclusiveMode: value});
    persistPrefs('exclusiveMode');
    applyOutputSettings();
}

export function setReplayGainMode(mode) {
    const value = mode === 'album' ? 'album' : (mode === 'track' ? 'track' : 'off');
    setState({replayGain: value});
    persistPrefs('replayGain');
    applyReplayGainSettings();
}

export function setAutoPlayBluetooth(enabled) {
    setState({autoPlayBluetooth: !!enabled});
    persistPrefs('autoPlayBluetooth');
}

export function setBluetoothAutoPlayDevices(devices) {
    setState({bluetoothAutoPlayDevices: normalizeBluetoothAutoPlayDevices(devices)});
    persistPrefs('bluetoothAutoPlayDevices');
}

function isAutoPlayBluetoothDevice(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const address = String(payload.address || '').trim().toUpperCase();
    if (address) {
        const configured = state.bluetoothAutoPlayDevices || [];
        if (configured.some((item) => String(item?.address || '').trim().toUpperCase() === address)) {
            return true;
        }
    }
    return payload.carAudio === true;
}

function rememberLastTrack(track) {
    if (!track?.id) return;
    api.cacheSet(MUSIC_LAST_TRACK_CACHE, track.id).catch(() => {});
}

async function handleBluetoothAutoPlay(payload) {
    if (state.autoPlayBluetooth === false) return;
    if (!isAutoPlayBluetoothDevice(payload)) return;
    if (state.isPlaying || state.isPreparing) return;
    if (state.currentTrack) {
        if (mpvEndedHandled) {
            await startTrack(state.currentTrack, {tracks: state.queue, restartShuffle: false});
            return;
        }
        togglePlayPause();
        return;
    }
    try {
        const lastId = String(await api.cacheGet(MUSIC_LAST_TRACK_CACHE).catch(() => '') || '').trim();
        let list = null;
        const cachedList = await api.cacheGet(MUSIC_LIST_CACHE).catch(() => null);
        if (cachedList) {
            try {
                const parsed = JSON.parse(cachedList);
                if (Array.isArray(parsed)) list = parsed;
            } catch {
                /* 忽略损坏的曲库缓存 */
            }
        }
        if (!list?.length) {
            const remote = await api.musicList().catch(() => null);
            if (Array.isArray(remote)) {
                list = remote;
                api.cacheSet(MUSIC_LIST_CACHE, JSON.stringify(remote)).catch(() => {});
            }
        }
        if (!Array.isArray(list) || !list.length) return;
        if (state.autoPlayBluetooth === false || state.isPlaying || state.isPreparing || state.currentTrack) {
            return;
        }
        const sorted = sortTracksByName(list);
        const chosen = (lastId && sorted.find((track) => track?.id === lastId)) || sorted[0];
        if (!chosen?.id) return;
        await startTrack(chosen, {tracks: sorted, restartShuffle: false});
    } catch {
        /* 自动播放失败不影响当前状态 */
    }
}

function pathMatchesFilename(path, filename) {
    const normalizedPath = String(path || '').replace(/\\/g, '/');
    const normalizedName = String(filename || '').trim();
    if (!normalizedPath || !normalizedName) return false;
    return normalizedPath === normalizedName
        || normalizedPath.endsWith(`/${normalizedName}`);
}

function playbackErrorReason(track) {
    try {
        const code = audio?.error?.code;
        if (code === 3 || code === 4) {
            return formatSupportInfo(track?.format || extensionOf(track?.filename)).hint
                || '音频格式不支持或文件损坏';
        }
    } catch {
        /* ignore */
    }
    return '';
}

function handleAudioError() {
    const track = state.currentTrack;
    if (!track) return;
    if (activeSourceKind === 'stream') {
        activeSourceKind = 'failed';
        closeStreamSession();
        const seq = playSeq;
        setState({
            isPlaying: false,
            isBuffering: false,
            isStreaming: false,
            notice: '在线播放失败，正在下载到本地后播放…',
        });
        void startDownloadAndPlay(track, seq).then(() => {
            if (seq === playSeq) syncSystemPlayback();
        });
        return;
    }
    if (activeSourceKind === 'failed') return;
    if (!fallbackTried) {
        fallbackTried = true;
        const seq = playSeq;
        const filename = activeFilename;
        if (filename && activeSourceKind === 'local') {
            void loadBlobFallback(track, filename, seq);
            return;
        }
    }
    const reason = playbackErrorReason(track);
    setState({
        isPlaying: false,
        isBuffering: false,
        isPreparing: false,
        isStreaming: false,
        playerError: reason ? `播放失败：${reason}` : '播放失败：音频格式不支持或文件损坏',
    });
}

function ensureAudio() {
    if (audio) return audio;
    audio = new Audio();
    audio.preload = 'auto';
    try {
        audio.crossOrigin = 'anonymous';
    } catch {
        /* ignore */
    }
    attachAudioFx(audio);
    audio.addEventListener('loadedmetadata', () => {
        if (!audio) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setState({durationMs: Math.round(audio.duration * 1000)});
        }
        if (pendingSeekMs != null) {
            try {
                audio.currentTime = pendingSeekMs / 1000;
            } catch {
                /* ignore */
            }
            pendingSeekMs = null;
        }
    });
    audio.addEventListener('durationchange', () => {
        if (!audio) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setState({durationMs: Math.round(audio.duration * 1000)});
        }
    });
    audio.addEventListener('play', () => {
        resumeAudioFx();
        setState({isPlaying: true, notice: null, playerError: null});
        syncMediaSession();
    });
    audio.addEventListener('playing', () => {
        resumeAudioFx();
        setState({isPlaying: true, isBuffering: false});
        syncMediaSession();
    });
    audio.addEventListener('pause', () => {
        if (state.isPlaying) setState({isPlaying: false});
        syncMediaSession();
    });
    audio.addEventListener('waiting', () => {
        if (state.currentTrack) setState({isBuffering: true});
    });
    audio.addEventListener('canplay', () => {
        if (state.isBuffering && !state.isPreparing) setState({isBuffering: false});
    });
    audio.addEventListener('seeked', () => {
        if (audio) setState({positionMs: Math.max(0, Math.round((audio.currentTime || 0) * 1000))});
    });
    audio.addEventListener('ended', handleEnded);
    return audio;
}

function trackGroupKey(track) {
    const artist = String(track?.artist || '').trim().toLowerCase();
    if (artist) return `artist:${artist}`;
    const folder = String(track?.folder || '').trim().toLowerCase();
    return folder ? `folder:${folder}` : '';
}

function trackGroupLookup(tracks) {
    const map = new Map();
    for (const track of tracks || []) {
        if (track?.id && !map.has(track.id)) map.set(track.id, trackGroupKey(track));
    }
    return map;
}

function shuffleIds(ids, tracks = state.queue, avoidFirstGroup = '') {
    const shuffled = [...ids];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    if (shuffled.length < 2) return shuffled;
    const lookup = trackGroupLookup(tracks);
    const groups = shuffled.map((id) => lookup.get(id) || '');
    if (avoidFirstGroup && groups[0] === avoidFirstGroup) {
        const swapIndex = groups.findIndex((group, index) => index > 0 && group !== avoidFirstGroup);
        if (swapIndex > 0) {
            [shuffled[0], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[0]];
            [groups[0], groups[swapIndex]] = [groups[swapIndex], groups[0]];
        }
    }
    // 尽量避免相邻两首来自同一歌手 / 文件夹，减少随机后仍像顺序播放的感觉。
    for (let i = 1; i < groups.length; i += 1) {
        const prevGroup = groups[i - 1];
        if (!prevGroup || groups[i] !== prevGroup) continue;
        const swapIndex = groups.findIndex((group, index) => index > i && group !== prevGroup);
        if (swapIndex > i) {
            [shuffled[i], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[i]];
            [groups[i], groups[swapIndex]] = [groups[swapIndex], groups[i]];
        } else {
            break;
        }
    }
    return shuffled;
}

function trackIds(tracks) {
    const seen = new Set();
    const ids = [];
    for (const track of tracks || []) {
        if (!track?.id || seen.has(track.id)) continue;
        seen.add(track.id);
        ids.push(track.id);
    }
    return ids;
}

function resetShuffleOrder(currentId, tracks) {
    const list = tracks || state.queue;
    const ids = trackIds(list);
    if (!ids.length) {
        shuffleOrder = [];
        return;
    }
    const currentGroup = currentId ? (trackGroupLookup(list).get(currentId) || '') : '';
    if (!ids.includes(currentId)) {
        shuffleOrder = shuffleIds(ids, list, currentGroup);
        return;
    }
    shuffleOrder = [
        currentId,
        ...shuffleIds(ids.filter((id) => id !== currentId), list, currentGroup),
    ];
}

function nextShuffleRound(currentId, tracks) {
    const list = tracks || state.queue;
    const ids = trackIds(list);
    if (!ids.length) {
        shuffleOrder = [];
        return [];
    }
    const currentGroup = currentId ? (trackGroupLookup(list).get(currentId) || '') : '';
    const next = shuffleIds(ids, list, currentGroup);
    if (next.length > 1 && next[0] === currentId) {
        const j = 1 + Math.floor(Math.random() * (next.length - 1));
        [next[0], next[j]] = [next[j], next[0]];
    }
    shuffleOrder = next;
    return next;
}

function syncShuffleOrder(tracks, currentId) {
    const list = tracks || state.queue;
    const ids = trackIds(list);
    if (!ids.length) {
        shuffleOrder = [];
        return;
    }
    const existing = [...new Set(shuffleOrder)].filter((id) => ids.includes(id));
    const missing = ids.filter((id) => !existing.includes(id));
    const current = currentId || state.currentTrack?.id;
    const currentGroup = current ? (trackGroupLookup(list).get(current) || '') : '';
    if (current && ids.includes(current) && !existing.includes(current)) {
        shuffleOrder = [current, ...existing, ...shuffleIds(missing, list, currentGroup)];
    } else {
        shuffleOrder = [...existing, ...shuffleIds(missing, list, currentGroup)];
    }
}

function nextTrackForGapless(current, tracks) {
    if (!current || !tracks?.length || state.repeatMode === 'one') return null;
    if (state.shuffleEnabled) {
        syncShuffleOrder(tracks, current.id);
        const ids = shuffleOrder;
        const index = ids.indexOf(current.id);
        if (index < 0 || index + 1 >= ids.length) return null;
        return tracks.find((track) => track.id === ids[index + 1]) || null;
    }
    const index = tracks.findIndex((track) => track.id === current.id);
    if (index < 0) return null;
    if (index + 1 < tracks.length) return tracks[index + 1] || null;
    if (state.repeatMode === 'all' && tracks.length > 1) return tracks[0] || null;
    return null;
}

function nativeQueueTrack(track) {
    if (!track?.id || !track.path || !track.version) return null;
    const duration = Number(track.duration);
    return {
        id: track.id,
        path: track.path,
        version: track.version,
        format: track.format || null,
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || '',
        durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null,
    };
}

function buildAndroidQueueSequence(current, tracks = state.queue) {
    const queue = (Array.isArray(tracks) ? tracks : []).filter((track) => track?.id);
    if (!current?.id || !queue.length || state.repeatMode === 'one') {
        return {loopAll: false, tracks: []};
    }
    const loopAll = state.repeatMode === 'all';
    let ordered = [];
    if (state.shuffleEnabled) {
        syncShuffleOrder(queue, current.id);
        const ids = shuffleOrder;
        const index = ids.indexOf(current.id);
        const after = index >= 0 ? ids.slice(index + 1) : [...ids];
        const orderedIds = loopAll
            ? [...after, ...(index >= 0 ? ids.slice(0, index) : []), current.id]
            : after;
        ordered = orderedIds
            .map((id) => queue.find((track) => track.id === id))
            .filter(Boolean);
    } else {
        const index = queue.findIndex((track) => track.id === current.id);
        if (index < 0) return {loopAll: false, tracks: []};
        const after = queue.slice(index + 1);
        ordered = loopAll
            ? [...after, ...queue.slice(0, index), queue[index] || current]
            : after;
    }
    return {
        loopAll,
        tracks: ordered.map(nativeQueueTrack).filter(Boolean),
    };
}

function syncAndroidQueue(current, tracks = state.queue) {
    if (mpvStatus?.backend !== 'exoplayer' || !current?.id) return;
    const sequence = buildAndroidQueueSequence(current, tracks);
    const signature = [
        current.id,
        state.repeatMode,
        sequence.loopAll ? '1' : '0',
        ...sequence.tracks.map((track) => `${track.id}|${track.version}|${track.path}`),
    ].join('>');
    if (signature === nativeQueueSignature) return;
    nativeQueueSignature = signature;
    api.audioEngineQueueSync({
        currentId: current.id,
        sequence: sequence.tracks,
        loopAll: sequence.loopAll,
    }).catch(() => {});
}

function queueMpvNext(current, tracks = state.queue) {
    if (!mpvAvailable || !current) return;
    const loopFile = state.repeatMode === 'one';
    if (loopFile !== mpvLoopApplied) {
        mpvLoopApplied = loopFile;
        api.audioEngineSetLoop(loopFile).catch(() => {});
    }
    if (mpvStatus?.backend === 'exoplayer') {
        syncAndroidQueue(current, tracks);
        return;
    }
    let nextInfo = null;
    if (state.repeatMode !== 'one') {
        const next = nextTrackForGapless(current, tracks);
        if (next) {
            const info = trackCacheInfo(next, state.cacheInfo);
            if (Number(info.cachedSize || 0) > 0) {
                const format = info.cachedFormat || next.format || extensionOf(next.filename) || 'mp3';
                const filename = info.cachedFilename || `${next.id}.${format}`;
                nextInfo = {id: next.id, filename, track: next};
            }
        }
    }
    const key = nextInfo ? `${nextInfo.id}|${nextInfo.filename}` : '';
    if (key === mpvNextApplied) {
        mpvQueuedNext = nextInfo;
        return;
    }
    mpvNextApplied = key;
    mpvQueuedNext = nextInfo;
    if (nextInfo) {
        api.audioEngineSetNext(nextInfo.id, nextInfo.filename).catch(() => {});
    } else {
        api.audioEngineSetNext(null, null).catch(() => {});
    }
}

function adoptMpvNext(track) {
    if (!track?.id) return;
    const seq = ++playSeq;
    mpvEndedHandled = false;
    mpvQueuedNext = null;
    mpvNextApplied = undefined;
    mpvLoopApplied = undefined;
    mpvPlaybackStarted = true;
    nativeQueueSignature = '';
    setState({
        currentTrack: track,
        isPlaying: true,
        isBuffering: false,
        isPreparing: false,
        isStreaming: false,
        downloadProgress: null,
        positionMs: 0,
        durationMs: Math.max(0, Math.round(Number(track.duration || 0) * 1000)),
        lyricLines: [],
        lyricLoading: !!track.hasLrc,
        playerError: null,
        notice: null,
    });
    syncMediaSession();
    void loadLyrics(track, seq);
    cacheCurrentTrack(track);
    rememberLastTrack(track);
    queueMpvNext(track, state.queue);
    syncSystemPlayback(true);
}

async function pollMpvState() {
    if (!mpvAvailable || mpvPolling || !state.currentTrack) return;
    mpvPolling = true;
    const seq = playSeq;
    try {
        const st = await api.audioEngineState();
        if (!st || seq !== playSeq || !mpvAvailable || !state.currentTrack) return;
        const engineId = String(st.id || '').trim();
        if (!st.eof && engineId && engineId !== state.currentTrack.id) {
            const playingTrack = (state.queue || []).find((track) => track.id === engineId);
            if (playingTrack) {
                adoptMpvNext(playingTrack);
                return;
            }
        }
        if (mpvQueuedNext && pathMatchesFilename(st.path, mpvQueuedNext.filename)) {
            const queued = mpvQueuedNext;
            if (queued.id !== state.currentTrack.id) {
                adoptMpvNext(queued.track);
                return;
            }
        }
        const pos = Math.max(0, Math.round(Number(st.positionMs) || 0));
        const dur = Math.max(0, Math.round(Number(st.durationMs) || 0));
        const patch = {};
        const engineError = String(st.error || '').trim();
        if (engineError) {
            const errorText = `播放失败：${engineError}`;
            if (state.isPlaying) patch.isPlaying = false;
            if (state.isBuffering) patch.isBuffering = false;
            if (state.isPreparing) patch.isPreparing = false;
            if (state.playerError !== errorText) patch.playerError = errorText;
        } else if (state.playerError && state.playerError.startsWith('播放失败：')) {
            patch.playerError = null;
        }
        if (Math.abs(pos - state.positionMs) > 40) patch.positionMs = pos;
        if (dur > 0 && Math.abs(dur - state.durationMs) > 50) patch.durationMs = dur;
        const buffering = !engineError && (!!st.buffering || !!st.seeking);
        if (buffering !== state.isBuffering) patch.isBuffering = buffering;
        const hasMedia = !!st.path && !st.idle;
        if (hasMedia) mpvPlaybackStarted = true;
        if (!state.isPreparing && hasMedia && !engineError) {
            const playing = !st.paused && !st.eof;
            if (playing !== state.isPlaying) patch.isPlaying = playing;
        }
        if (Object.keys(patch).length) setState(patch);
        if (engineError) return;
        const ended = st.eof || (!hasMedia && mpvPlaybackStarted);
        if (ended && !mpvEndedHandled && !state.isPreparing) {
            mpvEndedHandled = true;
            mpvPlaybackStarted = false;
            handleEnded();
        }
    } catch {
        /* 忽略瞬时状态读取失败 */
    } finally {
        mpvPolling = false;
    }
}

function navigate(direction, auto = false) {
    const tracks = state.queue || [];
    const current = state.currentTrack;
    if (!current || !tracks.length) return false;
    let candidate = null;
    if (state.shuffleEnabled) {
        syncShuffleOrder(tracks, current.id);
        const ids = shuffleOrder;
        const total = ids.length;
        if (!total) return false;
        const index = ids.indexOf(current.id);
        if (index < 0) {
            candidate = tracks.find((track) => track.id === ids[0]) || null;
        } else if (direction > 0) {
            if (index < total - 1) {
                for (let cursor = index + 1; cursor < total; cursor += 1) {
                    const found = tracks.find((track) => track.id === ids[cursor]);
                    if (found) {
                        candidate = found;
                        break;
                    }
                }
            }
            if (!candidate) {
                if (auto && state.repeatMode !== 'all') return false;
                const nextIds = nextShuffleRound(current.id, tracks);
                if (nextIds.length) {
                    candidate = tracks.find((track) => track.id === nextIds[0]) || null;
                }
            }
        } else {
            for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
                const found = tracks.find((track) => track.id === ids[cursor]);
                if (found) {
                    candidate = found;
                    break;
                }
            }
            if (!candidate) {
                for (let cursor = total - 1; cursor >= 0; cursor -= 1) {
                    const found = tracks.find((track) => track.id === ids[cursor]);
                    if (found) {
                        candidate = found;
                        break;
                    }
                }
            }
        }
    } else {
        const index = tracks.findIndex((track) => track.id === current.id);
        if (index < 0) return false;
        const total = tracks.length;
        let cursor = index;
        for (let step = 0; step < total; step += 1) {
            if (direction > 0) {
                cursor += 1;
                if (cursor >= total) {
                    if (auto && state.repeatMode !== 'all') return false;
                    cursor = 0;
                }
            } else {
                cursor = (cursor - 1 + total) % total;
            }
            if (tracks[cursor]) {
                candidate = tracks[cursor];
                break;
            }
        }
    }
    if (!candidate) return false;
    void startTrack(candidate, {tracks, restartShuffle: false});
    return true;
}

function handleEnded() {
    if (!state.currentTrack) return;
    if (state.sleepTimerAfterCurrent) {
        clearSleepTimerInternal();
        setState({
            isPlaying: false,
            isBuffering: false,
            positionMs: state.durationMs,
            sleepTimerAfterCurrent: false,
            sleepTimerRemainingMs: null,
            notice: '本曲播放结束，睡眠定时已停止',
        });
        syncMediaSession();
        return;
    }
    if (state.repeatMode === 'one') {
        if (mpvAvailable) {
            void startTrack(state.currentTrack, {tracks: state.queue, restartShuffle: false});
            return;
        }
        if (audio) {
            try {
                audio.currentTime = 0;
            } catch {
                /* ignore */
            }
            const promise = audio.play();
            if (promise && promise.catch) promise.catch(() => {});
        }
        return;
    }
    const advanced = navigate(1, true);
    if (!advanced) {
        setState({isPlaying: false, isBuffering: false, positionMs: state.durationMs});
        syncMediaSession();
    }
}

function startAudioWithBlob(track, filename, seq, bytes) {
    if (seq !== playSeq || state.currentTrack?.id !== track.id) return;
    const array = bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes);
    const blob = new Blob([array], {type: mimeForTrack(track, filename)});
    revokeBlobUrl();
    blobUrl = URL.createObjectURL(blob);
    activeSourceKind = 'blob';
    activeFilename = filename;
    const player = ensureAudio();
    const mySeq = ++sourceSeq;
    player.onerror = () => {
        if (mySeq !== sourceSeq) return;
        handleAudioError();
    };
    player.src = blobUrl;
    applySpeed();
    try {
        player.load();
    } catch {
        /* ignore */
    }
    const promise = player.play();
    if (promise && promise.catch) {
        promise.catch((err) => {
            if (seq !== playSeq || mySeq !== sourceSeq) return;
            if (err?.name === 'AbortError') return;
            if (err?.name === 'NotAllowedError') {
                setState({
                    isBuffering: false,
                    isPreparing: false,
                    isPlaying: false,
                    notice: '点击播放按钮开始播放',
                });
                return;
            }
            setState({
                isBuffering: false,
                isPreparing: false,
                isPlaying: false,
                playerError: `播放失败：${err?.message || '未知错误'}`,
            });
        });
    }
}

async function loadBlobFallback(track, filename, seq) {
    try {
        const bytes = await api.musicCachedBytes(track.id, filename);
        if (seq !== playSeq || state.currentTrack?.id !== track.id) return;
        startAudioWithBlob(track, filename, seq, bytes);
        setState({isPreparing: false, isBuffering: false});
    } catch (err) {
        if (seq !== playSeq) return;
        setState({
            isPlaying: false,
            isPreparing: false,
            isBuffering: false,
            playerError: `播放失败：${errorText(err)}`,
        });
    }
}

async function playMpvSource(track, info, seq) {
    if (!mpvAvailable || seq !== playSeq || state.currentTrack?.id !== track.id) return;
    const format = info?.cachedFormat || track.format || extensionOf(track.filename) || 'mp3';
    const filename = info?.cachedFilename || `${track.id}.${format}`;
    mpvEndedHandled = false;
    mpvQueuedNext = null;
    mpvNextApplied = undefined;
    mpvPlaybackStarted = false;
    nativeQueueSignature = '';
    const duration = Number(track.duration);
    setState({isPreparing: true, isBuffering: true, playerError: null, notice: null});
    try {
        await api.audioEnginePlayCached({
            id: track.id,
            filename,
            speed: state.playbackSpeed,
            volume: 100,
            title: track.title || '',
            artist: track.artist || '',
            album: track.album || '',
            durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null,
        });
        if (seq !== playSeq || state.currentTrack?.id !== track.id) return;
        setState({
            isPreparing: false,
            isBuffering: false,
            isPlaying: true,
            isStreaming: false,
        });
        queueMpvNext(track, state.queue);
    } catch (err) {
        if (seq !== playSeq) return;
        setState({
            isPreparing: false,
            isBuffering: false,
            isPlaying: false,
            playerError: `播放失败：${errorText(err)}`,
        });
    }
}

function playAudioSource(track, info, seq) {
    if (mpvAvailable) {
        void playMpvSource(track, info, seq);
        return;
    }
    const player = ensureAudio();
    const format = info?.cachedFormat || track.format || extensionOf(track.filename) || 'mp3';
    const filename = info?.cachedFilename || `${track.id}.${format}`;
    activeFilename = filename;
    activeSourceKind = 'local';
    fallbackTried = false;
    try {
        player.pause();
    } catch {
        /* ignore */
    }
    try {
        player.currentTime = 0;
    } catch {
        /* ignore */
    }
    const protocolUrl = buildProtocolUrl(filename);
    if (!protocolUrl) {
        void loadBlobFallback(track, filename, seq);
        return;
    }
    const mySeq = ++sourceSeq;
    player.onerror = () => {
        if (mySeq !== sourceSeq) return;
        handleAudioError();
    };
    player.src = protocolUrl;
    applySpeed();
    try {
        player.load();
    } catch {
        /* ignore */
    }
    const promise = player.play();
    if (promise && promise.catch) {
        promise.catch((err) => {
            if (seq !== playSeq || mySeq !== sourceSeq) return;
            if (err?.name === 'AbortError') return;
            if (err?.name === 'NotAllowedError') {
                setState({
                    isBuffering: false,
                    isPreparing: false,
                    isPlaying: false,
                    notice: '点击播放按钮开始播放',
                });
                return;
            }
            if (err?.name === 'NotSupportedError') {
                handleAudioError();
                return;
            }
            setState({
                isBuffering: false,
                isPreparing: false,
                isPlaying: false,
                playerError: `播放失败：${err?.message || '未知错误'}`,
            });
        });
    }
}

function playStreamSource(track, url, seq) {
    const player = ensureAudio();
    activeSourceKind = 'stream';
    activeFilename = null;
    fallbackTried = true;
    try {
        player.pause();
    } catch {
        /* ignore */
    }
    try {
        player.currentTime = 0;
    } catch {
        /* ignore */
    }
    const mySeq = ++sourceSeq;
    player.onerror = () => {
        if (mySeq !== sourceSeq) return;
        handleAudioError();
    };
    player.src = url;
    applySpeed();
    try {
        player.load();
    } catch {
        /* ignore */
    }
    const promise = player.play();
    if (promise && promise.catch) {
        promise.catch((err) => {
            if (seq !== playSeq || mySeq !== sourceSeq) return;
            if (err?.name === 'AbortError') return;
            if (err?.name === 'NotAllowedError') {
                setState({
                    isBuffering: false,
                    isPreparing: false,
                    isPlaying: false,
                    notice: '点击播放按钮开始播放',
                });
                return;
            }
            handleAudioError();
        });
    }
}

async function startDownloadAndPlay(track, seq) {
    if (seq !== playSeq || state.currentTrack?.id !== track.id) return;
    const expectedSize = Number(track.size) || 0;
    setState({
        isPreparing: true,
        isStreaming: false,
        isBuffering: false,
        downloadProgress: {received: 0, total: expectedSize, percent: expectedSize > 0 ? 0 : null},
    });
    try {
        const keepIds = state.currentTrack?.id ? [state.currentTrack.id] : [];
        const result = await api.musicCacheFile(
            track.id,
            track.path,
            track.version,
            track.format,
            keepIds,
        );
        if (seq !== playSeq) return;
        if (!result || Number(result.cachedSize || 0) <= 0) {
            throw new Error(result?.error || '无法读取音乐文件');
        }
        updateCacheInfo(track.id, result);
        applyEvictedIds(result);
        if (result.offline) {
            setState({
                notice: `无法从百度网盘更新，正在播放本地同步文件${result.error ? `（${result.error}）` : ''}`,
            });
        }
        setState({isPreparing: false, isStreaming: false, downloadProgress: null});
        playAudioSource(track, result, seq);
        cacheCurrentTrack(track);
    } catch (err) {
        if (seq !== playSeq) return;
        setState({
            isPreparing: false,
            isStreaming: false,
            isBuffering: false,
            isPlaying: false,
            downloadProgress: null,
            playerError: `无法播放：${errorText(err)}`,
        });
    }
}

async function startStreamAndPlay(track, seq) {
    const support = formatSupportInfo(track.format || extensionOf(track.filename));
    if (support.supported === false) {
        setState({
            isPlaying: false,
            isBuffering: false,
            isPreparing: false,
            isStreaming: false,
            playerError: `无法播放：${support.hint}`,
        });
        return;
    }
    try {
        const stream = await api.musicStreamOpen(track.id, track.path, track.version, track.format);
        if (seq !== playSeq || state.currentTrack?.id !== track.id) {
            if (stream?.token) api.musicStreamClose(stream.token).catch(() => {});
            return;
        }
        const url = stream?.filename ? buildProtocolUrl(stream.filename) : null;
        if (!url) {
            // 非 Tauri 自定义协议环境：回退整文件保存后播放
            void startDownloadAndPlay(track, seq);
            return;
        }
        activeStreamToken = stream.token;
        setState({isPreparing: false, isStreaming: true, isBuffering: true});
        playStreamSource(track, url, seq);
        cacheCurrentTrack(track);
    } catch (err) {
        if (seq !== playSeq) return;
        setState({notice: `在线播放不可用，正在下载到本地后播放：${errorText(err)}`});
        await startDownloadAndPlay(track, seq);
    }
}

async function loadLyrics(track, seq) {
    if (!track?.hasLrc) return;
    const path = track.lrcPath || sidecarPath(track.filename, '.lrc');
    if (!path) {
        if (seq === playSeq) setState({lyricLines: [], lyricLoading: false});
        return;
    }
    try {
        const text = await api.musicGetLrc(track.id, path, track.lrcVersion || '');
        if (seq !== playSeq) return;
        const current = trackCacheInfo(track, state.cacheInfo);
        updateCacheInfo(track.id, {
            ...current,
            lyricCached: true,
            lyricCachedVersion: track.lrcVersion || null,
        });
        setState({lyricLines: parseLrc(text || ''), lyricLoading: false});
    } catch {
        if (seq !== playSeq) return;
        setState({lyricLines: [], lyricLoading: false});
    }
}

async function startTrack(track, {tracks: nextTracks, restartShuffle = false} = {}) {
    if (!track?.id) return;
    stopSpeechForMusic();
    initMusicPlayer();
    const seq = ++playSeq;
    cancelAutoCache();
    await detectAudioEngine();
    if (seq !== playSeq) return;
    const queue = Array.isArray(nextTracks) ? nextTracks : state.queue;
    if (Array.isArray(nextTracks)) {
        setState({queue: nextTracks});
    }
    if (state.shuffleEnabled) {
        if (restartShuffle) resetShuffleOrder(track.id, queue);
        else syncShuffleOrder(queue, track.id);
    }
    revokeBlobUrl();
    closeStreamSession();
    activeSourceKind = null;
    if (mpvAvailable) {
        mpvEndedHandled = false;
        mpvQueuedNext = null;
        mpvNextApplied = undefined;
        mpvLoopApplied = undefined;
        mpvPlaybackStarted = false;
        nativeQueueSignature = '';
        await api.audioEngineStop().catch(() => {});
        if (seq !== playSeq) return;
    }
    if (audio) {
        try {
            audio.pause();
        } catch {
            /* ignore */
        }
    }
    const initialDuration = Math.round(Number(track.duration || 0) * 1000);
    setState({
        currentTrack: track,
        isPlaying: false,
        isBuffering: true,
        isPreparing: false,
        isStreaming: false,
        downloadProgress: null,
        positionMs: 0,
        durationMs: initialDuration > 0 ? initialDuration : 0,
        lyricLines: [],
        lyricLoading: !!track.hasLrc,
        playerError: null,
        notice: null,
    });
    syncMediaSession();
    void loadLyrics(track, seq);
    rememberLastTrack(track);
    const info = trackCacheInfo(track, state.cacheInfo);
    if (Number(info.cachedSize || 0) > 0) {
        playAudioSource(track, info, seq);
        cacheCurrentTrack(track);
        return;
    }
    if (mpvAvailable) {
        await startDownloadAndPlay(track, seq);
        return;
    }
    await startStreamAndPlay(track, seq);
}

export function playTrack(track, tracks) {
    const queue = Array.isArray(tracks) ? tracks : state.queue;
    return startTrack(track, {tracks: queue, restartShuffle: true});
}

export function playShuffled(tracks) {
    const queue = (Array.isArray(tracks) ? tracks : state.queue).filter((track) => track?.id);
    if (!queue.length) return false;
    const startTrackItem = queue[Math.floor(Math.random() * queue.length)];
    setState({shuffleEnabled: true, repeatMode: 'all'});
    persistPrefs('shuffle');
    persistPrefs('repeatMode');
    playTrack(startTrackItem, queue);
    return true;
}

export function playQueueTrack(track, tracks) {
    const queue = Array.isArray(tracks) ? tracks : state.queue;
    return startTrack(track, {tracks: queue, restartShuffle: false});
}

export function getPlaybackQueue() {
    const tracks = (state.queue || []).filter((track) => track?.id);
    const current = state.currentTrack;
    if (!state.shuffleEnabled || !current?.id || !tracks.length) return tracks;
    syncShuffleOrder(tracks, current.id);
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const ids = shuffleOrder.filter((id) => byId.has(id));
    const index = ids.indexOf(current.id);
    if (index < 0) {
        return [current, ...ids.map((id) => byId.get(id))];
    }
    return [...ids.slice(index), ...ids.slice(0, index)].map((id) => byId.get(id));
}

export function togglePlayPause() {
    if (!state.currentTrack || state.isPreparing) return;
    if (mpvAvailable) {
        clearNotice();
        const track = state.currentTrack;
        if (state.isPlaying) {
            api.audioEnginePause().catch((err) => {
                setState({notice: `暂停失败：${errorText(err)}`});
            });
            setState({isPlaying: false});
            return;
        }
        if (mpvEndedHandled) {
            void startTrack(track, {tracks: state.queue, restartShuffle: false});
            return;
        }
        const info = trackCacheInfo(track, state.cacheInfo);
        if (Number(info.cachedSize || 0) <= 0) {
            void startTrack(track, {tracks: state.queue, restartShuffle: false});
            return;
        }
        stopSpeechForMusic();
        api.audioEngineResume().catch((err) => {
            setState({isPlaying: false, notice: `播放失败：${errorText(err)}`});
        });
        setState({isPlaying: true});
        return;
    }
    ensureAudio();
    if (!audio) return;
    clearNotice();
    if (!audio.src) {
        const track = state.currentTrack;
        const info = trackCacheInfo(track, state.cacheInfo);
        if (Number(info.cachedSize || 0) > 0) {
            playAudioSource(track, info, ++playSeq);
        } else {
            void startTrack(track, {tracks: state.queue, restartShuffle: false});
        }
        return;
    }
    if (audio.paused || audio.ended) {
        stopSpeechForMusic();
        if (audio.ended || (state.durationMs > 0 && state.positionMs >= state.durationMs - 80)) {
            try {
                audio.currentTime = 0;
            } catch {
                /* ignore */
            }
        }
        const promise = audio.play();
        if (promise && promise.catch) {
            promise.catch((err) => {
                if (err?.name === 'AbortError') return;
                if (err?.name === 'NotAllowedError') {
                    setState({notice: '点击播放按钮开始播放'});
                } else {
                    setState({notice: `播放失败：${err?.message || '未知错误'}`});
                }
            });
        }
    } else {
        audio.pause();
        setState({isPlaying: false});
    }
}

export function playSibling(offset) {
    const direction = offset > 0 ? 1 : -1;
    const played = navigate(direction, false);
    if (!played) setState({notice: '没有其他可播放的歌曲'});
    return played;
}

export function seekTo(ms) {
    const value = Math.max(0, Number(ms) || 0);
    if (mpvAvailable) {
        if (!state.currentTrack) return;
        const upper = state.durationMs > 0 ? state.durationMs : value;
        const target = Math.min(value, Math.max(0, upper));
        api.audioEngineSeek(target).catch(() => {});
        if (mpvEndedHandled) mpvEndedHandled = false;
        setState({positionMs: target});
        syncSystemPlayback(true);
        return;
    }
    if (!audio || !state.currentTrack || !audio.src) {
        pendingSeekMs = value;
        setState({positionMs: value});
        return;
    }
    const upper = state.durationMs > 0
        ? state.durationMs
        : (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : value);
    const target = Math.min(value, Math.max(0, upper));
    try {
        audio.currentTime = target / 1000;
    } catch {
        pendingSeekMs = target;
    }
    setState({positionMs: target});
    syncSystemPlayback(true);
}

export function setPlayMode(mode) {
    const next = PLAY_MODES.includes(mode) ? mode : 'order';
    const shuffleEnabled = next === 'shuffle';
    const repeatMode = next === 'one' ? 'one' : (next === 'order' ? 'off' : 'all');
    setState({shuffleEnabled, repeatMode});
    if (shuffleEnabled) {
        const currentId = state.currentTrack?.id;
        if (currentId) resetShuffleOrder(currentId, state.queue);
    } else {
        shuffleOrder = [];
    }
    persistPrefs('shuffle');
    persistPrefs('repeatMode');
    if (mpvAvailable && state.currentTrack) queueMpvNext(state.currentTrack, state.queue);
}

export function cyclePlayMode() {
    const current = resolvePlayMode(state);
    const index = PLAY_MODES.indexOf(current);
    setPlayMode(PLAY_MODES[(index + 1) % PLAY_MODES.length]);
}

export function toggleShuffle() {
    setPlayMode(resolvePlayMode(state) === 'shuffle' ? 'order' : 'shuffle');
}

export function cycleRepeatMode() {
    const current = resolvePlayMode(state);
    const order = ['order', 'all', 'one', 'order'];
    const index = order.indexOf(current === 'shuffle' ? 'order' : current);
    setPlayMode(order[(index + 1) % order.length]);
}

export function updatePlaybackSpeed(speed) {
    const value = Math.min(2.5, Math.max(0.5, Number(speed) || 1));
    setState({playbackSpeed: value});
    applySpeed();
    syncSystemPlayback(true);
    persistPrefs('playbackSpeed');
}

function clearSleepTimerInternal() {
    if (sleepInterval) {
        clearInterval(sleepInterval);
        sleepInterval = null;
    }
    sleepDeadline = null;
}

export function setSleepTimer(minutes) {
    clearSleepTimerInternal();
    const total = Math.max(1, Math.round(Number(minutes) || 0)) * 60000;
    sleepDeadline = Date.now() + total;
    setState({sleepTimerRemainingMs: total, sleepTimerAfterCurrent: false});
    sleepInterval = setInterval(() => {
        if (!sleepDeadline) return;
        const left = sleepDeadline - Date.now();
        if (left <= 0) {
            clearSleepTimerInternal();
            if (mpvAvailable) {
                api.audioEnginePause().catch(() => {});
            } else if (audio) {
                try {
                    audio.pause();
                } catch {
                    /* ignore */
                }
            }
            setState({
                sleepTimerRemainingMs: null,
                sleepTimerAfterCurrent: false,
                isPlaying: false,
                notice: '睡眠定时结束，已暂停播放',
            });
            syncMediaSession();
            return;
        }
        setState({sleepTimerRemainingMs: left});
    }, 500);
}

export function stopAfterCurrentTrack() {
    clearSleepTimerInternal();
    setState({sleepTimerRemainingMs: null, sleepTimerAfterCurrent: true});
}

export function clearSleepTimer() {
    clearSleepTimerInternal();
    setState({sleepTimerRemainingMs: null, sleepTimerAfterCurrent: false});
}

function stopInternal(clearQueue) {
    playSeq += 1;
    sourceSeq += 1;
    clearSleepTimerInternal();
    closeStreamSession();
    activeSourceKind = null;
    activeFilename = null;
    if (mpvAvailable) {
        mpvEndedHandled = false;
        mpvQueuedNext = null;
        mpvNextApplied = undefined;
        mpvLoopApplied = undefined;
        mpvPlaybackStarted = false;
        nativeQueueSignature = '';
        api.audioEngineStop().catch(() => {});
    }
    if (audio) {
        try {
            audio.pause();
        } catch {
            /* ignore */
        }
        try {
            audio.removeAttribute('src');
            audio.load();
        } catch {
            /* ignore */
        }
    }
    revokeBlobUrl();
    shuffleOrder = [];
    cancelAutoCache();
    setState({
        currentTrack: null,
        queue: clearQueue ? [] : state.queue,
        isPlaying: false,
        isBuffering: false,
        isPreparing: false,
        isStreaming: false,
        downloadProgress: null,
        positionMs: 0,
        durationMs: 0,
        lyricLines: [],
        lyricLoading: false,
        playerError: null,
        notice: null,
        sleepTimerRemainingMs: null,
        sleepTimerAfterCurrent: false,
        ...(clearQueue ? {cacheInfo: {}} : {}),
    });
    syncMediaSession();
}

export function stopAndClear() {
    stopInternal(false);
}

registerMusicStopper(() => stopAndClear());

export function releaseMusicPlayer() {
    stopInternal(true);
    if (mpvAvailable) api.audioEngineShutdown().catch(() => {});
}

export function clearAutoCacheQueue() {
    cancelAutoCache();
}

function applyEvictedIds(result) {
    const evicted = Array.isArray(result?.evictedIds) ? result.evictedIds : [];
    if (evicted.length) markCachesRemoved(evicted);
}

export function markCachesRemoved(ids) {
    const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!list.length) return;
    const next = {...state.cacheInfo};
    for (const id of list) {
        next[id] = {
            cachedSize: 0,
            cachedVersion: null,
            cachedAt: null,
            cacheStale: false,
            cachedFilename: null,
            cachedFormat: null,
            audioQuality: null,
            lyricCached: false,
            lyricCachedVersion: null,
        };
    }
    setState({cacheInfo: next});
}

export function updateTrackInfo(track) {
    if (!track?.id) return;
    const metaKeys = [
        'title', 'artist', 'album', 'duration', 'version', 'hasTags',
        'cachedSize', 'cachedVersion', 'cachedAt', 'cacheStale',
        'cachedFilename', 'cachedFormat', 'audioQuality', 'lyricCached', 'lyricCachedVersion',
    ];
    const patch = {};
    for (const key of metaKeys) {
        if (track[key] !== undefined) patch[key] = track[key];
    }
    const cacheKeys = ['cachedSize', 'cachedVersion', 'cachedAt', 'cacheStale', 'cachedFilename', 'cachedFormat', 'audioQuality'];
    let nextCacheInfo = state.cacheInfo;
    const cachePatch = {};
    for (const key of cacheKeys) {
        if (patch[key] !== undefined) cachePatch[key] = patch[key];
    }
    if (Object.keys(cachePatch).length) {
        nextCacheInfo = {
            ...state.cacheInfo,
            [track.id]: {...(state.cacheInfo?.[track.id] || {}), ...cachePatch},
        };
    }
    setState({
        queue: (state.queue || []).map((item) => (
            item.id === track.id ? {...item, ...patch} : item
        )),
        currentTrack: state.currentTrack?.id === track.id
            ? {...state.currentTrack, ...patch}
            : state.currentTrack,
        cacheInfo: nextCacheInfo,
    });
}

export async function removeTrackCache(track) {
    if (!track?.id) return null;
    await api.musicRemoveCache(track.id);
    const nextInfo = {
        cachedSize: 0,
        cachedVersion: null,
        cachedAt: null,
        cacheStale: false,
        cachedFilename: null,
        cachedFormat: track.format || null,
        audioQuality: track.audioQuality || null,
        lyricCached: false,
        lyricCachedVersion: null,
    };
    setState({cacheInfo: {...state.cacheInfo, [track.id]: nextInfo}});
    if (state.currentTrack?.id === track.id) stopInternal(false);
    return nextInfo;
}

function cancelAutoCache() {
    api.musicAutoCacheCancel().catch(() => {});
}

function cacheCurrentTrack(track) {
    if (!track?.id || !track.path || !track.version) {
        cancelAutoCache();
        return;
    }
    const info = trackCacheInfo(track, state.cacheInfo);
    if (Number(info.cachedSize || 0) > 0) {
        cancelAutoCache();
        return;
    }
    api.musicAutoCacheStart({
        id: track.id,
        path: track.path,
        version: track.version,
        format: track.format || null,
        title: track.title || '',
        filename: track.filename || '',
        hasLrc: !!track.hasLrc,
        lrcPath: track.lrcPath || null,
        lrcVersion: track.lrcVersion || null,
    }).catch(() => {});
}

