import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import ListSubheader from '@mui/material/ListSubheader';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Skeleton from '@mui/material/Skeleton';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import CheckIcon from '@mui/icons-material/Check';
import CloudDownloadIcon from '@mui/icons-material/CloudDownload';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import MenuBookIcon from '@mui/icons-material/MenuBook';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import RefreshIcon from '@mui/icons-material/Refresh';
import SearchIcon from '@mui/icons-material/Search';
import StopIcon from '@mui/icons-material/Stop';
import {api, errorText} from '../api.js';
import {readCloudText} from '../cloudData.js';
import {formatBytes} from '../notes.js';
import {
    BOOKS_DIR,
    BOOKS_LIST_CACHE,
    BOOKS_SIDECAR,
    BOOKS_SIDECAR_LEGACY,
    applyLocalBookCacheStatus,
    bookWithProgress,
    formatRelativeTime,
    normalizeProgressFile,
    sortBooks,
} from '../books.js';
import {
    ensureBookProgressLoaded,
    flushBookProgress,
    getBookProgressFile,
    mergeRemoteBookProgress,
    moveBookProgressKey,
    removeBookProgress,
    resetBookProgress,
    setBookProgressAuthorized,
    setBookProgressSyncError,
    updateBookProgress,
    useBookProgressFile,
    useBookProgressSyncError,
} from '../bookProgress.js';
import {ConfirmModal} from '../components/Modal.jsx';
import BookReader from '../components/BookReader.jsx';
import {extractBookCover} from '../bookCovers.js';
import {useAndroidBack} from '../useAndroidBack.js';
import {speechSupported} from '../speech.js';
import {startBookSpeech, stopSpeech, useSpeechPlayer} from '../speechPlayer.js';
import {
    bookShortcutId,
    bookShortcutOf,
    toggleHomeShortcut,
    useHomeShortcutsFile,
} from '../homeShortcuts.js';

// 记录已处理的「查看原文」请求，避免页面重新挂载后重复打开阅读器
let handledSpeechRevealToken = 0;

const SHELF_ICONS = {
    search: SearchIcon,
    refresh: RefreshIcon,
    upload: CloudUploadIcon,
    download: CloudDownloadIcon,
    more: MoreHorizIcon,
    check: CheckIcon,
    checkCircle: CheckCircleOutlineIcon,
    book: MenuBookIcon,
    play: PlayArrowIcon,
    stop: StopIcon,
};

function ShelfIcon({name, size = 18, className = ''}) {
    const Icon = SHELF_ICONS[name];
    if (!Icon) return null;
    return (
        <Icon
            className={`shelf-icon ${className}`.trim()}
            sx={{fontSize: `${size}px`}}
            aria-hidden="true"
        />
    );
}

const COVER_PALETTES = [
    ['#326052', '#1c3a31'],
    ['#41607f', '#25394f'],
    ['#7d5a45', '#4d3327'],
    ['#6c5676', '#41324a'],
    ['#8a6a3f', '#57401f'],
    ['#436861', '#29403c'],
    ['#8a4f50', '#552c2e'],
    ['#505a69', '#2f3540'],
];

function coverPaletteOf(book) {
    const source = `${book?.title || ''}:${book?.id || ''}`;
    let hash = 2166136261;
    for (let i = 0; i < source.length; i += 1) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return COVER_PALETTES[(hash >>> 0) % COVER_PALETTES.length];
}

const STATUS_FILTERS = [
    {key: 'pending', label: '待读'},
    {key: 'read', label: '已读'},
];

function isSupportedBook(file) {
    const name = String(file?.name || '');
    if (!name || name.startsWith('.')) return false;
    const lower = name.toLowerCase();
    return lower.endsWith('.epub') || lower.endsWith('.pdf');
}

