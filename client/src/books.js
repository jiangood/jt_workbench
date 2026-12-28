import {CLOUD_PATHS, LEGACY_CLOUD_PATHS} from './cloudData.js';


export function applyLocalBookCacheStatus(books, statusMap) {
    if (!Array.isArray(books) || !statusMap || typeof statusMap !== 'object') return books;
    return books.map((book) => {
        const info = book?.id ? statusMap[book.id] : null;
        if (!info || Number(info.cachedSize || 0) <= 0) {
            return {
                ...book,
                cachedSize: 0,
                cachedVersion: null,
                cachedAt: null,
                cacheStale: false,
            };
        }
        const stale = !!(info.cachedVersion && book?.version
            && String(info.cachedVersion) !== String(book.version));
        return {...book, ...info, cacheStale: stale};
    });
}

export const BOOKS_DIR = '书籍';
export const BOOKS_SIDECAR = CLOUD_PATHS.bookProgress;
export const BOOKS_SIDECAR_LEGACY = LEGACY_CLOUD_PATHS.bookProgress;
export const BOOKS_LIST_CACHE = 'books_list';
export const BOOKS_PROGRESS_CACHE = 'books_progress';
export const READER_PREFS_CACHE = 'reader_prefs';

export const READER_THEME = {
    key: 'bean',
    label: '豆沙绿',
    bg: '#CFE6D3',
    fg: '#1F2D22',
    sub: '#4A6154',
    border: '#BBD9C1',
    panel: '#D9EBDC',
    link: '#1f6f54',
    accent: '#1f6f54',
    accentSoft: 'rgba(31, 111, 84, 0.12)',
    highlightBlend: 'multiply',
};

const READER_THEME_DARK = {
    key: 'night',
    label: '夜间绿',
    bg: '#131d18',
    fg: '#dbe7df',
    sub: '#9fb3a7',
    border: '#26372e',
    panel: '#18241e',
    link: '#6fc9a4',
    accent: '#57c79a',
    accentSoft: 'rgba(87, 199, 154, 0.16)',
    highlightBlend: 'screen',
};

function prefersDarkReader() {
    try {
        if (typeof document === 'undefined') return false;
        return document.documentElement.dataset.theme === 'dark';
    } catch {
        return false;
    }
}

export const READER_FONT_FAMILIES = [
    {key: 'default', label: '默认'},
    {key: 'serif', label: '衬线'},
    {key: 'sans', label: '无衬线'},
];

export const READER_LINE_HEIGHTS = [
    {value: 1.55, label: '紧凑'},
    {value: 1.75, label: '标准'},
    {value: 2.0, label: '宽松'},
];

export const READER_MARGINS = [
    {key: 'narrow', label: '窄'},
    {key: 'standard', label: '标准'},
    {key: 'wide', label: '宽'},
];

export const DEFAULT_READER_PREFS = {
    theme: READER_THEME.key,
    fontSize: 21,
    family: 'default',
    lineHeight: 1.75,
    margin: 'standard',
    pdfFit: 'width',
};

export function themeByKey() {
    return prefersDarkReader() ? READER_THEME_DARK : READER_THEME;
}

export function marginOf(key) {
    if (key === 'narrow') return 12;
    if (key === 'wide') return 30;
    return 20;
}

export function normalizeReaderPrefs(value) {
    const data = value && typeof value === 'object' ? value : {};
    const family = READER_FONT_FAMILIES.some((item) => item.key === data.family) ? data.family : DEFAULT_READER_PREFS.family;
    const lineHeight = READER_LINE_HEIGHTS.some((item) => Math.abs(item.value - Number(data.lineHeight)) < 0.01)
        ? Number(data.lineHeight)
        : DEFAULT_READER_PREFS.lineHeight;
    const margin = READER_MARGINS.some((item) => item.key === data.margin) ? data.margin : DEFAULT_READER_PREFS.margin;
    const fontSize = Math.max(14, Math.min(30, Math.round(Number(data.fontSize) || DEFAULT_READER_PREFS.fontSize)));
    const pdfFit = data.pdfFit === 'page' ? 'page' : 'width';
    return {theme: READER_THEME.key, fontSize, family, lineHeight, margin, pdfFit};
}

export function emptyProgressFile() {
    return {v: 1, updatedAt: null, items: {}};
}

