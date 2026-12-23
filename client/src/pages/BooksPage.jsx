import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api, errorText} from '../api.js';
import {formatBytes} from '../notes.js';
import {
    BOOK_SORTS,
    BOOKS_DIR,
    BOOKS_LIST_CACHE,
    BOOKS_PROGRESS_CACHE,
    BOOKS_SIDECAR,
    bookWithProgress,
    emptyProgressFile,
    formatRelativeTime,
    mergeBookProgress,
    mergeProgressFiles,
    moveBookProgress,
    normalizeBookSort,
    progressFilesEqual,
    normalizeProgressFile,
    sortBooks,
    statusLabel,
} from '../books.js';
import {ConfirmModal} from '../components/Modal.jsx';
import BookReader from '../components/BookReader.jsx';
import {extractBookCover} from '../bookCovers.js';
import {useAndroidBack} from '../useAndroidBack.js';

const BOOKS_SORT_KEY = 'jt.books.sort';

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

export default function BooksPage({status}) {
    const [books, setBooks] = useState([]);
    const [progressFile, setProgressFile] = useState(emptyProgressFile());
    const [loading, setLoading] = useState(false);
    const [offline, setOffline] = useState(false);
    const [error, setError] = useState('');
    const [syncWarning, setSyncWarning] = useState('');
    const [message, setMessage] = useState('');
    const [keyword, setKeyword] = useState('');
    const [sort, setSort] = useState(readStoredBookSort);
    const [uploading, setUploading] = useState(false);
    const [uploadStatus, setUploadStatus] = useState(null);
    const [busyBookId, setBusyBookId] = useState('');
    const [menuBookId, setMenuBookId] = useState('');
    const [coverBusyId, setCoverBusyId] = useState('');
    const [coverUrls, setCoverUrls] = useState({});
    const [confirm, setConfirm] = useState(null);
    const [readingBook, setReadingBook] = useState(null);

    const progressRef = useRef(emptyProgressFile());
    const saveTimerRef = useRef(null);
    const authorizedRef = useRef(!!status?.authorized);
    const inputRef = useRef(null);
    const booksRef = useRef([]);
    const mountedRef = useRef(true);
    const coverQueueRef = useRef([]);
    const coverQueuedRef = useRef(new Set());
    const coverAttemptedRef = useRef(new Set());
    const coverFailedRef = useRef(new Set());
    const coverLoadingRef = useRef(new Set());
    const coverKeyUrlsRef = useRef(new Map());
    const coverRunningRef = useRef(false);

    useEffect(() => {
        authorizedRef.current = !!status?.authorized;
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

    const cacheProgress = useCallback((data) => {
        api.cacheSet(BOOKS_PROGRESS_CACHE, JSON.stringify(data)).catch(() => {});
    }, []);

    const writeProgressRemote = useCallback(async () => {
        if (saveTimerRef.current) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (!authorizedRef.current) return;
        try {
            await api.writeText(BOOKS_SIDECAR, JSON.stringify(progressRef.current));
            setSyncWarning('');
        } catch (err) {
            setSyncWarning(`阅读进度已保存在本机，暂时无法同步到网盘：${errorText(err)}`);
        }
    }, []);

    const scheduleProgressSave = useCallback(() => {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
            saveTimerRef.current = null;
            void writeProgressRemote();
        }, 900);
    }, [writeProgressRemote]);

    const updateProgress = useCallback((key, patch) => {
        const next = mergeBookProgress(progressRef.current, key, patch);
        progressRef.current = next;
        setProgressFile(next);
        cacheProgress(next);
        scheduleProgressSave();
    }, [cacheProgress, scheduleProgressSave]);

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
        try {
            while (coverQueueRef.current.length) {
                if (!mountedRef.current || !authorizedRef.current) {
                    coverQueueRef.current = [];
                    coverQueuedRef.current.clear();
                    break;
                }
                const task = coverQueueRef.current.shift();
                const book = task?.book;
                if (!book) continue;
                const key = coverKeyOf(book);
                coverQueuedRef.current.delete(key);
                coverAttemptedRef.current.add(key);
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
                    if (task.manual) setMessage(`《${current.title}》封面抽取完成`);
                } catch (err) {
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
        }
    }, [invalidateCoverUrl, loadCoverUrl]);

    const enqueueCoverExtraction = useCallback((items, options = {}) => {
        for (const book of items || []) {
            if (!book?.id || !book?.version) continue;
            const key = coverKeyOf(book);
            if (!options.force && (book.hasCover || coverAttemptedRef.current.has(key))) continue;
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
        if (!status?.authorized || !books.length) return;
        const missing = books.filter((book) => !book.hasCover);
        if (missing.length) enqueueCoverExtraction(missing);
    }, [books, status?.authorized, enqueueCoverExtraction]);

    useEffect(() => {
        if (!status?.authorized) return;
        for (const book of books) {
            if (book?.hasCover) void loadCoverUrl(book);
        }
    }, [books, status?.authorized, loadCoverUrl]);

    const applyRelocatedBook = useCallback((oldBook, entry, patch) => {
        const oldKey = oldBook.r2Key;
        const newKey = entry?.r2Key || oldKey;
        const current = progressRef.current.items?.[oldKey];
        // 移动文件夹会改变书籍版本号（version 含路径 key），同步更新 CFI 版本，
        // 否则再次打开时已保存的阅读位置会被判定为旧版本而丢失。
        const versionPatch = entry?.version && current?.readCfi && current?.readCfiVersion === oldBook.version
            ? {readCfiVersion: entry.version}
            : {};
        const nextProgress = moveBookProgress(
            progressRef.current,
            oldKey,
            newKey,
            {...versionPatch, ...(patch || {})},
            entry?.id || oldBook.id,
        );
        progressRef.current = nextProgress;
        setProgressFile(nextProgress);
        cacheProgress(nextProgress);
        scheduleProgressSave();
        setBooks((prev) => {
            const next = prev.map((item) => (item.id === oldBook.id ? {...item, ...entry} : item));
            api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(next)).catch(() => {});
            return next;
        });
    }, [cacheProgress, scheduleProgressSave]);

    const relocateBook = useCallback(async (book, finished, patch, options = {}) => {
        const oldKey = book.r2Key;
        try {
            const entry = await api.bookSetFinished(book.path, finished);
            applyRelocatedBook(book, entry, patch);
            setSyncWarning('');
            if (options.successMessage) setMessage(options.successMessage);
            return true;
        } catch (err) {
            if (patch) {
                updateProgress(oldKey, {...patch, bookId: book.id});
            } else {
                void writeProgressRemote();
            }
            if (options.errorPrefix) {
                setSyncWarning(`${options.errorPrefix}：${errorText(err)}`);
            }
            return false;
        }
    }, [applyRelocatedBook, updateProgress, writeProgressRemote]);

    useEffect(() => () => {
        if (saveTimerRef.current) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (authorizedRef.current) {
            api.writeText(BOOKS_SIDECAR, JSON.stringify(progressRef.current)).catch(() => {});
        }
    }, []);

    const load = useCallback(async () => {
        if (!status?.authorized) return;
        setLoading(true);
        setError('');
        let hadCachedBooks = false;
        try {
            // 先读取本机缓存，离线时也能立即展示书架和上次进度。
            const cachedList = await api.cacheGet(BOOKS_LIST_CACHE).catch(() => null);
            if (cachedList) {
                try {
                    const parsed = JSON.parse(cachedList);
                    if (Array.isArray(parsed)) {
                        setBooks(parsed);
                        hadCachedBooks = true;
                    }
                } catch {
                    /* 忽略损坏的书架缓存 */
                }
            }
            const cachedProgress = await api.cacheGet(BOOKS_PROGRESS_CACHE).catch(() => null);
            if (cachedProgress != null) {
                const prog = normalizeProgressFile(cachedProgress);
                progressRef.current = prog;
                setProgressFile(prog);
            }

            try {
                const listed = await api.bookList();
                const rawBooks = Array.isArray(listed) ? listed : [];
                coverAttemptedRef.current.clear();
                coverFailedRef.current.clear();
                booksRef.current = rawBooks;
                setBooks(rawBooks);
                await api.cacheSet(BOOKS_LIST_CACHE, JSON.stringify(rawBooks)).catch(() => {});
                setOffline(false);
                setError('');
                try {
                    const text = await api.readText(BOOKS_SIDECAR);
                    const remoteProgress = normalizeProgressFile(text);
                    const mergedProgress = mergeProgressFiles(progressRef.current, remoteProgress);
                    progressRef.current = mergedProgress;
                    setProgressFile(mergedProgress);
                    cacheProgress(mergedProgress);
                    setSyncWarning('');
                    if (!progressFilesEqual(mergedProgress, remoteProgress)) {
                        scheduleProgressSave();
                    }
                } catch (err) {
                    setSyncWarning(`读取网盘阅读进度失败，已使用本机缓存：${errorText(err)}`);
                }
            } catch (err) {
                if (hadCachedBooks) {
                    setOffline(true);
                    setError(`无法访问百度网盘，已加载本机缓存书架：${errorText(err)}`);
                } else {
                    setBooks([]);
                    setError(errorText(err));
                }
            }
        } finally {
            setLoading(false);
        }
    }, [status?.authorized, cacheProgress, scheduleProgressSave]);

    useEffect(() => {
        if (status?.authorized) {
            load();
        } else {
            booksRef.current = [];
            coverQueueRef.current = [];
            coverQueuedRef.current.clear();
            coverAttemptedRef.current.clear();
            coverFailedRef.current.clear();
            setBooks([]);
            setProgressFile(emptyProgressFile());
            progressRef.current = emptyProgressFile();
            setReadingBook(null);
            setCoverBusyId('');
            setCoverUrls({});
            setError('');
            setOffline(false);
            setSyncWarning('');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status?.authorized]);

    const visibleBooks = useMemo(() => {
        const list = (books || []).map((book) => bookWithProgress(book, progressFile));
        const kw = keyword.trim().toLowerCase();
        const filtered = !kw ? list : list.filter((book) => {
            const haystack = `${book.title || ''} ${book.filename || ''}`.toLowerCase();
            return haystack.includes(kw);
        });
        return sortBooks(filtered, sort);
    }, [books, progressFile, keyword, sort]);

    const cachedCount = useMemo(
        () => (books || []).filter((book) => Number(book.cachedSize || 0) > 0).length,
        [books],
    );

    const openBook = (book) => {
        setMenuBookId('');
        setError('');
        const now = Date.now();
        const nextStatus = !book.status || book.status === 'unread' ? 'reading' : book.status;
        updateProgress(book.r2Key, {bookId: book.id, status: nextStatus, lastReadAt: now});
        setReadingBook({...book, status: nextStatus, lastReadAt: now});
    };

    const closeReader = () => {
        const closing = readingBook;
        setReadingBook(null);
        const status = closing ? progressRef.current.items[closing.r2Key]?.status : null;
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
        coverAttemptedRef.current.delete(key);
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
                await load();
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
                    <p className="muted books-header-desc">直接读取百度网盘 <code>{status.rootPath || '/apps/个人工作台'}/书籍</code> 与 <code>书籍/已读完</code> 目录，支持 EPUB 在线阅读与 PDF 分页阅读。</p>
                </div>
                <div className="books-header-actions">
                    <button className="btn" onClick={load} disabled={loading || uploading}>
                        {loading ? '刷新中…' : '刷新'}
                    </button>
                    <button className="btn primary" onClick={pickFiles} disabled={uploading}>
                        {uploading ? '上传中…' : '上传电子书'}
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
                    <span className="books-search-icon" aria-hidden="true">⌕</span>
                    <input
                        className="input"
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder="搜索书名"
                        aria-label="搜索书名"
                    />
                    {keyword ? (
                        <button className="books-search-clear" onClick={() => setKeyword('')} aria-label="清空搜索">×</button>
                    ) : null}
                </div>
                <div className="books-sort">
                    <label className="books-sort-label" htmlFor="books-sort-key">排序</label>
                    <select
                        id="books-sort-key"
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
                    <button
                        type="button"
                        className="books-sort-dir"
                        onClick={() => setSort((prev) => ({...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc'}))}
                        title={sort.dir === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                        aria-label={sort.dir === 'asc' ? '升序，点击切换为降序' : '降序，点击切换为升序'}
                    >
                        {sort.dir === 'asc' ? '↑' : '↓'}
                    </button>
                </div>
                <div className="books-summary muted small">
                    共 {books.length} 本 · 已缓存 {cachedCount} 本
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
                <div className="books-empty card">
                    <span className="spinner"/>
                    <div className="books-empty-title">正在加载书籍…</div>
                </div>
            ) : visibleBooks.length === 0 ? (
                <div className="books-empty card">
                    {keyword.trim() ? (
                        <>
                            <div className="books-empty-icon">⌕</div>
                            <div className="books-empty-title">没有找到匹配的书籍</div>
                            <div className="muted small">换个关键词试试，或清空搜索条件</div>
                            <button className="btn primary" onClick={() => setKeyword('')}>清空搜索</button>
                        </>
                    ) : (
                        <>
                            <div className="books-empty-icon">▤</div>
                            <div className="books-empty-title">书架还是空的</div>
                            <div className="muted small">上传 EPUB / PDF 电子书，支持一次多选或整本离线缓存</div>
                            <button className="btn primary" onClick={pickFiles} disabled={uploading}>
                                {uploading ? '上传中…' : '上传电子书'}
                            </button>
                        </>
                    )}
                </div>
            ) : (
                <div className="book-list card flush">
                    {visibleBooks.map((book) => {
                        const cached = Number(book.cachedSize || 0) > 0;
                        const stale = cached && !!book.cacheStale;
                        const downloading = busyBookId === book.id;
                        const menuOpen = menuBookId === book.id && !downloading;
                        const initial = Array.from(String(book.title || '书'))[0] || '书';
                        const format = String(book.format || 'epub').toLowerCase();
                        const coverUrl = coverUrls[coverKeyOf(book)] || '';
                        const extractingCover = coverBusyId === book.id;
                        return (
                            <div
                                key={book.id}
                                className="book-row"
                                role="button"
                                tabIndex={0}
                                onClick={() => openBook(book)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        openBook(book);
                                    }
                                }}
                            >
                                <div className={`book-cover book-cover-${format}${coverUrl ? ' has-cover' : ''}${extractingCover ? ' extracting' : ''}`}>
                                    {coverUrl ? (
                                        <img className="book-cover-img" src={coverUrl} alt="" draggable={false}/>
                                    ) : (
                                        <>
                                            <span>{initial}</span>
                                            <em>{format.toUpperCase()}</em>
                                        </>
                                    )}
                                    {extractingCover ? (
                                        <span className="book-cover-loading" aria-label="正在抽取封面">
                                            <span className="spinner small"/>
                                        </span>
                                    ) : null}
                                </div>
                                <div className="book-main">
                                    <div className="book-title-line">
                                        <span className="book-title">{book.title || '未命名书籍'}</span>
                                        <span className={`book-status book-status-${book.status || 'unread'}`}>
                                            {statusLabel(book.status)}
                                        </span>
                                    </div>
                                    <div className="book-meta">
                                        进度 {book.progress || 0}%
                                        <span className="book-meta-dot">·</span>
                                        {cached
                                            ? `${stale ? '有新版本' : '已缓存'} ${formatBytes(book.cachedSize)}`
                                            : '未缓存'}
                                        {book.lastReadAt ? (
                                            <>
                                                <span className="book-meta-dot">·</span>
                                                {formatRelativeTime(book.lastReadAt)}
                                            </>
                                        ) : null}
                                    </div>
                                    {format === 'pdf' ? <div className="book-format-hint muted small">PDF 文档</div> : null}
                                </div>
                                <div className="book-action" onClick={(e) => e.stopPropagation()}>
                                    {downloading ? (
                                        <div className="book-downloading" aria-label="正在缓存">
                                            <span className="spinner small"/>
                                            <span>缓存中</span>
                                        </div>
                                    ) : (
                                        <div className="book-action-buttons">
                                            {!cached ? (
                                                <button
                                                    className="book-action-btn"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="下载到本地"
                                                    aria-label="下载到本地"
                                                >
                                                    ↓
                                                </button>
                                            ) : stale ? (
                                                <button
                                                    className="book-action-btn"
                                                    onClick={() => downloadCache(book)}
                                                    disabled={!!busyBookId}
                                                    title="更新本地缓存"
                                                    aria-label="更新本地缓存"
                                                >
                                                    ↻
                                                </button>
                                            ) : null}
                                            <button
                                                className="book-action-btn"
                                                onClick={() => setMenuBookId(menuOpen ? '' : book.id)}
                                                title="更多操作"
                                                aria-label="更多操作"
                                            >
                                                ⋯
                                            </button>
                                        </div>
                                    )}
                                    {menuOpen ? (
                                        <div className="book-menu">
                                            {!cached ? (
                                                <button onClick={() => downloadCache(book)} disabled={!!busyBookId}>下载到本地</button>
                                            ) : stale ? (
                                                <button onClick={() => downloadCache(book)} disabled={!!busyBookId}>更新本地缓存</button>
                                            ) : (
                                                <button onClick={() => removeCache(book)} className="danger">删除本地缓存</button>
                                            )}
                                            <button onClick={() => extractCoverNow(book)} disabled={extractingCover}>
                                                {extractingCover ? '封面抽取中…' : (book.hasCover ? '重新抽取封面' : '抽取封面')}
                                            </button>
                                            {cached && !stale ? (
                                                <button onClick={() => markBookStatus(book, book.status === 'read' ? 'unread' : 'read')}>
                                                    {book.status === 'read' ? '标记未读' : '标记已读'}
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
        </div>
    );
}
