import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {readCloudText} from '../cloudData.js';
import {formatBytes} from '../notes.js';
import {
    BOOK_SORTS,
    BOOKS_DIR,
    BOOKS_LIST_CACHE,
    BOOKS_SIDECAR,
    BOOKS_SIDECAR_LEGACY,
    bookWithProgress,
    formatRelativeTime,
    normalizeBookSort,
    normalizeProgressFile,
    sortBooks,
} from '../books.js';
import {
    ensureBookProgressLoaded,
    flushBookProgress,
    getBookProgressFile,
    mergeRemoteBookProgress,
    moveBookProgressKey,
    resetBookProgress,
    setBookProgressAuthorized,
    setBookProgressSyncError,
    updateBookProgress,
    useBookProgressFile,
    useBookProgressSyncError,
} from '../bookProgress.js';
import {ConfirmModal} from '../components/Modal.jsx';
import BookReader from '../components/BookReader.jsx';
import MossAudioModal from '../components/MossAudioModal.jsx';
import {extractBookCover} from '../bookCovers.js';
import {useAndroidBack} from '../useAndroidBack.js';
import {isAndroidClient, speechSupported} from '../speech.js';
import {startBookSpeech, stopSpeech, useSpeechPlayer} from '../speechPlayer.js';

const BOOKS_SORT_KEY = 'jt.books.sort.v3';
// 记录已处理的「查看原文」请求，避免页面重新挂载后重复打开阅读器
let handledSpeechRevealToken = 0;

const SHELF_ICONS = {
    search: (
        <>
            <circle cx="11" cy="11" r="7"/>
            <line x1="16.5" y1="16.5" x2="21" y2="21"/>
        </>
    ),
    close: (
        <>
            <line x1="6" y1="6" x2="18" y2="18"/>
            <line x1="18" y1="6" x2="6" y2="18"/>
        </>
    ),
    arrowUp: (
        <>
            <line x1="12" y1="19" x2="12" y2="5"/>
            <polyline points="6 11 12 5 18 11"/>
        </>
    ),
    arrowDown: (
        <>
            <line x1="12" y1="5" x2="12" y2="19"/>
            <polyline points="6 13 12 19 18 13"/>
        </>
    ),
    chevronDown: <polyline points="6 9 12 15 18 9"/>,
    refresh: (
        <>
            <polyline points="21 4 21 10 15 10"/>
            <path d="M20.4 14a8 8 0 1 1-1.9-8.3L21 8"/>
        </>
    ),
    upload: (
        <>
            <path d="M12 16V4"/>
            <polyline points="7 9 12 4 17 9"/>
            <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>
        </>
    ),
    download: (
        <>
            <path d="M12 4v12"/>
            <polyline points="7 11 12 16 17 11"/>
            <path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2"/>
        </>
    ),
    more: (
        <>
            <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/>
            <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/>
            <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>
        </>
    ),
    check: <polyline points="5 12.5 10 17.5 19 7.5"/>,
    checkCircle: (
        <>
            <circle cx="12" cy="12" r="9"/>
            <polyline points="8 12.5 11 15.5 16 9.5"/>
        </>
    ),
    image: (
        <>
            <rect x="3" y="4" width="18" height="16" rx="2"/>
            <circle cx="8.5" cy="9.5" r="1.5"/>
            <polyline points="21 15 16 10 5 20"/>
        </>
    ),
    trash: (
        <>
            <polyline points="4 7 20 7"/>
            <path d="M9 7V4h6v3"/>
            <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/>
        </>
    ),
    book: (
        <>
            <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/>
            <path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H20v3H6.5A2.5 2.5 0 0 1 4 20.5z"/>
        </>
    ),
    play: <path d="M8 5l11 7-11 7V5z" fill="currentColor" stroke="none"/>,
    stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>,
    moss: (
        <>
            <path d="M4 10v4"/>
            <path d="M8 7v10"/>
            <path d="M12 4v16"/>
            <path d="M16 7v10"/>
            <path d="M20 10v4"/>
        </>
    ),
};

