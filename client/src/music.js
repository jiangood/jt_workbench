export const MUSIC_DIR = '音乐';
export const MUSIC_LIST_CACHE = 'music_list';
export const MUSIC_PREFS_CACHE = 'music_player_prefs';
export const MUSIC_LAST_TRACK_CACHE = 'music_last_track';
export const MUSIC_ONLINE_QUALITY_CACHE = 'music_online_quality';
export const MUSIC_FX_CACHE = 'music_audio_fx';

export const AUDIO_EXTS = [
    'mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'ape', 'aif', 'aiff',
];

export const MIME_TYPES = {
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    wma: 'audio/x-ms-wma',
    ape: 'audio/x-ape',
    aif: 'audio/aiff',
    aiff: 'audio/aiff',
};

export const PLAYBACK_SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0];
export const REPEAT_MODES = ['off', 'all', 'one'];
export const REPEAT_LABELS = {
    off: '顺序播放',
    all: '列表循环',
    one: '单曲循环',
};


const LOSSLESS_FORMATS = new Set(['flac', 'wav', 'aiff', 'aif', 'ape', 'wv', 'dsf', 'dff']);

export function formatSampleRate(value) {
    const hz = Number(value) || 0;
    if (hz <= 0) return '';
    const khz = hz / 1000;
    const text = Number.isInteger(khz) ? String(khz) : khz.toFixed(1).replace(/\.0$/, '');
    return `${text}kHz`;
}

export function qualityTierLabel(tier) {
    switch (String(tier || '').toLowerCase()) {
        case 'hires': return 'Hi-Res';
        case 'lossless': return '无损';
        case 'high': return '高品质';
        case 'standard': return '标准';
        case 'low': return '低码率';
        default: return '音质未知';
    }
}

export function qualityTierClass(tier) {
    const value = String(tier || '').toLowerCase();
    if (value === 'hires') return 'is-hires';
    if (value === 'lossless') return 'is-lossless';
    if (value === 'high') return 'is-high';
    if (value === 'low') return 'is-low';
    return '';
}

function normalizeAudioQuality(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const codec = String(raw.codec || '').trim().toUpperCase();
    const bitrate = Number(raw.bitrate) > 0 ? Math.round(Number(raw.bitrate)) : null;
    const sampleRate = Number(raw.sampleRate) > 0 ? Math.round(Number(raw.sampleRate)) : null;
    const bitDepth = Number(raw.bitDepth) > 0 ? Math.round(Number(raw.bitDepth)) : null;
    const channels = Number(raw.channels) > 0 ? Math.round(Number(raw.channels)) : null;
    const lossless = raw.lossless === true || (!!raw.lossless && raw.lossless !== 'false');
    const tier = String(raw.tier || '').trim().toLowerCase()
        || qualityTierFrom({lossless, bitrate, sampleRate, bitDepth});
    return {codec, bitrate, sampleRate, bitDepth, channels, lossless, tier, estimated: false};
}

function qualityTierFrom({lossless, bitrate, sampleRate, bitDepth}) {
    if (lossless) {
        return (sampleRate && sampleRate > 48000) || (bitDepth && bitDepth > 16) ? 'hires' : 'lossless';
    }
    if (!bitrate) return 'unknown';
    if (bitrate >= 192) return 'high';
    if (bitrate >= 96) return 'standard';
    return 'low';
}

export function trackAudioQuality(track, info = null) {
    const format = extensionOf(info?.cachedFormat || track?.format || track?.filename || '');
    const raw = info?.audioQuality || track?.audioQuality || null;
    const known = normalizeAudioQuality(raw);
    if (known) {
        if (!known.codec) known.codec = format ? format.toUpperCase() : '';
        return known;
    }
    const lossless = LOSSLESS_FORMATS.has(format);
    const size = Number(info?.cachedSize || track?.size || 0);
    const duration = Number(track?.duration || 0);
    const bitrate = !lossless && size > 0 && duration > 0
        ? Math.round((size * 8) / (duration * 1000))
        : null;
    const tier = qualityTierFrom({lossless, bitrate, sampleRate: null, bitDepth: null});
    return {
        codec: format ? format.toUpperCase() : '',
        bitrate,
        sampleRate: null,
        bitDepth: null,
        channels: null,
        lossless,
        tier,
        estimated: bitrate != null,
    };
}

export function qualitySummary(track, info = null) {
    const quality = trackAudioQuality(track, info);
    const parts = [];
    if (quality.codec) parts.push(quality.codec);
    if (quality.tier && quality.tier !== 'unknown') parts.push(qualityTierLabel(quality.tier));
    if (quality.sampleRate) {
        const bits = quality.bitDepth ? `/${quality.bitDepth}bit` : '';
        parts.push(`${formatSampleRate(quality.sampleRate)}${bits}`);
    } else if (quality.bitDepth) {
        parts.push(`${quality.bitDepth}bit`);
    }
    if (quality.bitrate) {
        parts.push(`${quality.estimated ? '≈' : ''}${quality.bitrate}kbps`);
    }
    return parts.join(' · ');
}