function parseJson(value) {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

export function normalizeProgressItem(item, extras = {}) {
    const data = item && typeof item === 'object' ? item : {};
    const status = ['unread', 'reading', 'read'].includes(data.status)
        ? data.status
        : (['unread', 'reading', 'read'].includes(extras.status) ? extras.status : 'unread');
    let progress = Number(data.progress ?? extras.progress ?? 0);
    if (!Number.isFinite(progress)) progress = 0;
    progress = Math.max(0, Math.min(100, Math.round(progress)));
    const toPositiveInt = (value) => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    };
    return {
        bookId: data.bookId || extras.id || null,
        status,
        progress,
        readCfi: data.readCfi || null,
        readCfiVersion: data.readCfiVersion || null,
        readChapter: data.readChapter || null,
        lastReadAt: toPositiveInt(data.lastReadAt),
        finishedAt: toPositiveInt(data.finishedAt),
        updateTime: data.updateTime || null,
    };
}

export function normalizeProgressFile(value) {
    const data = parseJson(value);
    const out = emptyProgressFile();
    if (!data || typeof data !== 'object') return out;
    out.updatedAt = data.updatedAt ?? null;
    const items = data.items && typeof data.items === 'object' ? data.items : {};
    for (const [key, item] of Object.entries(items)) {
        if (!key || !item || typeof item !== 'object') continue;
        out.items[key] = normalizeProgressItem(item);
    }
    return out;
}

export function mergeBookProgress(file, key, patch) {
    const next = normalizeProgressFile(file);
    if (!key || !patch || typeof patch !== 'object') return next;
    const current = next.items[key] || {};
    const merged = {...current, ...patch};
    // 与旧服务端 book_progress_store._merge_item 保持一致：较旧的位置写入不能覆盖更新的位置。
    const oldTs = Number(current.lastReadAt || 0);
    const newTs = Number(patch.lastReadAt || 0);
    if (oldTs > newTs && newTs > 0) {
        for (const field of ['status', 'progress', 'readCfi', 'readCfiVersion', 'readChapter', 'lastReadAt', 'finishedAt']) {
            if (field in current) merged[field] = current[field];
        }
    }
    next.items[key] = normalizeProgressItem(
        {...merged, updateTime: new Date().toISOString()},
        {id: patch.bookId || current.bookId || null},
    );
    next.updatedAt = Date.now();
    return next;
}

export function removeBookProgress(file, key) {
    const next = normalizeProgressFile(file);
    if (!key || !(key in next.items)) return next;
    delete next.items[key];
    next.updatedAt = Date.now();
    return next;
}

export function moveBookProgress(file, oldKey, newKey, patch = {}, bookId = null) {
    const next = normalizeProgressFile(file);
    if (!oldKey || !newKey) return next;
    const current = next.items[oldKey] || {};
    const target = oldKey === newKey ? current : (next.items[newKey] || {});
    if (oldKey !== newKey) delete next.items[oldKey];
    next.items[newKey] = normalizeProgressItem(
        {
            ...target,
            ...current,
            ...patch,
            bookId: bookId || current.bookId || target.bookId || null,
            updateTime: new Date().toISOString(),
        },
        {id: bookId},
    );
    next.updatedAt = Date.now();
    return next;
}

export function mergeProgressFiles(localValue, remoteValue) {
    const local = normalizeProgressFile(localValue);
    const remote = normalizeProgressFile(remoteValue);
    const out = emptyProgressFile();
    out.updatedAt = Math.max(Number(local.updatedAt) || 0, Number(remote.updatedAt) || 0) || null;
    const keys = new Set([...Object.keys(local.items), ...Object.keys(remote.items)]);
    for (const key of keys) {
        const a = local.items[key];
        const b = remote.items[key];
        if (a && !b) {
            out.items[key] = a;
            continue;
        }
        if (b && !a) {
            out.items[key] = b;
            continue;
        }
        const aTs = Number(a?.lastReadAt) || 0;
        const bTs = Number(b?.lastReadAt) || 0;
        if (aTs === bTs) {
            // 同一时间戳时以状态更靠后的记录为准（read > reading > unread）。
            const rank = {unread: 0, reading: 1, read: 2};
            out.items[key] = (rank[b?.status] || 0) >= (rank[a?.status] || 0) ? b : a;
        } else {
            out.items[key] = aTs > bTs ? a : b;
        }
    }
    return out;
}

export function progressFilesEqual(a, b) {
    return JSON.stringify(normalizeProgressFile(a)) === JSON.stringify(normalizeProgressFile(b));
}