function ShelfIcon({name, size = 18, className = ''}) {
    return (
        <svg
            className={`shelf-icon ${className}`.trim()}
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            {SHELF_ICONS[name] || null}
        </svg>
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

function readStoredBookSort() {
    try {
        const raw = window.localStorage.getItem(BOOKS_SORT_KEY);
        return normalizeBookSort(raw ? JSON.parse(raw) : null);
    } catch {
        return normalizeBookSort(null);
    }
}

function isSupportedBook(file) {
    const name = String(file?.name || '');
    if (!name || name.startsWith('.')) return false;
    const lower = name.toLowerCase();
    return lower.endsWith('.epub') || lower.endsWith('.pdf');
}

export default function BooksPage({status, onNavigate}) {
    const [books, setBooks] = useState([]);
    const progressFile = useBookProgressFile();
    const syncWarning = useBookProgressSyncError();
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [keyword, setKeyword] = useState('');
    const [statusFilter, setStatusFilter] = useState('pending');
    const [sort, setSort] = useState(readStoredBookSort);
    const [uploading, setUploading] = useState(false);
    const [uploadStatus, setUploadStatus] = useState(null);
    const [busyBookId, setBusyBookId] = useState('');
    const [menuBookId, setMenuBookId] = useState('');
    const [coverBusyId, setCoverBusyId] = useState('');
    const [coverUrls, setCoverUrls] = useState({});
    const [confirm, setConfirm] = useState(null);
    const [readingBook, setReadingBook] = useState(null);
    const [speechAvailable] = useState(() => speechSupported());
    const [mossAvailable] = useState(() => !isAndroidClient());
    const [mossOpen, setMossOpen] = useState(false);
    const [mossBookId, setMossBookId] = useState('');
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
        try {
            window.localStorage.setItem(BOOKS_SORT_KEY, JSON.stringify(sort));
        } catch {
            /* 本地存储不可用时仅保留当前会话排序 */
        }
    }, [sort]);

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
                    cachedBooks = parsed;
                    hasCachedList = true;
                    setBooks(parsed);
                }
            } catch {
                /* 忽略损坏的书架缓存 */
            }
        }
        await ensureBookProgressLoaded();
        if (!forceRemote && hasCachedList) {
            setOffline(false);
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
                setBookProgressSyncError(`读取网盘阅读进度失败，已使用本机缓存：${errorText(err)}`);
            }
        } catch (err) {
            if (hasCachedList) {
                setBooks(cachedBooks || []);
                setOffline(true);
                setError(`无法访问百度网盘，已加载本机缓存书架：${errorText(err)}`);
            } else {
                setBooks([]);
                setError(errorText(err));
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            booksRef.current = [];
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
        return sortBooks(list, sort);
    }, [shelfBooks, keyword, statusFilter, sort]);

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

    const openMoss = (book = null) => {
        setMenuBookId('');
        setMossBookId(book?.id || recentBook?.id || visibleBooks[0]?.id || books[0]?.id || '');
        setMossOpen(true);
    };

    const playMossCloud = (book) => {
        setMossOpen(false);
        if (!book) return;
        stopSpeech();
        void startBookSpeech(book);
    };

    const openBook = (book) => {
        setMenuBookId('');
        setError('');
        const now = Date.now();
        const nextStatus = !book.status || book.status === 'unread' ? 'reading' : book.status;
        updateProgress(book.r2Key, {bookId: book.id, status: nextStatus, lastReadAt: now});
        setReadingBook({...book, status: nextStatus, lastReadAt: now});
    };

    // 响应听书页「查看原文」：打开正在朗读的书籍，章节跳转由 BookReader 处理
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
            setMenuBookId('');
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
            setMessage(`《${book.title}》已缓存到本机`);
        } catch (err) {
            setError(`缓存失败：${errorText(err)}`);
        } finally {
            setBusyBookId('');
        }
    };

    const removeCache = (book) => {
        setMenuBookId('');
        setConfirm({
            title: '删除本地缓存',
            message: `确定删除《${book.title}》的本地缓存吗？删除后需要联网才能阅读。`,
            confirmText: '删除',
            danger: true,
            action: async () => {
                await api.bookRemoveCache(book.id);
                setBooks((prev) => prev.map((item) => (
                    item.id === book.id
                        ? {...item, cachedSize: 0, cachedVersion: null, cachedAt: null, cacheStale: false}
                        : item
                )));
                setConfirm(null);
                setMessage('已删除本地缓存');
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
                        <button
                            className={`btn books-listen-btn${speechActive || speechStarting ? ' is-active' : ''}`}
                            onClick={toggleListen}
                            disabled={!recentBook && !speechActive && !speechStarting}
                            title={speechActive || speechStarting
                                ? '停止听书'
                                : (recentBook ? `从《${recentBook.title}》的阅读进度开始听` : '暂无可播放的书籍')}
                            aria-label={speechActive || speechStarting ? '停止听书' : '播放最近阅读的书'}
                            aria-pressed={speechActive || speechStarting}
                        >
                            {speechStarting ? (
                                <span className="spinner small" aria-hidden="true"/>
                            ) : (
                                <ShelfIcon name={speechActive ? 'stop' : 'play'} size={15}/>
                            )}
                            <span>{speechStarting ? '准备中…' : (speechActive ? '停止' : '播放')}</span>
                        </button>
                    ) : null}
                    {mossAvailable ? (
                        <button
                            className="btn books-moss-btn"
                            onClick={() => openMoss(recentBook)}
                            disabled={!books.length && !recentBook}
                            title="内置 MOSS 离线生成高清听书音频并上传百度网盘"
                        >
                            <ShelfIcon name="moss" size={15}/>
                            <span>MOSS 音频</span>
                        </button>
                    ) : null}
                    <button className="btn" onClick={() => load(true)} disabled={loading || uploading}>
                        <ShelfIcon name="refresh" size={15} className={loading ? 'spin-icon' : ''}/>
                        <span>{loading ? '刷新中…' : '刷新'}</span>
                    </button>
                    <button className="btn primary" onClick={pickFiles} disabled={uploading}>
                        <ShelfIcon name="upload" size={15}/>
                        <span>{uploading ? '上传中…' : '上传电子书'}</span>
                    </button>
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
                <div className="books-search">
                    <span className="books-search-icon" aria-hidden="true">
                        <ShelfIcon name="search" size={17}/>
                    </span>
                    <input
                        className="input"
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder="搜索书名或文件名"
                        aria-label="搜索书名或文件名"
                    />
                    {keyword ? (
                        <button className="books-search-clear" onClick={() => setKeyword('')} aria-label="清空搜索">
                            <ShelfIcon name="close" size={14}/>
                        </button>
                    ) : null}
                </div>
                <div className="books-filter" role="group" aria-label="阅读状态筛选">
                    {STATUS_FILTERS.map((item) => (
                        <button
                            key={item.key}
                            type="button"
                            className={`books-filter-btn${statusFilter === item.key ? ' active' : ''}`}
                            onClick={() => setStatusFilter(item.key)}
                            aria-pressed={statusFilter === item.key}
                        >
                            <span>{item.label}</span>
                            <span className="books-filter-count">{statusCounts[item.key] || 0}</span>
                        </button>
                    ))}
                </div>
                <div className="books-toolbar-end">
                    <div className="books-sort">
                        <div className="books-sort-select-wrap">
                            <select
                                className="select books-sort-select"
                                value={sort.key}
                                onChange={(e) => {
                                    const option = BOOK_SORTS.find((item) => item.key === e.target.value);
                                    if (option) setSort({key: option.key, dir: option.defaultDir});
                                }}
                                aria-label="排序方式"
                            >
                                {BOOK_SORTS.map((option) => (
                                    <option key={option.key} value={option.key}>{option.label}</option>
                                ))}
                            </select>
                            <span className="books-sort-caret" aria-hidden="true">
                                <ShelfIcon name="chevronDown" size={13}/>
                            </span>
                        </div>
                        <button
                            type="button"
                            className="books-sort-dir"
                            onClick={() => setSort((prev) => ({...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc'}))}
                            title={sort.dir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                            aria-label={sort.dir === 'asc' ? '升序，点击切换为降序' : '降序，点击切换为升序'}
                        >
                            <ShelfIcon name={sort.dir === 'asc' ? 'arrowUp' : 'arrowDown'} size={15}/>
                        </button>
                    </div>
                    <div className="books-summary muted small">
                        共 {books.length} 本 · 已缓存 {cachedCount} 本
                    </div>
                </div>
            </div>

            {offline ? <div className="banner warn">离线缓存模式：书架列表来自本机缓存，联网后可刷新同步网盘。</div> : null}
            {error ? <div className="banner error">{error}</div> : null}
            {syncWarning ? <div className="banner warn">{syncWarning}</div> : null}
            {message ? <div className="banner info">{message}</div> : null}
            {uploadStatus ? (
                <div className={`banner ${uploadStatus.error ? 'error' : 'info'}`}>{uploadStatus.text}</div>
            ) : null}

            {loading && books.length === 0 ? (
                <div className="book-grid" aria-hidden="true">
                    {Array.from({length: 12}).map((_, index) => (
                        <div className="book-skeleton" key={index}>
                            <div className="book-skeleton-cover skeleton-shimmer"/>
                            <div className="book-skeleton-line skeleton-shimmer"/>
                            <div className="book-skeleton-line short skeleton-shimmer"/>
                        </div>
                    ))}
                </div>
            ) : visibleBooks.length === 0 ? (
                <div className="books-empty card">
                    {keyword.trim() ? (
                        <>
                            <div className="books-empty-icon"><ShelfIcon name="search" size={26}/></div>
                            <div className="books-empty-title">没有找到匹配的书籍</div>
                            <div className="muted small">换个关键词试试，或清空搜索条件</div>
                            <button className="btn primary" onClick={() => setKeyword('')}>清空搜索</button>
                        </>
                    ) : shelfBooks.length === 0 ? (
                        <>
                            <div className="books-empty-icon"><ShelfIcon name="book" size={26}/></div>
                            <div className="books-empty-title">书架还是空的</div>
                            <div className="muted small">上传 EPUB 或 PDF 电子书，支持一次多选与整本离线缓存</div>
                            <button className="btn primary" onClick={pickFiles} disabled={uploading}>
                                {uploading ? '上传中…' : '上传电子书'}
                            </button>
                        </>
                    ) : (
                        <>
                            <div className="books-empty-icon"><ShelfIcon name="book" size={26}/></div>
                            <div className="books-empty-title">
                                暂无{STATUS_FILTERS.find((item) => item.key === statusFilter)?.label || ''}书籍
                            </div>
                            <div className="muted small">
                                切换到「{STATUS_FILTERS.find((item) => item.key !== statusFilter)?.label || ''}」查看其他书籍
                            </div>
                            <button
                                className="btn"
                                onClick={() => setStatusFilter(statusFilter === 'read' ? 'pending' : 'read')}
                            >
                                查看{STATUS_FILTERS.find((item) => item.key !== statusFilter)?.label || ''}
                            </button>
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
                                            <div className="book-cover-caching" aria-label="正在缓存">
                                                <span className="spinner small light"/>
                                                <span>缓存中</span>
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
                                                title={stale ? `本地缓存有新版本（${formatBytes(book.cachedSize)}）` : `已缓存到本地 ${formatBytes(book.cachedSize)}`}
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
                                                <button
                                                    type="button"
                                                    className="book-tool-btn book-tool-download"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="下载到本地"
                                                    aria-label={`缓存《${title}》到本地`}
                                                >
                                                    <ShelfIcon name="download" size={15}/>
                                                </button>
                                            ) : stale ? (
                                                <button
                                                    type="button"
                                                    className="book-tool-btn book-tool-download"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="更新本地缓存"
                                                    aria-label={`更新《${title}》本地缓存`}
                                                >
                                                    <ShelfIcon name="refresh" size={15}/>
                                                </button>
                                            ) : null}
                                            <button
                                                type="button"
                                                className={`book-tool-btn${menuOpen ? ' is-active' : ''}`}
                                                onClick={() => setMenuBookId(menuOpen ? '' : book.id)}
                                                title="更多操作"
                                                aria-label={`《${title}》更多操作`}
                                            >
                                                <ShelfIcon name="more" size={16}/>
                                            </button>
                                        </div>
                                    ) : null}
                                    {menuOpen ? (
                                        <div className="book-menu">
                                            {!cached ? (
                                                <button onClick={() => downloadCache(book)} disabled={!!busyBookId}>
                                                    <ShelfIcon name="download" size={14}/>
                                                    <span>下载到本地</span>
                                                </button>
                                            ) : stale ? (
                                                <button onClick={() => downloadCache(book)} disabled={!!busyBookId}>
                                                    <ShelfIcon name="refresh" size={14}/>
                                                    <span>更新本地缓存</span>
                                                </button>
                                            ) : (
                                                <button onClick={() => removeCache(book)} className="danger">
                                                    <ShelfIcon name="trash" size={14}/>
                                                    <span>删除本地缓存</span>
                                                </button>
                                            )}
                                            <button onClick={() => extractCoverNow(book)} disabled={extractingCover}>
                                                <ShelfIcon name="image" size={14}/>
                                                <span>{extractingCover ? '封面抽取中…' : (book.hasCover ? '重新抽取封面' : '抽取封面')}</span>
                                            </button>
                                            {mossAvailable ? (
                                                <button onClick={() => openMoss(book)}>
                                                    <ShelfIcon name="moss" size={14}/>
                                                    <span>生成 MOSS 听书音频</span>
                                                </button>
                                            ) : null}
                                            {cached && !stale ? (
                                                <button onClick={() => markBookStatus(book, book.status === 'read' ? 'unread' : 'read')}>
                                                    <ShelfIcon name="checkCircle" size={14}/>
                                                    <span>{book.status === 'read' ? '标记未读' : '标记已读'}</span>
                                                </button>
                                            ) : null}
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {menuBookId ? (
                <div className="book-menu-mask" onClick={() => setMenuBookId('')}/>
            ) : null}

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

            {mossOpen ? (
                <MossAudioModal
                    open={mossOpen}
                    books={books}
                    initialBookId={mossBookId}
                    onClose={() => setMossOpen(false)}
                    onPlayCloud={playMossCloud}
                    onOpenTasks={() => {
                        setMossOpen(false);
                        onNavigate?.('tasks');
                    }}
                />
            ) : null}
        </div>
    );
}