export default function BooksPage({status, openTarget, onOpenTargetConsumed}) {
    const [books, setBooks] = useState([]);
    const shortcutsFile = useHomeShortcutsFile();
    const handledOpenNonceRef = useRef(0);
    const progressFile = useBookProgressFile();
    const syncWarning = useBookProgressSyncError();
    const [loading, setLoading] = useState(false);
    const [booksReady, setBooksReady] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [keyword, setKeyword] = useState('');
    const [statusFilter, setStatusFilter] = useState('pending');
    const [uploading, setUploading] = useState(false);
    const [uploadStatus, setUploadStatus] = useState(null);
    const [busyBookId, setBusyBookId] = useState('');
    const [menuBookId, setMenuBookId] = useState('');
    const [menuAnchorEl, setMenuAnchorEl] = useState(null);
    const [coverBusyId, setCoverBusyId] = useState('');
    const [coverUrls, setCoverUrls] = useState({});
    const [confirm, setConfirm] = useState(null);
    const [readingBook, setReadingBook] = useState(null);
    const [speechAvailable] = useState(() => speechSupported());
    const speech = useSpeechPlayer();
    const speechActive = !!speech.book && speech.status !== 'idle';
    const speechStarting = speech.starting;

    const inputRef = useRef(null);
    const booksRef = useRef([]);
    const mountedRef = useRef(true);
    const coverQueueRef = useRef([]);
    const coverQueuedRef = useRef(new Set());
    const coverFailedRef = useRef(new Set());
    const coverLoadingRef = useRef(new Set());
    const coverKeyUrlsRef = useRef(new Map());
    const coverRunningRef = useRef(false);
    const coverTaskRef = useRef(null);

    useEffect(() => {
        setBookProgressAuthorized(!!status?.authorized);
    }, [status?.authorized]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            for (const url of coverKeyUrlsRef.current.values()) {
                try { URL.revokeObjectURL(url); } catch { /* ignore */ }
            }
            coverKeyUrlsRef.current.clear();
        };
    }, []);

    useEffect(() => {
        if (!message) return undefined;
        const timer = window.setTimeout(() => setMessage(''), 3600);
        return () => window.clearTimeout(timer);
    }, [message]);

    const writeProgressRemote = useCallback(() => flushBookProgress(), []);

    const updateProgress = useCallback((key, patch) => {
        updateBookProgress(key, patch);
    }, []);

    const coverKeyOf = (book) => `${book?.id || ''}:${book?.version || ''}`;

    const invalidateCoverUrl = useCallback((book) => {
        const key = coverKeyOf(book);
        coverFailedRef.current.delete(key);
        const oldUrl = coverKeyUrlsRef.current.get(key);
        if (oldUrl) {
            coverKeyUrlsRef.current.delete(key);
            try { URL.revokeObjectURL(oldUrl); } catch { /* ignore */ }
        }
        setCoverUrls((prev) => {
            if (!(key in prev)) return prev;
            const next = {...prev};
            delete next[key];
            return next;
        });
    }, []);

    const loadCoverUrl = useCallback(async (book) => {
        const key = coverKeyOf(book);
        if (!book?.id || !book?.version) return;
        if (coverKeyUrlsRef.current.has(key) || coverLoadingRef.current.has(key) || coverFailedRef.current.has(key)) {
            return;
        }
        coverLoadingRef.current.add(key);
        try {
            const bytes = await api.bookGetCover(book.id, book.version);
            if (!mountedRef.current) return;
            const blob = new Blob([bytes], {type: 'image/jpeg'});
            const url = URL.createObjectURL(blob);
            if (!mountedRef.current) {
                URL.revokeObjectURL(url);
                return;
            }
            coverKeyUrlsRef.current.set(key, url);
            setCoverUrls((prev) => ({...prev, [key]: url}));
        } catch {
            coverFailedRef.current.add(key);
        } finally {
            coverLoadingRef.current.delete(key);
        }
    }, []);

    const drainCoverQueue = useCallback(async () => {
        if (coverRunningRef.current) return;
        coverRunningRef.current = true;
        let taskId = null;
        let processed = 0;
        let completed = 0;
        let failed = 0;
        let cancelled = false;
        try {
            if (coverQueueRef.current.length) {
                const started = await api.backgroundTaskStart(
                    'book-covers',
                    '抽取书籍封面',
                    `准备抽取 ${coverQueueRef.current.length} 本封面…`,
                    0,
                    true,
                ).catch(() => null);
                taskId = started?.id || null;
                coverTaskRef.current = taskId;
            }
            const total = Math.max(1, coverQueueRef.current.length);
            while (coverQueueRef.current.length) {
                if (taskId) {
                    const percent = Math.min(100, Math.round((processed / total) * 100));
                    const status = await api.backgroundTaskProgress(
                        taskId,
                        percent,
                        `正在抽取封面 ${Math.min(processed + 1, total)}/${total}…`,
                    ).catch(() => null);
                    if (status?.cancelled) {
                        cancelled = true;
                        coverQueueRef.current = [];
                        coverQueuedRef.current.clear();
                        break;
                    }
                }
                if (!mountedRef.current || !authorizedRef.current) {
                    coverQueueRef.current = [];
                    coverQueuedRef.current.clear();
                    break;
                }
                const task = coverQueueRef.current.shift();
                const book = task?.book;
                if (!book) continue;
                processed += 1;
                const key = coverKeyOf(book);
                coverQueuedRef.current.delete(key);
                const current = (booksRef.current || []).find(
                    (item) => item.id === book.id && item.version === book.version,
                );
                if (!current) continue;
                if (!task.force && current.hasCover) continue;
                if (!mountedRef.current) break;
                setCoverBusyId(current.id);
                try {
                    const dataUrl = await extractBookCover(current);
                    if (!mountedRef.current || !authorizedRef.current) break;
                    const base64 = String(dataUrl).split(',')[1] || '';
                    await api.bookSaveCover(current.id, current.version, base64);
                    if (!mountedRef.current) break;
                    if (task.force) invalidateCoverUrl(current);
                    const nextBooks = (booksRef.current || []).map((item) => (
                        item.id === current.id && item.version === current.version
                            ? {...item, hasCover: true}
                            : item
                    ));
                    booksRef.current = nextBooks;
                    setBooks(nextBooks);
                    api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(nextBooks)).catch(() => {});
                    coverFailedRef.current.delete(key);
                    void loadCoverUrl(current);
                    completed += 1;
                    if (task.manual) setMessage(`《${current.title}》封面抽取完成`);
                } catch (err) {
                    failed += 1;
                    if (task.manual && mountedRef.current) {
                        setMessage(`《${book.title}》未能抽取封面：${errorText(err)}`);
                    }
                } finally {
                    if (mountedRef.current) {
                        setCoverBusyId((prev) => (prev === current.id ? '' : prev));
                    }
                }
            }
        } finally {
            coverRunningRef.current = false;
            if (taskId) {
                const message = cancelled
                    ? '已取消封面抽取'
                    : failed > 0
                        ? `封面抽取完成：成功 ${completed} 本，失败 ${failed} 本`
                        : `封面抽取完成：共 ${completed} 本`;
                api.backgroundTaskFinish(taskId, !cancelled, message).catch(() => {});
                if (coverTaskRef.current === taskId) coverTaskRef.current = null;
            }
        }
    }, [invalidateCoverUrl, loadCoverUrl]);

    const enqueueCoverExtraction = useCallback((items, options = {}) => {
        for (const book of items || []) {
            if (!book?.id || !book?.version) continue;
            const key = coverKeyOf(book);
            if (!options.force && book.hasCover) continue;
            if (coverQueuedRef.current.has(key)) continue;
            coverQueuedRef.current.add(key);
            const task = {book, manual: !!options.manual, force: !!options.force};
            if (options.priority) coverQueueRef.current.unshift(task);
            else coverQueueRef.current.push(task);
        }
        if (coverQueueRef.current.length) void drainCoverQueue();
    }, [drainCoverQueue]);

    useEffect(() => {
        booksRef.current = books;
    }, [books]);

    useEffect(() => {
        if (!status?.authorized) return;
        for (const book of books) {
            if (book?.hasCover) void loadCoverUrl(book);
        }
    }, [books, status?.authorized, loadCoverUrl]);

    const applyRelocatedBook = useCallback((oldBook, entry, patch) => {
        const oldKey = oldBook.r2Key;
        const newKey = entry?.r2Key || oldKey;
        const current = getBookProgressFile().items?.[oldKey];
        // 移动文件夹会改变书籍版本号（version 含路径 key），同步更新 CFI 版本，
        // 否则再次打开时已保存的阅读位置会被判定为旧版本而丢失。
        const versionPatch = entry?.version && current?.readCfi && current?.readCfiVersion === oldBook.version
            ? {readCfiVersion: entry.version}
            : {};
        moveBookProgressKey(
            oldKey,
            newKey,
            {...versionPatch, ...(patch || {})},
            entry?.id || oldBook.id,
        );
        setBooks((prev) => {
            const next = prev.map((item) => (item.id === oldBook.id ? {...item, ...entry} : item));
            api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(next)).catch(() => {});
            return next;
        });
    }, []);

    const relocateBook = useCallback(async (book, finished, patch, options = {}) => {
        const oldKey = book.r2Key;
        try {
            const entry = await api.bookSetFinished(book.path, finished);
            applyRelocatedBook(book, entry, patch);
            setBookProgressSyncError('');
            if (options.successMessage) setMessage(options.successMessage);
            return true;
        } catch (err) {
            if (patch) {
                updateProgress(oldKey, {...patch, bookId: book.id});
            } else {
                void writeProgressRemote();
            }
            if (options.errorPrefix) {
                setBookProgressSyncError(`${options.errorPrefix}：${errorText(err)}`);
            }
            return false;
        }
    }, [applyRelocatedBook, updateProgress, writeProgressRemote]);

    useEffect(() => () => {
        void flushBookProgress();
    }, []);

    const load = useCallback(async (forceRemote = false) => {
        if (!status?.authorized) return;
        setError('');
        let cachedBooks = null;
        let hasCachedList = false;
        // 先读取本机缓存，网盘数据以手动刷新为准。
        const cachedList = await api.cacheGet(BOOKS_LIST_CACHE).catch(() => null);
        if (cachedList) {
            try {
                const parsed = JSON.parse(cachedList);
                if (Array.isArray(parsed)) {
                    const statusMap = await api.bookCacheStatus().catch(() => null);
                    const synced = statusMap ? applyLocalBookCacheStatus(parsed, statusMap) : parsed;
                    cachedBooks = synced;
                    hasCachedList = true;
                    setBooks(synced);
                    if (statusMap) {
                        api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(synced)).catch(() => {});
                    }
                }
            } catch {
                /* 忽略损坏的书架缓存 */
            }
        }
        await ensureBookProgressLoaded();
        if (!forceRemote && hasCachedList) {
            setOffline(false);
            setBooksReady(true);
            return;
        }
        setLoading(true);
        try {
            const listed = await api.bookList();
            const rawBooks = Array.isArray(listed) ? listed : [];
            coverFailedRef.current.clear();
            booksRef.current = rawBooks;
            setBooks(rawBooks);
            await api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(rawBooks)).catch(() => {});
            setOffline(false);
            setError('');
            try {
                const text = await readCloudText(BOOKS_SIDECAR, BOOKS_SIDECAR_LEGACY);
                const remoteProgress = normalizeProgressFile(text);
                await mergeRemoteBookProgress(remoteProgress);
                setBookProgressSyncError('');
            } catch (err) {
                setBookProgressSyncError(`读取网盘阅读进度失败，已使用本地数据：${errorText(err)}`);
            }
        } catch (err) {
            if (hasCachedList) {
                setBooks(cachedBooks || []);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本地同步盘书架：${errorText(err)}`);
            } else {
                setBooks([]);
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
            setBooksReady(true);
        }
    }, [status?.authorized]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            booksRef.current = [];
            setBooksReady(false);
            coverQueueRef.current = [];
            coverQueuedRef.current.clear();
            coverFailedRef.current.clear();
            setBooks([]);
            resetBookProgress();
            setReadingBook(null);
            setCoverBusyId('');
            setCoverUrls({});
            setError('');
            setOffline(false);
            setStatusFilter('pending');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const shelfBooks = useMemo(
        () => (books || []).map((book) => bookWithProgress(book, progressFile)),
        [books, progressFile],
    );

    const statusCounts = useMemo(() => {
        const counts = {pending: 0, read: 0};
        for (const book of shelfBooks) {
            if (book.status === 'read') counts.read += 1;
            else counts.pending += 1;
        }
        return counts;
    }, [shelfBooks]);

    const visibleBooks = useMemo(() => {
        const kw = keyword.trim().toLowerCase();
        let list = shelfBooks;
        if (statusFilter === 'read') {
            list = list.filter((book) => book.status === 'read');
        } else {
            list = list.filter((book) => book.status !== 'read');
        }
        if (kw) {
            list = list.filter((book) => {
                const haystack = `${book.title || ''} ${book.filename || ''}`.toLowerCase();
                return haystack.includes(kw);
            });
        }
        return sortBooks(list);
    }, [shelfBooks, keyword, statusFilter]);

    const menuBook = useMemo(
        () => visibleBooks.find((book) => book.id === menuBookId) || null,
        [visibleBooks, menuBookId],
    );

    const cachedCount = useMemo(
        () => (books || []).filter((book) => Number(book.cachedSize || 0) > 0).length,
        [books],
    );

    /** 最近阅读的一本书（按最近阅读时间，其次阅读进度） */
    const recentBook = useMemo(() => {
        if (!shelfBooks.length) return null;
        const read = shelfBooks.filter((book) => Number(book.lastReadAt || 0) > 0);
        const pool = read.length ? read : shelfBooks;
        return [...pool].sort((a, b) => (
            (Number(b.lastReadAt || 0) - Number(a.lastReadAt || 0))
            || (Number(b.progress || 0) - Number(a.progress || 0))
        ))[0] || null;
    }, [shelfBooks]);

    const closeMenu = useCallback(() => {
        setMenuBookId('');
        setMenuAnchorEl(null);
    }, []);

    const toggleListen = useCallback(() => {
        if (!speechAvailable) return;
        if (speechActive || speechStarting) {
            stopSpeech();
            return;
        }
        if (!recentBook) {
            setMessage('书架上还没有可朗读的书籍');
            return;
        }
        void startBookSpeech(recentBook);
    }, [recentBook, speechActive, speechAvailable, speechStarting]);

    const openBook = (book) => {
        setMenuBookId('');
        setError('');
        const now = Date.now();
        const nextStatus = !book.status || book.status === 'unread' ? 'reading' : book.status;
        updateProgress(book.r2Key, {bookId: book.id, status: nextStatus, lastReadAt: now});
        setReadingBook({...book, status: nextStatus, lastReadAt: now});
    };

    // 响应首页快捷方式：打开指定书籍
    useEffect(() => {
        if (!openTarget || openTarget.kind !== 'book' || !status?.authorized) return;
        if (openTarget.nonce === handledOpenNonceRef.current) return;
        const target = (books || []).find((item) => (
            (openTarget.bookId && item.id === openTarget.bookId)
            || (openTarget.r2Key && item.r2Key === openTarget.r2Key)
        ));
        if (!target && !booksReady) return;
        handledOpenNonceRef.current = openTarget.nonce;
        onOpenTargetConsumed?.(openTarget.nonce);
        if (target) {
            openBook(target);
        } else {
            setMessage(`未找到快捷方式对应的书籍${openTarget.title ? `《${openTarget.title}》` : ''}`);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [openTarget?.nonce, books, booksReady, status?.authorized]);

    // 响应听书迷你条「查看原文」：打开正在朗读的书籍，章节跳转由 BookReader 处理
    useEffect(() => {
        const reveal = speech.reveal;
        if (!reveal?.token || reveal.token === handledSpeechRevealToken) return;
        if (!status?.authorized) return;
        const targetId = reveal.bookId || reveal.book?.id;
        if (!targetId) return;
        const targetVersion = reveal.book?.version;
        if (readingBook?.id === targetId && (!targetVersion || readingBook.version === targetVersion)) {
            handledSpeechRevealToken = reveal.token;
            return;
        }
        const shelfBook = (books || []).find((item) => (
            item.id === targetId && (!targetVersion || item.version === targetVersion)
        )) || (books || []).find((item) => item.id === targetId);
        const fallback = reveal.book?.path ? reveal.book : (speech.book?.path ? speech.book : null);
        const targetBook = shelfBook || fallback;
        if (!targetBook?.r2Key) return;
        handledSpeechRevealToken = reveal.token;
        openBook(targetBook);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [speech.reveal?.token, speech.reveal?.bookId, books, readingBook, status?.authorized]);

    const closeReader = () => {
        const closing = readingBook;
        setReadingBook(null);
        const status = closing ? getBookProgressFile().items?.[closing.r2Key]?.status : null;
        if (closing && status === 'read' && !closing.finishedFolder) {
            void relocateBook(closing, true, null, {
                successMessage: `《${closing.title}》已读完，已移动到「已读完」文件夹`,
                errorPrefix: '已读完，但移动到「已读完」文件夹失败',
            });
        } else {
            void writeProgressRemote();
        }
    };

    useAndroidBack(() => {
        if (menuBookId) {
            closeMenu();
            return true;
        }
        return false;
    }, {enabled: !!menuBookId});

    const handleReaderProgress = (key, patch) => {
        updateProgress(key, {...patch, bookId: readingBook?.id});
    };

    const handleCacheUpdated = (bookId) => {
        setBooks((prev) => prev.map((item) => (
            item.id === bookId
                ? {
                    ...item,
                    cachedSize: Math.max(Number(item.cachedSize || 0), Number(item.size || 0)),
                    cachedVersion: item.version,
                    cachedAt: Date.now(),
                    cacheStale: false,
                }
                : item
        )));
    };

    const extractCoverNow = (book) => {
        setMenuBookId('');
        const key = coverKeyOf(book);
        coverFailedRef.current.delete(key);
        enqueueCoverExtraction([book], {force: true, manual: true, priority: true});
    };

    const pickFiles = () => {
        if (uploading) return;
        if (inputRef.current) {
            inputRef.current.value = '';
            inputRef.current.click();
        }
    };

    const handleFileInput = async (event) => {
        const files = Array.from(event.target.files || []);
        event.target.value = '';
        if (!files.length) return;
        const picked = files.filter(isSupportedBook);
        if (!picked.length) {
            setUploadStatus({text: '所选文件中没有 EPUB / PDF 文件', error: true});
            return;
        }
        setUploading(true);
        setUploadStatus({text: '正在读取文件…', error: false});
        setMessage('');
        let ok = 0;
        let failed = 0;
        let firstError = '';
        try {
            for (let i = 0; i < picked.length; i++) {
                const file = picked[i];
                setUploadStatus({text: `正在上传 ${i + 1}/${picked.length}：${file.name}`, error: false});
                try {
                    await api.uploadFileBytes(BOOKS_DIR, file);
                    ok += 1;
                } catch (err) {
                    failed += 1;
                    if (!firstError) firstError = errorText(err);
                }
            }
            if (ok > 0 && failed > 0) {
                setUploadStatus({
                    text: `上传完成：成功 ${ok} 本，失败 ${failed} 本${firstError ? `（${firstError}）` : ''}`,
                    error: false,
                });
            } else if (ok > 0) {
                setUploadStatus({text: `已上传 ${ok} 本电子书`, error: false});
            } else {
                setUploadStatus({text: `上传失败：${firstError || '未知错误'}`, error: true});
            }
            if (ok > 0) {
                setKeyword('');
                await load(true);
            }
        } finally {
            setUploading(false);
        }
    };

    const downloadCache = async (book) => {
        if (busyBookId) return;
        setMenuBookId('');
        setError('');
        setMessage('');
        setBusyBookId(book.id);
        try {
            const info = await api.bookCacheFile(book.id, book.path, book.version, book.format);
            setBooks((prev) => prev.map((item) => (
                item.id === book.id
                    ? {
                        ...item,
                        cachedSize: Number(info?.cachedSize || 0),
                        cachedVersion: info?.cachedVersion || item.version,
                        cachedAt: info?.cachedAt || Date.now(),
                        cacheStale: !!info?.cacheStale,
                    }
                    : item
            )));
            setMessage(`《${book.title}》已保存到本地同步盘`);
        } catch (err) {
            setError(`保存失败：${errorText(err)}`);
        } finally {
            setBusyBookId('');
        }
    };

    const removeCache = (book) => {
        setMenuBookId('');
        setConfirm({
            title: '删除本地文件',
            message: `确定删除《${book.title}》的本地同步文件吗？删除后需要联网才能阅读。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.bookRemoveCache(book.id, book.path);
                setBooks((prev) => prev.map((item) => (
                    item.id === book.id
                        ? {...item, cachedSize: 0, cachedVersion: null, cachedAt: null, cacheStale: false}
                        : item
                )));
                setConfirm(null);
                setMessage('已删除本地文件');
            },
        });
    };

    const deleteBook = (book) => {
        setMenuBookId('');
        const title = book.title || '未命名书籍';
        setConfirm({
            title: '删除书籍',
            message: `确定删除《${title}》吗？将同时从百度网盘删除该文件，并清除本地同步文件与阅读进度，删除后无法恢复。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.bookDelete(book.path, book.id, book.version);
                if (speech.book?.id === book.id) stopSpeech();
                const key = coverKeyOf(book);
                coverQueuedRef.current.delete(key);
                coverQueueRef.current = coverQueueRef.current.filter(
                    (task) => coverKeyOf(task.book) !== key && task.book?.id !== book.id,
                );
                invalidateCoverUrl(book);
                removeBookProgress(book.r2Key);
                setBooks((prev) => {
                    const next = prev.filter((item) => item.id !== book.id);
                    booksRef.current = next;
                    api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(next)).catch(() => {});
                    return next;
                });
                await flushBookProgress();
                setConfirm(null);
                setMessage(`已删除《${title}》`);
            },
        });
    };

    const markBookStatus = (book, nextStatus) => {
        setMenuBookId('');
        const now = Date.now();
        if (nextStatus === 'read') {
            const patch = {
                bookId: book.id,
                status: 'read',
                progress: 100,
                readCfi: null,
                readCfiVersion: null,
                readChapter: null,
                lastReadAt: now,
                finishedAt: now,
            };
            if (book.finishedFolder) {
                updateProgress(book.r2Key, patch);
                setMessage(`已标记《${book.title}》为已读`);
            } else {
                const moved = relocateBook(book, true, patch, {
                    successMessage: `已标记《${book.title}》为已读，并移动到「已读完」文件夹`,
                    errorPrefix: '已标记为已读，但移动到「已读完」文件夹失败',
                });
                void moved.then((ok) => {
                    if (!ok) setMessage(`已标记《${book.title}》为已读（暂未移动文件夹）`);
                });
            }
        } else if (nextStatus === 'unread') {
            const patch = {
                bookId: book.id,
                status: 'unread',
                progress: 0,
                readCfi: null,
                readCfiVersion: null,
                readChapter: null,
                lastReadAt: now,
                finishedAt: null,
            };
            if (book.finishedFolder) {
                const moved = relocateBook(book, false, patch, {
                    successMessage: `已标记《${book.title}》为未读，并移回书籍目录`,
                    errorPrefix: '已标记为未读，但移回书籍目录失败',
                });
                void moved.then((ok) => {
                    if (!ok) setMessage(`已标记《${book.title}》为未读（暂未移回书籍目录）`);
                });
            } else {
                updateProgress(book.r2Key, patch);
                setMessage(`已标记《${book.title}》为未读`);
            }
        }
    };

    if (!status?.authorized) {
        return (
            <div className="page-pad">
                <div className="empty-panel">
                    <h2>书籍</h2>
                    <p>请先在「设置」中填写百度网盘应用配置并完成授权。</p>
                </div>
            </div>
        );
    }

    return (
        <div className="page-pad books-page">
            <div className="page-header books-header">
                <div>
                    <h2>书籍</h2>
                    <p className="muted books-header-desc">云端书架 · 支持 EPUB / PDF 在线阅读，阅读进度自动同步。</p>
                </div>
                <div className="books-header-actions">
                    {speechAvailable ? (
                        <Button
                            variant={speechActive || speechStarting ? 'contained' : 'outlined'}
                            size="small"
                            className={`books-listen-btn${speechActive || speechStarting ? ' is-active' : ''}`}
                            onClick={toggleListen}
                            disabled={!recentBook && !speechActive && !speechStarting}
                            title={speechActive || speechStarting
                                ? '停止听书'
                                : (recentBook ? `从《${recentBook.title}》的阅读进度开始听` : '暂无可播放的书籍')}
                            aria-label={speechActive || speechStarting ? '停止听书' : '播放最近阅读的书'}
                            aria-pressed={speechActive || speechStarting}
                            startIcon={speechStarting ? (
                                <CircularProgress size={15} color="inherit" aria-hidden="true"/>
                            ) : (
                                <ShelfIcon name={speechActive ? 'stop' : 'play'} size={15}/>
                            )}
                        >
                            <span>{speechStarting ? '准备中…' : (speechActive ? '停止' : '播放')}</span>
                        </Button>
                    ) : null}
                    <Button
                        variant="outlined"
                        size="small"
                        onClick={() => load(true)}
                        disabled={loading || uploading}
                        startIcon={loading
                            ? <CircularProgress size={15} color="inherit" aria-hidden="true"/>
                            : <ShelfIcon name="refresh" size={15}/>}
                    >
                        <span>{loading ? '刷新中…' : '刷新'}</span>
                    </Button>
                    <Button
                        variant="contained"
                        size="small"
                        onClick={pickFiles}
                        disabled={uploading}
                        startIcon={<ShelfIcon name="upload" size={15}/>}
                    >
                        <span>{uploading ? '上传中…' : '上传电子书'}</span>
                    </Button>
                </div>
            </div>

            <input
                ref={inputRef}
                type="file"
                className="hidden-file-input"
                multiple
                accept=".epub,.pdf,application/epub+zip,application/pdf"
                onChange={handleFileInput}
            />

            <div className="books-toolbar">
                <TextField
                    className="books-search"
                    value={keyword}
                    onChange={(event) => setKeyword(event.target.value || '')}
                    placeholder="搜索书名或文件名"
                    slotProps={{
                        htmlInput: {'aria-label': '搜索书名或文件名'},
                        input: {
                            startAdornment: (
                                <InputAdornment position="start">
                                    <SearchIcon fontSize="small"/>
                                </InputAdornment>
                            ),
                        },
                    }}
                />
                <ToggleButtonGroup
                    className="books-filter"
                    value={statusFilter}
                    exclusive
                    size="small"
                    onChange={(event, value) => {
                        if (value) setStatusFilter(value);
                    }}
                    aria-label="阅读状态筛选"
                >
                    {STATUS_FILTERS.map((item) => (
                        <ToggleButton key={item.key} value={item.key}>
                            <span>{item.label} {statusCounts[item.key] || 0}</span>
                        </ToggleButton>
                    ))}
                </ToggleButtonGroup>
                <div className="books-toolbar-end">
                    <div className="books-summary muted small">
                        共 {books.length} 本 · 本地已有 {cachedCount} 本
                    </div>
                </div>
            </div>

            {offline ? <div className="banner warn" role="status">离线模式：书架列表来自本地同步盘，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error" role="alert">{error}</div> : null}
            {syncWarning ? <div className="banner warn" role="status">{syncWarning}</div> : null}
            {message ? <div className="banner info" role="status">{message}</div> : null}
            {uploadStatus ? (
                <div className={`banner ${uploadStatus.error ? 'error' : 'info'}`} role={uploadStatus.error ? 'alert' : 'status'}>{uploadStatus.text}</div>
            ) : null}

            {loading && books.length === 0 ? (
                <div className="book-grid" aria-hidden="true">
                    {Array.from({length: 12}).map((_, index) => (
                        <div className="book-skeleton" key={index}>
                            <Skeleton
                                variant="rounded"
                                className="book-skeleton-cover"
                                sx={{width: '100%', height: 'auto', aspectRatio: '2 / 3', borderRadius: '8px'}}
                            />
                            <Skeleton
                                variant="rounded"
                                className="book-skeleton-line"
                                sx={{width: '86%', height: 12, borderRadius: '6px'}}
                            />
                            <Skeleton
                                variant="rounded"
                                className="book-skeleton-line short"
                                sx={{width: '48%', height: 10, borderRadius: '6px'}}
                            />
                        </div>
                    ))}
                </div>
            ) : visibleBooks.length === 0 ? (
                <div className="list-state list-state-card">
                    {keyword.trim() ? (
                        <>
                            <ShelfIcon name="search" size={30}/>
                            <div className="list-state-title">没有找到匹配的书籍</div>
                            <div className="muted small">换个关键词试试，或清空搜索条件</div>
                            <Button variant="contained" size="small" onClick={() => setKeyword('')}>清空搜索</Button>
                        </>
                    ) : shelfBooks.length === 0 ? (
                        <>
                            <ShelfIcon name="book" size={30}/>
                            <div className="list-state-title">书架还是空的</div>
                            <div className="muted small">上传 EPUB 或 PDF 电子书，支持一次多选与本地同步盘保存</div>
                            <Button variant="contained" size="small" onClick={pickFiles} disabled={uploading}>
                                {uploading ? '上传中…' : '上传电子书'}
                            </Button>
                        </>
                    ) : (
                        <>
                            <ShelfIcon name="book" size={30}/>
                            <div className="list-state-title">
                                暂无{STATUS_FILTERS.find((item) => item.key === statusFilter)?.label || ''}书籍
                            </div>
                            <div className="muted small">
                                切换到「{STATUS_FILTERS.find((item) => item.key !== statusFilter)?.label || ''}」查看其他书籍
                            </div>
                            <Button
                                variant="outlined"
                                size="small"
                                onClick={() => setStatusFilter(statusFilter === 'read' ? 'pending' : 'read')}
                            >
                                查看{STATUS_FILTERS.find((item) => item.key !== statusFilter)?.label || ''}
                            </Button>
                        </>
                    )}
                </div>
            ) : (
                <div className="book-grid">
                    {visibleBooks.map((book) => {
                        const cached = Number(book.cachedSize || 0) > 0;
                        const stale = cached && !!book.cacheStale;
                        const downloading = busyBookId === book.id;
                        const menuOpen = menuBookId === book.id && !downloading;
                        const format = String(book.format || 'epub').toLowerCase();
                        const coverUrl = coverUrls[coverKeyOf(book)] || '';
                        const extractingCover = coverBusyId === book.id;
                        const status = book.status || 'unread';
                        const progress = Math.max(0, Math.min(100, Math.round(Number(book.progress) || 0)));
                        const palette = coverPaletteOf(book);
                        const title = book.title || '未命名书籍';
                        return (
                            <div
                                key={book.id}
                                className={`book-card${menuOpen ? ' menu-open' : ''}${downloading ? ' is-downloading' : ''}`}
                                role="button"
                                tabIndex={0}
                                aria-label={`阅读《${title}》`}
                                onClick={() => openBook(book)}
                                onKeyDown={(e) => {
                                    if (e.target !== e.currentTarget) return;
                                    if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        openBook(book);
                                    }
                                }}
                            >
                                <div className="book-cover-shell">
                                    <div
                                        className={`book-cover${coverUrl ? ' has-cover' : ''}`}
                                        style={coverUrl ? undefined : {'--cover-a': palette[0], '--cover-b': palette[1]}}
                                    >
                                        {coverUrl ? (
                                            <img
                                                className="book-cover-img"
                                                src={coverUrl}
                                                alt=""
                                                draggable={false}
                                                loading="lazy"
                                                onError={() => invalidateCoverUrl(book)}
                                            />
                                        ) : (
                                            <div className="book-cover-fallback">
                                                <span className="book-cover-format">{format === 'pdf' ? 'PDF' : 'EPUB'}</span>
                                                <span className="book-cover-title">{title}</span>
                                            </div>
                                        )}
                                        {progress > 0 ? (
                                            <span className="book-cover-progress" aria-hidden="true">
                                                <span style={{width: `${progress}%`}}/>
                                            </span>
                                        ) : null}
                                        {extractingCover ? (
                                            <span className="book-cover-extracting" aria-label="正在抽取封面">
                                                <span className="spinner small"/>
                                            </span>
                                        ) : null}
                                        {downloading ? (
                                            <div className="book-cover-caching" aria-label="正在下载">
                                                <span className="spinner small light"/>
                                                <span>下载中</span>
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                                <div className="book-info">
                                    <div className="book-title" title={title}>{title}</div>
                                    <div className="book-meta">
                                        <span
                                            className={`book-progress book-progress-${status}`}
                                            title={book.lastReadAt ? `最近阅读：${formatRelativeTime(book.lastReadAt)}` : undefined}
                                        >
                                            {status === 'read' ? (
                                                <>
                                                    <ShelfIcon name="check" size={12}/>
                                                    <span>已读完</span>
                                                </>
                                            ) : status === 'reading' ? (
                                                `已读 ${progress}%`
                                            ) : (
                                                '未读'
                                            )}
                                        </span>
                                        {cached ? (
                                            <span
                                                className={`book-cache-mark${stale ? ' is-stale' : ''}`}
                                                title={stale ? `本地同步文件有新版本（${formatBytes(book.cachedSize)}）` : `已保存到本地同步盘 ${formatBytes(book.cachedSize)}`}
                                            >
                                                <ShelfIcon name={stale ? 'refresh' : 'checkCircle'} size={13}/>
                                            </span>
                                        ) : null}
                                    </div>
                                </div>
                                <div className="book-card-actions" onClick={(e) => e.stopPropagation()}>
                                    {!downloading ? (
                                        <div className="book-card-tools">
                                            {!cached ? (
                                                <IconButton
                                                    size="small"
                                                    className="book-tool-btn book-tool-download"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="下载到本地"
                                                    aria-label={`保存《${title}》到本地同步盘`}
                                                >
                                                    <ShelfIcon name="download" size={15}/>
                                                </IconButton>
                                            ) : stale ? (
                                                <IconButton
                                                    size="small"
                                                    className="book-tool-btn book-tool-download"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="更新本地文件"
                                                    aria-label={`更新《${title}》本地文件`}
                                                >
                                                    <ShelfIcon name="refresh" size={15}/>
                                                </IconButton>
                                            ) : null}
                                            <IconButton
                                                size="small"
                                                className={`book-tool-btn${menuOpen ? ' is-active' : ''}`}
                                                onClick={(event) => {
                                                    if (menuOpen) {
                                                        closeMenu();
                                                    } else {
                                                        setMenuAnchorEl(event.currentTarget);
                                                        setMenuBookId(book.id);
                                                    }
                                                }}
                                                title="更多操作"
                                                aria-label={`《${title}》更多操作`}
                                            >
                                                <ShelfIcon name="more" size={16}/>
                                            </IconButton>
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            <Menu
                open={!!menuBook && !!menuAnchorEl && busyBookId !== menuBook.id}
                anchorEl={menuAnchorEl}
                onClose={closeMenu}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
                slotProps={{paper: {sx: {minWidth: 176, borderRadius: '12px'}}}}
            >
                {menuBook ? (
                    <>
                        <ListSubheader sx={{lineHeight: '30px', fontSize: 12, fontWeight: 600, color: 'text.secondary'}}>
                            《{menuBook.title || '未命名书籍'}》
                        </ListSubheader>
                        {(() => {
                            const cached = Number(menuBook.cachedSize || 0) > 0;
                            const stale = cached && !!menuBook.cacheStale;
                            const items = [];
                            if (!cached) {
                                items.push({key: 'cache', text: '保存到本地同步盘', handler: () => void downloadCache(menuBook)});
                            } else if (stale) {
                                items.push({key: 'cache', text: '更新本地文件', handler: () => void downloadCache(menuBook)});
                            } else {
                                items.push({
                                    key: 'cache',
                                    text: '删除本地文件',
                                    danger: true,
                                    handler: () => removeCache(menuBook),
                                });
                            }
                            items.push({
                                key: 'cover',
                                text: coverBusyId === menuBook.id
                                    ? '封面抽取中…'
                                    : (menuBook.hasCover ? '重新抽取封面' : '抽取封面'),
                                disabled: coverBusyId === menuBook.id,
                                handler: () => void extractCoverNow(menuBook),
                            });
                            const shortcutId = bookShortcutId(menuBook.id);
                            const pinned = (shortcutsFile.shortcuts || []).some((item) => item.id === shortcutId);
                            items.push({
                                key: 'pin',
                                text: pinned ? '从首页移除' : '添加到首页',
                                handler: () => {
                                    const shortcut = bookShortcutOf(menuBook);
                                    if (!shortcut) return;
                                    const added = toggleHomeShortcut(shortcut);
                                    setMessage(added ? `已将《${shortcut.title}》添加到首页` : `已将《${shortcut.title}》从首页移除`);
                                },
                            });
                            if (cached && !stale) {
                                items.push({
                                    key: 'status',
                                    text: menuBook.status === 'read' ? '标记未读' : '标记已读',
                                    handler: () => markBookStatus(menuBook, menuBook.status === 'read' ? 'unread' : 'read'),
                                });
                            }
                            items.push({
                                key: 'delete',
                                text: '删除书籍',
                                danger: true,
                                handler: () => deleteBook(menuBook),
                            });
                            items.push({key: 'cancel', text: '取消'});
                            return items.map((item) => (
                                <MenuItem
                                    key={item.key}
                                    disabled={!!item.disabled}
                                    onClick={() => {
                                        closeMenu();
                                        item.handler?.();
                                    }}
                                    sx={item.danger ? {color: 'var(--danger)'} : undefined}
                                >
                                    {item.text}
                                </MenuItem>
                            ));
                        })()}
                    </>
                ) : null}
            </Menu>

            <ConfirmModal
                open={!!confirm}
                title={confirm?.title}
                message={confirm?.message}
                confirmText={confirm?.confirmText}
                danger={!!confirm?.danger}
                onCancel={() => setConfirm(null)}
                onConfirm={async () => {
                    try {
                        await confirm.action();
                    } catch (err) {
                        setConfirm(null);
                        setError(errorText(err));
                    }
                }}
            />

            {readingBook ? (
                <BookReader
                    key={`${readingBook.id}:${readingBook.version}`}
                    book={{...readingBook, ...(progressFile.items[readingBook.r2Key] || {})}}
                    onProgress={handleReaderProgress}
                    onClose={closeReader}
                    onCacheUpdated={handleCacheUpdated}
                />
            ) : null}
        </div>
    );
}