export function clampNumber(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
}

export function formatClock(ms) {
    const total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

export function formatDurationSeconds(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return '--:--';
    return formatClock(value * 1000);
}

export function formatSpeed(speed) {
    const value = Number(speed) || 1;
    if (Math.abs(value - 1) < 0.001) return '1.0';
    return String(Number(value.toFixed(2))).replace(/^0\./, '.');
}

const NAME_COLLATOR = (() => {
    try {
        return new Intl.Collator('zh-CN', {numeric: true, sensitivity: 'base'});
    } catch {
        return null;
    }
})();

export function compareNames(a, b) {
    const left = String(a || '');
    const right = String(b || '');
    if (NAME_COLLATOR) return NAME_COLLATOR.compare(left, right);
    return left.localeCompare(right, 'zh-CN', {numeric: true, sensitivity: 'base'});
}

export function trackSortName(track) {
    return String(track?.title || track?.filename || '').trim();
}

export function compareTracksByName(a, b) {
    return compareNames(trackSortName(a), trackSortName(b))
        || compareNames(a?.filename || '', b?.filename || '')
        || compareNames(a?.id || '', b?.id || '');
}

export function sortTracksByName(tracks) {
    return [...(tracks || [])].sort(compareTracksByName);
}

export function normalizeFolderPath(value) {
    return String(value || '')
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean)
        .join('/');
}

export function folderViewData(tracks, folderPath = '') {
    const current = normalizeFolderPath(folderPath);
    const prefix = current ? `${current}/` : '';
    const folders = new Map();
    const songs = [];
    for (const track of tracks || []) {
        const folder = normalizeFolderPath(track?.folder);
        if (!folder) {
            if (!current) songs.push(track);
            continue;
        }
        if (folder === current) {
            songs.push(track);
            continue;
        }
        if (!folder.startsWith(prefix)) continue;
        const rest = folder.slice(prefix.length);
        const name = rest.split('/')[0];
        const path = current ? `${current}/${name}` : name;
        const entry = folders.get(path);
        if (entry) {
            entry.count += 1;
        } else {
            folders.set(path, {path, name, count: 1});
        }
    }
    return {
        folders: [...folders.values()].sort((a, b) => compareNames(a.name, b.name)),
        songs: sortTracksByName(songs),
    };
}

export function orderedTracksForFolderView(tracks, folderPath = '') {
    const {folders, songs} = folderViewData(tracks, folderPath);
    const ordered = [];
    for (const folder of folders) {
        ordered.push(...orderedTracksForFolderView(tracks, folder.path));
    }
    ordered.push(...songs);
    return ordered;
}

export function extensionOf(value) {
    const text = String(value || '').trim();
    const dot = text.lastIndexOf('.');
    if (dot < 0) return text.toLowerCase();
    return text.slice(dot + 1).toLowerCase();
}

export function sanitizeFilenamePart(value) {
    return String(value || '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, '_')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ')
        .replace(/^[. ]+|[. ]+$/g, '');
}

export function correctedMusicFilename(filename, title, artist) {
    const safeTitle = sanitizeFilenamePart(title);
    const safeArtist = sanitizeFilenamePart(artist);
    let stem = '';
    if (safeTitle && safeArtist) stem = `${safeTitle} - ${safeArtist}`;
    else if (safeTitle) stem = safeTitle;
    else if (safeArtist) stem = safeArtist;
    else stem = '未命名音乐';
    const name = String(filename || '').trim();
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : '';
    return ext ? `${stem}.${ext}` : stem;
}

export function mimeForTrack(track, filename) {
    const ext = extensionOf(filename || track?.format || track?.filename);
    return MIME_TYPES[ext] || 'application/octet-stream';
}

const FORMAT_SUPPORT_CACHE = new Map();

export function formatSupportInfo(value) {
    const format = extensionOf(value || '').toLowerCase();
    if (!format) return {supported: null, hint: ''};
    if (FORMAT_SUPPORT_CACHE.has(format)) return FORMAT_SUPPORT_CACHE.get(format);
    let supported = null;
    try {
        if (typeof document !== 'undefined') {
            const audio = document.createElement('audio');
            if (typeof audio.canPlayType === 'function') {
                const mime = MIME_TYPES[format] || '';
                const answer = mime ? audio.canPlayType(mime) : '';
                supported = answer !== '';
            }
        }
    } catch {
        supported = null;
    }
    const label = format.toUpperCase();
    let hint = '';
    if (supported === false) {
        hint = `当前设备可能不支持 ${label} 格式，建议转为 MP3/FLAC 后播放`;
    }
    const info = {supported, hint};
    FORMAT_SUPPORT_CACHE.set(format, info);
    return info;
}

export function formatUnsupported(value) {
    return formatSupportInfo(value).supported === false;
}