export function bookWithProgress(book, progressFile) {
    const progress = normalizeProgressItem(progressFile?.items?.[book.r2Key] || {}, book);
    return {...book, ...progress};
}

export function statusLabel(status) {
    if (status === 'reading') return '在读';
    if (status === 'read') return '已读';
    return '未读';
}

function bookUpdatedAt(book) {
    const mtime = Number(book?.mtime || 0);
    if (mtime > 0) return mtime;
    const parsed = Date.parse(book?.updateTime || '');
    return Number.isFinite(parsed) ? parsed : 0;
}

export function sortBooks(books) {
    // 默认排序：最近阅读时间降序 → 阅读进度降序 → 上传时间正序（先上传的在前）。
    return [...(books || [])].sort((a, b) => {
        const readDiff = Number(a?.lastReadAt || 0) - Number(b?.lastReadAt || 0);
        if (readDiff !== 0) return -readDiff;
        const progressDiff = Number(a?.progress || 0) - Number(b?.progress || 0);
        if (progressDiff !== 0) return -progressDiff;
        const uploadDiff = bookUpdatedAt(a) - bookUpdatedAt(b);
        if (uploadDiff !== 0) return uploadDiff;
        return 0;
    });
}

export function formatRelativeTime(value) {
    if (!value) return '';
    const ts = Number(value);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const date = new Date(ts);
    const now = new Date();
    const diff = now.getTime() - ts;
    if (diff >= 0 && diff < 60 * 1000) return '刚刚';
    if (diff >= 0 && diff < 60 * 60 * 1000) return `${Math.max(1, Math.floor(diff / 60000))} 分钟前`;
    const sameYear = date.getFullYear() === now.getFullYear();
    const p = (n) => String(n).padStart(2, '0');
    const time = `${p(date.getHours())}:${p(date.getMinutes())}`;
    if (sameYear) return `${date.getMonth() + 1}-${date.getDate()} ${time}`;
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

export function createReaderCss(prefs) {
    const theme = themeByKey(prefs.theme);
    const family = prefs.family === 'serif'
        ? '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", SimSun, Georgia, serif'
        : '"Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", system-ui, -apple-system, sans-serif';
    const size = Number(prefs.fontSize) || 21;
    const lineHeight = Number(prefs.lineHeight) || 1.75;
    return `
        html, body {
            background: ${theme.bg} !important;
            color: ${theme.fg} !important;
            overflow-x: hidden !important;
            max-width: 100%;
            overflow-anchor: none;
        }
        body {
            margin: 0 !important;
            padding: 14px 0 30px !important;
            font-family: ${family} !important;
            font-size: ${size}px !important;
            line-height: ${lineHeight} !important;
            color: ${theme.fg} !important;
            -webkit-text-size-adjust: 100%;
            word-wrap: break-word;
            overflow-wrap: anywhere;
        }
        body * { color: inherit !important; }
        a, a * { color: ${theme.link || '#1f6f54'} !important; text-decoration: none; }
        img, svg, video, canvas, iframe, image { max-width: 100% !important; }
        img {
            height: auto !important;
            max-height: var(--rd-img-max, none) !important;
            object-fit: contain;
        }
        svg, image { max-height: var(--rd-img-max, none) !important; }
        img[data-rd-img="missing"] {
            min-width: 64px !important;
            min-height: 64px !important;
            background: rgba(127, 127, 127, 0.12) !important;
            border-radius: 4px;
        }
        p { margin: 0 0 0.85em !important; }
        h1, h2, h3, h4, h5, h6 { line-height: 1.4 !important; color: ${theme.fg} !important; }
        h1 { font-size: 1.45em !important; }
        h2 { font-size: 1.28em !important; }
        h3 { font-size: 1.14em !important; }
        blockquote {
            margin: 0.8em 0 !important;
            padding: 0.2em 0 0.2em 0.9em !important;
            border-left: 3px solid ${theme.sub} !important;
            color: ${theme.sub} !important;
        }
        blockquote * { color: ${theme.sub} !important; }
        pre, code {
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;
            background: ${theme.panel} !important;
            border-radius: 6px;
        }
        pre { padding: 10px 12px !important; overflow-x: auto !important; font-size: 0.86em !important; }
        code { padding: 1px 4px !important; }
        table { max-width: 100% !important; border-collapse: collapse !important; }
        td, th { border: 1px solid ${theme.border} !important; padding: 4px 6px !important; }
        ::highlight(jt-speech) {
            background-color: rgba(246, 195, 67, 0.55);
            color: inherit;
        }
    `;
}