export function trackSubtitle(track) {
    const parts = [track?.artist, track?.album]
        .map((value) => String(value || '').trim())
        .filter(Boolean);
    return parts.length ? parts.join(' · ') : '未知歌手';
}

export function trackCacheInfo(track, cacheOverrides) {
    const override = cacheOverrides?.[track?.id];
    const base = {
        cachedSize: Number(track?.cachedSize || 0),
        cachedVersion: track?.cachedVersion || null,
        cachedAt: track?.cachedAt || null,
        cacheStale: !!track?.cacheStale,
        cachedFilename: track?.cachedFilename || null,
        cachedFormat: track?.cachedFormat || track?.format || extensionOf(track?.filename) || null,
        audioQuality: track?.audioQuality || null,
        lyricCached: !!track?.lyricCached,
        lyricCachedVersion: track?.lyricCachedVersion || null,
    };
    if (!override) return base;
    return {...base, ...override};
}

export function applyLocalCacheStatus(tracks, statusMap) {
    if (!Array.isArray(tracks) || !statusMap || typeof statusMap !== 'object') return tracks;
    return tracks.map((track) => {
        const info = track?.id ? statusMap[track.id] : null;
        if (!info || Number(info.cachedSize || 0) <= 0) {
            return {
                ...track,
                cachedSize: 0,
                cachedVersion: null,
                cachedAt: null,
                cacheStale: false,
                cachedFilename: null,
                cachedFormat: track?.format || null,
                lyricCached: false,
                lyricCachedVersion: null,
            };
        }
        const stale = !!(info.cachedVersion && track?.version
            && String(info.cachedVersion) !== String(track.version));
        return {
            ...track,
            ...info,
            cacheStale: stale,
            cachedFormat: info.cachedFormat || track?.cachedFormat || track?.format || null,
        };
    });
}

export function normalizeBluetoothAutoPlayDevices(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const result = [];
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const address = String(item.address || '').trim().toUpperCase();
        if (!address || seen.has(address)) continue;
        seen.add(address);
        result.push({
            address,
            name: String(item.name || '').trim() || address,
        });
    }
    return result;
}

export function normalizePlayerPrefs(value) {
    let data = value;
    if (typeof value === 'string') {
        try {
            data = JSON.parse(value);
        } catch {
            data = {};
        }
    }
    if (!data || typeof data !== 'object') data = {};
    const repeatMode = REPEAT_MODES.includes(data.repeatMode) ? data.repeatMode : 'off';
    const rawSpeed = Number(data.playbackSpeed);
    const playbackSpeed = Number.isFinite(rawSpeed) && rawSpeed > 0
        ? clampNumber(Math.round(rawSpeed * 100) / 100, 0.5, 2.5)
        : 1;
    return {
        repeatMode,
        shuffle: !!data.shuffle,
        playbackSpeed,
        exclusiveMode: data.exclusiveMode === true,
        replayGain: data.replayGain === 'album' ? 'album' : (data.replayGain === 'track' ? 'track' : 'off'),
        autoPlayBluetooth: data.autoPlayBluetooth !== false,
        bluetoothAutoPlayDevices: normalizeBluetoothAutoPlayDevices(data.bluetoothAutoPlayDevices),
    };
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

export function parseLrc(content) {
    const lines = [];
    for (const raw of String(content || '').split(/\r?\n/)) {
        const matches = [];
        TIME_TAG.lastIndex = 0;
        let match;
        while ((match = TIME_TAG.exec(raw)) !== null) {
            matches.push({match, lastIndex: TIME_TAG.lastIndex});
        }
        if (!matches.length) continue;
        const last = matches[matches.length - 1];
        const text = raw.slice(last.lastIndex).trim();
        if (!text) continue;
        for (const entry of matches) {
            const minutes = Number(entry.match[1]) || 0;
            const seconds = Number(entry.match[2]) || 0;
            const fracRaw = entry.match[3] || '';
            let millis = 0;
            if (fracRaw.length === 1) millis = Number(fracRaw) * 100;
            else if (fracRaw.length === 2) millis = Number(fracRaw) * 10;
            else if (fracRaw.length >= 3) millis = Number(fracRaw.slice(0, 3));
            lines.push({
                timeMs: (minutes * 60 + seconds) * 1000 + (Number.isFinite(millis) ? millis : 0),
                text,
            });
        }
    }
    lines.sort((a, b) => a.timeMs - b.timeMs);
    return lines;
}

export function currentLyricIndex(lines, positionMs) {
    if (!Array.isArray(lines) || !lines.length) return -1;
    let low = 0;
    let high = lines.length - 1;
    let result = -1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lines[mid].timeMs <= positionMs) {
            result = mid;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    return result;
}

export function sidecarPath(filename, suffix) {
    const name = String(filename || '').trim();
    if (!name) return '';
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    return `${MUSIC_DIR}/${stem}${suffix}`;
}

export function artworkVariant(track) {
    const text = String(track?.id || track?.title || 'music');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
        hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 4;
}
