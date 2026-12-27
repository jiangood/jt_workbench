import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Slider from '@mui/material/Slider';
import Tooltip from '@mui/material/Tooltip';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import FormatSizeIcon from '@mui/icons-material/FormatSize';
import MenuIcon from '@mui/icons-material/Menu';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import PauseIconMUI from '@mui/icons-material/Pause';
import TuneOutlinedIcon from '@mui/icons-material/TuneOutlined';
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from '../pdfWorker.js?worker';
import {pdfPageTextFromItems} from '../pdfText.js';
import {api, errorText} from '../api.js';
import {ReaderSpeechMiniBar} from './SpeechPlayerUi.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {domToText, speechSupported, splitSpeechTextDetailed} from '../speech.js';
import {startBookSpeech, toggleSpeechPlayback, useSpeechPlayer} from '../speechPlayer.js';
import {
    DEFAULT_READER_PREFS,
    READER_FONT_FAMILIES,
    READER_LINE_HEIGHTS,
    READER_MARGINS,
    READER_PREFS_CACHE,
    marginOf,
    normalizeReaderPrefs,
    themeByKey,
} from '../books.js';

// Readest-like kernel for EPUB: foliate-js (MIT, same engine lineage as Readest).
import { makeBook } from '../vendor/foliate-js/view.js';
import { Overlayer } from '../vendor/foliate-js/overlayer.js';

pdfjsLib.GlobalWorkerOptions.workerPort = new PdfWorker();

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}
function safeProgress(n) {
    const value = Number(n);
    if (!Number.isFinite(value)) return 0;
    return clamp(Math.round(value), 0, 100);
}
function readerPortalTarget() {
    return document.getElementById('jt-reader-root') || document.body;
}
function normalizeHref(href) {
    return String(href || '').split('#')[0].split('?')[0].replace(/^\.\//, '');
}
function flattenToc(items, depth = 0, out = []) {
    for (const item of items || []) {
        const label = String(item?.label || '').replace(/\s+/g, ' ').trim();
        const href = String(item?.href || '').trim();
        if (label && href) out.push({label, href, depth});
        if (Array.isArray(item?.subitems) && item.subitems.length) flattenToc(item.subitems, Math.min(4, depth + 1), out);
    }
    return out;
}
function themeStyle(theme) {
    return {
        '--reader-bg': theme.bg,
        '--reader-fg': theme.fg,
        '--reader-sub': theme.sub,
        '--reader-border': theme.border,
        '--reader-panel': theme.panel,
        '--reader-accent': theme.accent || '#1f6f54',
        '--reader-accent-soft': theme.accentSoft || 'rgba(31, 111, 84, 0.16)',
    };
}
function pdfStageWidthFor(width) {
    const available = Math.max(240, Number(width) || 800);
    const desktop = typeof window !== 'undefined' && (window.innerWidth || 0) > 760;
    const gutter = desktop ? 48 : 16;
    const maxWidth = desktop ? 980 : 1200;
    return Math.max(240, Math.min(maxWidth, available - gutter));
}

function ReaderLoading({text}) {
    return (
        <div className="reader-state">
            <CircularProgress size={28} thickness={4} />
            <span>{text || '加载中...'}</span>
        </div>
    );
}

function ReaderError({error, onRetry, onClose}) {
    return (
        <div className="reader-state reader-error">
            <div className="reader-error-icon">!</div>
            <div>{error || '打开书籍失败'}</div>
            <div className="reader-state-actions">
                <Button variant="outlined" size="small" onClick={onRetry}>重试</Button>
                <Button variant="contained" size="small" onClick={onClose}>返回书架</Button>
            </div>
        </div>
    );
}

function AppearancePanel({prefs, onChange, onClose}) {
    const set = (patch) => onChange({...prefs, ...patch});
    return (
        <div className="reader-appearance">
            <div className="reader-appearance-header">
                <div className="reader-appearance-title">外观</div>
                <Button size="small" color="inherit" onClick={onClose}>完成</Button>
            </div>

            <div className="reader-setting-group">
                <div className="reader-setting-label">字号 <span className="reader-setting-value">{prefs.fontSize}px</span></div>
                <div className="reader-font-size-row">
                    <IconButton size="small" onClick={() => set({fontSize: clamp((prefs.fontSize || 21) - 1, 14, 32)})} aria-label="减小字号">
                        <span style={{fontSize: 14, fontWeight: 700}}>A-</span>
                    </IconButton>
                    <Slider
                        size="small"
                        min={14}
                        max={32}
                        step={1}
                        value={prefs.fontSize || 21}
                        onChange={(_, v) => set({fontSize: v})}
                        aria-label="字号"
                    />
                    <IconButton size="small" onClick={() => set({fontSize: clamp((prefs.fontSize || 21) + 1, 14, 32)})} aria-label="增大字号">
                        <span style={{fontSize: 18, fontWeight: 700}}>A+</span>
                    </IconButton>
                </div>
            </div>

            <div className="reader-setting-group">
                <div className="reader-setting-label">字体</div>
                <div className="reader-choice-row">
                    {READER_FONT_FAMILIES.map((f) => (
                        <button key={f.key} type="button"
                            className={`reader-choice ${prefs.family === f.key ? 'active' : ''}`}
                            onClick={() => set({family: f.key})}>{f.label}</button>
                    ))}
                </div>
            </div>

            <div className="reader-setting-group">
                <div className="reader-setting-label">行距</div>
                <div className="reader-choice-row">
                    {READER_LINE_HEIGHTS.map((l) => (
                        <button key={l.value} type="button"
                            className={`reader-choice ${Math.abs((prefs.lineHeight || 1.75) - l.value) < 0.01 ? 'active' : ''}`}
                            onClick={() => set({lineHeight: l.value})}>{l.label}</button>
                    ))}
                </div>
            </div>

            <div className="reader-setting-group">
                <div className="reader-setting-label">页边距</div>
                <div className="reader-choice-row">
                    {READER_MARGINS.map((m) => (
                        <button key={m.key} type="button"
                            className={`reader-choice ${prefs.margin === m.key ? 'active' : ''}`}
                            onClick={() => set({margin: m.key})}>{m.label}</button>
                    ))}
                </div>
            </div>

            <div className="reader-setting-group">
                <div className="reader-setting-label">版式</div>
                <div className="reader-choice-row">
                    <button type="button" className={`reader-choice ${prefs.flow !== 'scrolled' ? 'active' : ''}`}
                        onClick={() => set({flow: 'paginated'})}>分页</button>
                    <button type="button" className={`reader-choice ${prefs.flow === 'scrolled' ? 'active' : ''}`}
                        onClick={() => set({flow: 'scrolled'})}>滚动</button>
                </div>
            </div>

            <div className="reader-setting-actions">
                <Button size="small" color="inherit" onClick={() => onChange({...DEFAULT_READER_PREFS, flow: prefs.flow || 'paginated'})}>恢复默认</Button>
            </div>
        </div>
    );
}

export default function BookReader({book, onProgress, onClose, onCacheUpdated}) {
    const theme = themeByKey();
    const portalTarget = useMemo(() => readerPortalTarget(), []);

    const [prefs, setPrefs] = useState(() => {
        try {
            const raw = localStorage.getItem(READER_PREFS_CACHE);
            const base = raw ? normalizeReaderPrefs(JSON.parse(raw)) : DEFAULT_READER_PREFS;
            // flow is a local UI pref (not in normalizeReaderPrefs legacy); default paginated like Readest
            const flow = raw ? (JSON.parse(raw)?.flow === 'scrolled' ? 'scrolled' : 'paginated') : 'paginated';
            return {...base, flow};
        } catch {
            return {...DEFAULT_READER_PREFS, flow: 'paginated'};
        }
    });
    const prefsRef = useRef(prefs);
    useEffect(() => { prefsRef.current = prefs; }, [prefs]);
    const persistPrefs = useCallback((next) => {
        const normalized = {...normalizeReaderPrefs(next), flow: next?.flow === 'scrolled' ? 'scrolled' : 'paginated'};
        setPrefs(normalized);
        try { localStorage.setItem(READER_PREFS_CACHE, JSON.stringify(normalized)); } catch { /* ignore */ }
    }, []);

    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [reloadKey, setReloadKey] = useState(0);
    const [title, setTitle] = useState(book?.title || '阅读');
    const [toc, setToc] = useState([]);
    const [tocOpen, setTocOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [progress, setProgress] = useState(safeProgress(book?.progress));
    const [locationLabel, setLocationLabel] = useState('');
    const [busySpeech, setBusySpeech] = useState(false);
    const [activeTocHref, setActiveTocHref] = useState('');

    const viewRef = useRef(null); // foliate-view element
    const epubBookRef = useRef(null);
    const pdfDocRef = useRef(null);
    const pdfScrollRef = useRef(null);
    const pdfCanvasHostRef = useRef(null);
    const lastLocationRef = useRef(null);
    const progressRef = useRef(safeProgress(book?.progress));
    const mountedRef = useRef(true);
    const speech = useSpeechPlayer();
    const speechSupportedFlag = useMemo(() => speechSupported(), []);

    useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
    useEffect(() => { progressRef.current = progress; }, [progress]);

    const isEpub = String(book?.format || '').toLowerCase() === 'epub';
    const isPdf = String(book?.format || '').toLowerCase() === 'pdf';

    // Report progress to parent (debounced by caller/store)
    const reportProgress = useCallback((patch) => {
        if (!onProgress) return;
        onProgress({bookId: book?.id, r2Key: book?.r2Key, ...patch});
    }, [onProgress, book?.id, book?.r2Key]);

    // --- EPUB (foliate-js kernel) ---
    const applyEpubStyles = useCallback(() => {
        const view = viewRef.current;
        const p = prefsRef.current;
        const t = themeByKey();
        if (!view?.renderer) return;
        const margin = marginOf(p.margin);
        const family = p.family === 'serif'
            ? '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", Georgia, serif'
            : '"Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", system-ui, -apple-system, sans-serif';
        // Readest-like layout attributes
        view.renderer.setAttribute('flow', p.flow === 'scrolled' ? 'scrolled' : 'paginated');
        view.renderer.setAttribute('gap', `${Math.max(3, Math.round(margin * 0.8))}%`);
        view.renderer.setAttribute('margin', `${margin}px`);
        view.renderer.setAttribute('max-inline-size', '720px');
        view.renderer.setAttribute('max-block-size', '100%');
        view.renderer.setStyles?.(`
            @namespace epub "http://www.idpf.org/2007/ops";
            html { color-scheme: ${t.key === 'night' ? 'dark' : 'light'}; }
            body, html {
                background: ${t.bg} !important;
                color: ${t.fg} !important;
            }
            body {
                font-family: ${family} !important;
                font-size: ${Number(p.fontSize) || 21}px !important;
                line-height: ${Number(p.lineHeight) || 1.75} !important;
            }
            p { margin: 0 0 0.85em !important; }
            a, a * { color: ${t.link || '#1f6f54'} !important; }
            img, svg, image, video { max-width: 100% !important; height: auto !important; }
            blockquote { border-left: 3px solid ${t.sub} !important; color: ${t.sub} !important; padding-left: .9em; }
            pre, code { background: ${t.panel} !important; border-radius: 6px; }
            ::selection { background: ${t.accentSoft || 'rgba(31,111,84,.2)'}; }
        `);
    }, []);

    useEffect(() => {
        if (!isEpub) return;
        applyEpubStyles();
    }, [isEpub, prefs, applyEpubStyles]);

    useEffect(() => {
        if (!isEpub) return;
        let cancelled = false;
        let view = null;
        async function openEpub() {
            setLoading(true);
            setError('');
            try {
                const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
                if (cancelled) return;
                const name = book.name || `${book.title || 'book'}.epub`;
                const file = new File([bytes], name, {type: 'application/epub+zip'});
                const bookObj = await makeBook(file);
                if (cancelled) return;
                epubBookRef.current = bookObj;

                const metaTitle = bookObj?.metadata?.title;
                if (metaTitle && mountedRef.current) setTitle(String(metaTitle));
                const tocItems = flattenToc(bookObj?.toc || []);
                if (mountedRef.current) setToc(tocItems);

                view = viewRef.current;
                if (!view) throw new Error('阅读器初始化失败');
                // Clean previous listeners by replacing handlers via on* props pattern is not available;
                // use addEventListener with abort
                view._jtAbort?.abort?.();
                const ac = new AbortController();
                view._jtAbort = ac;

                view.addEventListener('relocate', (e) => {
                    if (cancelled) return;
                    const d = e.detail || {};
                    lastLocationRef.current = d;
                    const frac = typeof d.fraction === 'number' ? d.fraction : null;
                    const pct = frac != null ? safeProgress(frac * 100) : null;
                    const chapter = d.tocItem?.label ? String(d.tocItem.label).trim() : '';
                    const tocHref = d.tocItem?.href ? String(d.tocItem.href) : (d.section?.href ? String(d.section.href) : '');
                    if (tocHref) setActiveTocHref(normalizeHref(tocHref));
                    if (pct != null) {
                        setProgress(pct);
                        setLocationLabel(chapter);
                        reportProgress({
                            progress: pct,
                            cfi: d.cfi || null,
                            readChapter: chapter || null,
                            location: d.cfi || null,
                        });
                    } else if (chapter) {
                        setLocationLabel(chapter);
                    }
                }, {signal: ac.signal});

                view.addEventListener('load', () => {
                    if (cancelled) return;
                    applyEpubStyles();
                }, {signal: ac.signal});

                await view.open(bookObj);
                if (cancelled) return;
                applyEpubStyles();

                const last = book?.cfi || book?.location || null;
                if (last) {
                    try { await view.init({lastLocation: last}); }
                    catch { await view.init({showTextStart: true}); }
                } else if (typeof book?.progress === 'number' && book.progress > 0 && book.progress < 100) {
                    try { await view.goToFraction(book.progress / 100); }
                    catch { await view.init({showTextStart: true}); }
                } else {
                    await view.init({showTextStart: true});
                }
                if (!cancelled) setLoading(false);
            } catch (err) {
                if (!cancelled) {
                    setError(errorText(err));
                    setLoading(false);
                }
            }
        }
        openEpub();
        return () => {
            cancelled = true;
            try { viewRef.current?._jtAbort?.abort?.(); } catch {}
            try { viewRef.current?.close?.(); } catch {}
        };
    }, [isEpub, book?.id, book?.version, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

    // EPUB navigation
    const epubPrev = useCallback(() => { try { viewRef.current?.prev?.(); } catch {} }, []);
    const epubNext = useCallback(() => { try { viewRef.current?.next?.(); } catch {} }, []);
    const epubGoTo = useCallback(async (href) => {
        if (!href) return;
        try { await viewRef.current?.goTo?.(href); setTocOpen(false); } catch {}
    }, []);
    const epubGoToFraction = useCallback((frac) => {
        try { viewRef.current?.goToFraction?.(clamp(frac, 0, 1)); } catch {}
    }, []);

    // --- PDF (pdf.js kernel, same as Readest uses) ---
    const [pdfNumPages, setPdfNumPages] = useState(0);
    const [pdfPage, setPdfPage] = useState(1);
    const pdfPagesRef = useRef([]); // {page, canvas}

    useEffect(() => {
        if (!isPdf) return;
        let cancelled = false;
        let loadingTask = null;
        async function openPdf() {
            setLoading(true);
            setError('');
            setPdfNumPages(0);
            setPdfPage(1);
            try {
                const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
                if (cancelled) return;
                loadingTask = pdfjsLib.getDocument({data: bytes.slice ? bytes.slice(0) : bytes});
                const doc = await loadingTask.promise;
                if (cancelled) { try { doc.destroy(); } catch {} return; }
                pdfDocRef.current = doc;
                setPdfNumPages(doc.numPages);
                if (book?.title) setTitle(book.title);
                // build toc from outline
                try {
                    const outline = await doc.getOutline();
                    const items = [];
                    const walk = async (nodes, depth = 0) => {
                        for (const n of (nodes || [])) {
                            let href = '';
                            try {
                                const dest = typeof n.dest === 'string' ? await doc.getDestination(n.dest) : n.dest;
                                if (Array.isArray(dest) && dest[0]) {
                                    const idx = await doc.getPageIndex(dest[0]);
                                    href = `#page=${idx + 1}`;
                                }
                            } catch {}
                            if (n.title) items.push({label: String(n.title).trim(), href, depth});
                            if (n.items?.length) await walk(n.items, Math.min(4, depth + 1));
                        }
                    };
                    await walk(outline || [], 0);
                    if (!cancelled) setToc(items);
                } catch { /* no outline */ }

                // initial page
                const initial = Math.max(1, Math.min(doc.numPages, Math.round(((Number(book?.progress) || 0) / 100) * doc.numPages) || 1));
                setPdfPage(initial);
                if (!cancelled) setLoading(false);
                // render after state settles
                requestAnimationFrame(() => { if (!cancelled) renderPdfPagesRef.current?.(doc, initial); });
            } catch (err) {
                if (!cancelled) { setError(errorText(err)); setLoading(false); }
            }
        }
        openPdf();
        return () => {
            cancelled = true;
            try { loadingTask?.destroy?.(); } catch {}
            try { pdfDocRef.current?.destroy?.(); } catch {}
            pdfDocRef.current = null;
        };
    }, [isPdf, book?.id, book?.version, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

    const renderPdfPagesRef = useRef(null);
    const renderPdfPages = useCallback(async (doc, aroundPage) => {
        const host = pdfCanvasHostRef.current;
        if (!host || !doc) return;
        host.innerHTML = '';
        pdfPagesRef.current = [];
        const width = pdfStageWidthFor(host.clientWidth || 800);
        // Render pages in a window for performance (around current page) but also allow scroll
        const total = doc.numPages;
        const start = Math.max(1, (aroundPage || 1) - 2);
        const end = Math.min(total, (aroundPage || 1) + 8);
        for (let i = start; i <= end; i++) {
            if (!mountedRef.current || pdfDocRef.current !== doc) return;
            try {
                const page = await doc.getPage(i);
                const base = page.getViewport({scale: 1});
                const scale = width / base.width;
                const viewport = page.getViewport({scale});
                const wrap = document.createElement('div');
                wrap.className = 'pdf-page-wrap';
                wrap.dataset.page = String(i);
                wrap.style.width = `${viewport.width}px`;
                wrap.style.height = `${viewport.height}px`;
                const canvas = document.createElement('canvas');
                canvas.width = Math.floor(viewport.width * (window.devicePixelRatio || 1));
                canvas.height = Math.floor(viewport.height * (window.devicePixelRatio || 1));
                canvas.style.width = `${viewport.width}px`;
                canvas.style.height = `${viewport.height}px`;
                const ctx = canvas.getContext('2d');
                ctx.scale(window.devicePixelRatio || 1, window.devicePixelRatio || 1);
                wrap.appendChild(canvas);
                host.appendChild(wrap);
                pdfPagesRef.current.push({page: i, el: wrap});
                await page.render({canvasContext: ctx, viewport}).promise;
            } catch {
                /* skip broken page */
            }
        }
        // scroll to target page
        const target = host.querySelector(`[data-page="${aroundPage}"]`);
        if (target) target.scrollIntoView({block: 'start'});
    }, []);
    renderPdfPagesRef.current = renderPdfPages;

    const pdfGoToPage = useCallback((pageNum) => {
        const doc = pdfDocRef.current;
        if (!doc) return;
        const p = clamp(Math.round(pageNum), 1, doc.numPages || 1);
        setPdfPage(p);
        const host = pdfCanvasHostRef.current;
        const existing = host?.querySelector(`[data-page="${p}"]`);
        if (existing) { existing.scrollIntoView({behavior: 'smooth', block: 'start'}); return; }
        renderPdfPages(doc, p);
    }, [renderPdfPages]);

    // Update PDF progress on scroll
    useEffect(() => {
        if (!isPdf) return;
        const host = pdfCanvasHostRef.current;
        if (!host) return;
        let raf = 0;
        const onScroll = () => {
            if (raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                const wraps = Array.from(host.querySelectorAll('[data-page]'));
                if (!wraps.length) return;
                const hostRect = host.getBoundingClientRect();
                const mid = hostRect.top + hostRect.height * 0.3;
                let current = Number(wraps[0].dataset.page) || 1;
                for (const w of wraps) {
                    const r = w.getBoundingClientRect();
                    if (r.top <= mid && r.bottom >= mid) { current = Number(w.dataset.page) || current; break; }
                    if (r.top < mid) current = Number(w.dataset.page) || current;
                }
                const total = pdfDocRef.current?.numPages || pdfNumPages || 1;
                setPdfPage(current);
                const pct = safeProgress((current / Math.max(1, total)) * 100);
                setProgress(pct);
                reportProgress({progress: pct, cfi: `#page=${current}`, readChapter: `第 ${current} 页`, location: `#page=${current}`});
            });
        };
        host.addEventListener('scroll', onScroll, {passive: true});
        return () => { host.removeEventListener('scroll', onScroll); if (raf) cancelAnimationFrame(raf); };
    }, [isPdf, pdfNumPages, loading, reportProgress]);

    // When settings open on PDF, re-render to apply width? width is responsive; no-op.
    useEffect(() => {
        if (!isPdf || !pdfDocRef.current || loading) return;
        // rerender on resize
        const host = pdfCanvasHostRef.current;
        if (!host) return;
        let t = 0;
        const ro = new ResizeObserver(() => {
            clearTimeout(t);
            t = setTimeout(() => { if (pdfDocRef.current) renderPdfPages(pdfDocRef.current, pdfPage); }, 250);
        });
        ro.observe(host);
        return () => { clearTimeout(t); ro.disconnect(); };
    }, [isPdf, loading, pdfPage, renderPdfPages]);

    // --- TTS (system TTS per project rule) ---
    const ttsActive = !!speech.book && speech.status !== 'idle';
    const ttsForThisBook = ttsActive && speech.book?.id === book?.id;

    const handleToggleSpeech = useCallback(async () => {
        if (ttsForThisBook) {
            toggleSpeechPlayback();
            return;
        }
        if (busySpeech) return;
        setBusySpeech(true);
        try {
            // startBookSpeech loads/parses the book itself (epub/pdf) and uses system TTS.
            const opts = {};
            if (isEpub && lastLocationRef.current?.cfi) opts.readCfi = lastLocationRef.current.cfi;
            if (isPdf && pdfPage > 0) opts.startIndex = Math.max(0, pdfPage - 1);
            await startBookSpeech({...book, title: title || book?.title || '书籍'}, opts);
        } catch (e) {
            console.warn('TTS start failed', e);
        } finally {
            setBusySpeech(false);
        }
    }, [ttsForThisBook, busySpeech, isEpub, isPdf, book, title, pdfPage]);

    // Rough follow-along: when system TTS advances chapters, keep reader near current chapter/page.
    useEffect(() => {
        if (!ttsForThisBook) return;
        if (speech.status !== 'speaking' && speech.status !== 'loading') return;
        const idx = Number(speech.chapterIndex);
        if (!Number.isFinite(idx) || idx < 0) return;
        if (isEpub) {
            const sec = epubBookRef.current?.sections?.[idx];
            const href = sec?.href || sec?.id;
            if (href) {
                try { viewRef.current?.goTo?.(href); } catch { /* ignore */ }
            }
        } else if (isPdf) {
            // speech chapterIndex is page index for PDF sessions
            pdfGoToPage(idx + 1);
        }
    }, [ttsForThisBook, speech.status, speech.chapterIndex, isEpub, isPdf, pdfGoToPage]);

    // EPUB TTS highlight: best-effort sentence/chunk highlight in foliate view.
    const clearTtsHighlight = useCallback(() => {
        const view = viewRef.current;
        const contents = view?.renderer?.getContents?.() || [];
        for (const item of contents) {
            try { item?.overlayer?.remove?.('__tts__'); } catch { /* ignore */ }
        }
    }, []);

    useEffect(() => {
        if (!isEpub || !ttsForThisBook) {
            clearTtsHighlight();
            return;
        }
        const view = viewRef.current;
        const idx = Number(speech.chapterIndex);
        const chunkText = String(speech.text || '').trim();
        if (!view?.renderer || !Number.isFinite(idx) || idx < 0 || !chunkText) {
            clearTtsHighlight();
            return;
        }

        let cancelled = false;
        const timer = setTimeout(() => {
            if (cancelled) return;
            try {
                const contents = view.renderer.getContents?.() || [];
                const content = contents.find((c) => c.index === idx) || contents[0];
                const doc = content?.doc;
                const overlayer = content?.overlayer;
                if (!doc || !overlayer) return;

                // Build text-node map.
                const walker = doc.createTreeWalker(doc.body || doc.documentElement, NodeFilter.SHOW_TEXT);
                const nodes = [];
                let full = '';
                while (walker.nextNode()) {
                    const node = walker.currentNode;
                    const value = String(node.nodeValue || '');
                    if (!value) continue;
                    const start = full.length;
                    full += value;
                    nodes.push({node, start, end: full.length});
                }
                if (!full || !nodes.length) { clearTtsHighlight(); return; }

                // Normalize for matching (collapse whitespace).
                const normFull = full.replace(/\s+/g, ' ');
                const normNeedle = chunkText.replace(/\s+/g, ' ').trim();
                if (!normNeedle) { clearTtsHighlight(); return; }

                // Estimate start position by chunk index ratio.
                const total = Math.max(1, Number(speech.chunkCount) || 1);
                const chunkIdx = clamp(Number(speech.chunkIndex) || 0, 0, total - 1);
                const approx = Math.floor((chunkIdx / total) * normFull.length);

                let pos = -1;
                // Search near approx first, then global.
                const windowStart = Math.max(0, approx - 400);
                pos = normFull.indexOf(normNeedle, windowStart);
                if (pos < 0 || pos > approx + Math.max(800, normNeedle.length * 4)) {
                    const globalPos = normFull.indexOf(normNeedle);
                    if (globalPos >= 0) pos = globalPos;
                }
                if (pos < 0) {
                    // try shorter prefix
                    const shortNeedle = normNeedle.slice(0, Math.min(24, normNeedle.length)).trim();
                    if (shortNeedle.length >= 6) {
                        pos = normFull.indexOf(shortNeedle, windowStart);
                        if (pos < 0) pos = normFull.indexOf(shortNeedle);
                    }
                }
                if (pos < 0) { clearTtsHighlight(); return; }

                // Map normalized pos back to original string pos (approx by counting chars).
                const mapNormToOrig = (target) => {
                    let ni = 0;
                    let oi = 0;
                    while (oi < full.length && ni < target) {
                        const ch = full[oi];
                        const isWs = /\s/.test(ch);
                        if (isWs) {
                            // skip collapsed whitespace in original
                            oi++;
                            while (oi < full.length && /\s/.test(full[oi])) oi++;
                            ni++; // one space in normalized
                        } else {
                            oi++;
                            ni++;
                        }
                    }
                    return oi;
                };
                const origStart = clamp(mapNormToOrig(pos), 0, full.length);
                const origEnd = clamp(mapNormToOrig(pos + normNeedle.length), origStart + 1, full.length);

                const findNodePos = (offset) => {
                    for (const n of nodes) {
                        if (offset >= n.start && offset < n.end) return {node: n.node, offset: offset - n.start};
                        if (offset === n.end) return {node: n.node, offset: n.node.nodeValue.length};
                    }
                    const last = nodes[nodes.length - 1];
                    return {node: last.node, offset: last.node.nodeValue.length};
                };
                const s = findNodePos(origStart);
                const e = findNodePos(origEnd);
                const range = doc.createRange();
                range.setStart(s.node, s.offset);
                range.setEnd(e.node, e.offset);

                clearTtsHighlight();
                overlayer.add('__tts__', range, Overlayer?.highlight ? Overlayer.highlight : ((rects) => {
                    const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
                    g.setAttribute('fill', 'rgba(255, 235, 59, 0.35)');
                    for (const {left, top, width, height} of rects) {
                        const el = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
                        el.setAttribute('x', left);
                        el.setAttribute('y', top);
                        el.setAttribute('width', width);
                        el.setAttribute('height', height);
                        g.append(el);
                    }
                    return g;
                }), {color: 'rgba(255, 220, 80, 0.35)'});
            } catch {
                /* ignore highlight errors */
            }
        }, 120);

        return () => { cancelled = true; clearTimeout(timer); };
    }, [isEpub, ttsForThisBook, speech.chapterIndex, speech.chunkIndex, speech.text, speech.chunkCount, clearTtsHighlight]);

    // --- UI handlers ---
    const onCloseReader = useCallback(() => {
        // persist final progress
        const p = progressRef.current;
        reportProgress({progress: p, status: p >= 100 ? 'read' : (p > 0 ? 'reading' : 'unread')});
        onClose?.();
    }, [onClose, reportProgress]);

    useAndroidBack(() => {
        if (settingsOpen) { setSettingsOpen(false); return true; }
        if (tocOpen) { setTocOpen(false); return true; }
        onCloseReader();
        return true;
    }, true);

    const goPrev = useCallback(() => {
        if (isEpub) return epubPrev();
        if (isPdf) return pdfGoToPage((pdfPage || 1) - 1);
    }, [isEpub, isPdf, epubPrev, pdfGoToPage, pdfPage]);

    const goNext = useCallback(() => {
        if (isEpub) return epubNext();
        if (isPdf) return pdfGoToPage((pdfPage || 1) + 1);
    }, [isEpub, isPdf, epubNext, pdfGoToPage, pdfPage]);

    const onProgressSlider = useCallback((_, value) => {
        const pct = clamp(Number(value) || 0, 0, 100);
        setProgress(pct);
        if (isEpub) epubGoToFraction(pct / 100);
        else if (isPdf && pdfDocRef.current) {
            const page = Math.max(1, Math.round((pct / 100) * pdfDocRef.current.numPages));
            pdfGoToPage(page);
        }
    }, [isEpub, isPdf, epubGoToFraction, pdfGoToPage]);

    // Keyboard navigation (Readest-like)
    useEffect(() => {
        const onKeyDown = (e) => {
            if (settingsOpen || tocOpen) return;
            const tag = (e.target?.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
            if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); goPrev(); }
            else if (e.key === 'ArrowRight' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) { e.preventDefault(); goNext(); }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [goPrev, goNext, settingsOpen, tocOpen]);

    const progressLabel = isPdf && pdfNumPages
        ? `${pdfPage} / ${pdfNumPages}`
        : `${progress}%`;

    const flow = prefs.flow || 'paginated';

    const content = (
        <div className="reader-shell reader-shell-readest" style={themeStyle(theme)} data-flow={isEpub ? flow : 'scrolled'}>
            {/* Top bar - Readest-like */}
            <header className="reader-topbar rd-topbar">
                <div className="rd-topbar-left">
                    <Tooltip title="返回">
                        <IconButton size="small" onClick={onCloseReader} aria-label="返回书架" className="rd-icon-btn">
                            <ArrowBackIcon fontSize="small" />
                        </IconButton>
                    </Tooltip>
                    <div className="rd-book-title" title={title}>{title}</div>
                </div>
                <div className="rd-topbar-right">
                    {speechSupportedFlag ? (
                        <Tooltip title={ttsForThisBook ? (speech.status === 'paused' ? '继续朗读' : '暂停朗读') : '听书'}>
                            <IconButton size="small" onClick={handleToggleSpeech} aria-label="听书" className={`rd-icon-btn ${ttsForThisBook ? 'active' : ''}`} disabled={busySpeech}>
                                {ttsForThisBook && speech.status !== 'paused' ? <PauseIconMUI fontSize="small" /> : <PlayArrowIcon fontSize="small" />}
                            </IconButton>
                        </Tooltip>
                    ) : null}
                    <Tooltip title="目录">
                        <IconButton size="small" onClick={() => setTocOpen(v => !v)} aria-label="目录" className={`rd-icon-btn ${tocOpen ? 'active' : ''}`}>
                            <MenuIcon fontSize="small" />
                        </IconButton>
                    </Tooltip>
                    <Tooltip title="外观">
                        <IconButton size="small" onClick={() => setSettingsOpen(v => !v)} aria-label="外观" className={`rd-icon-btn ${settingsOpen ? 'active' : ''}`}>
                            <FormatSizeIcon fontSize="small" />
                        </IconButton>
                    </Tooltip>
                </div>
            </header>

            {/* TTS mini bar */}
            <ReaderSpeechMiniBar theme={theme} />

            {/* Main reading area */}
            <div className="rd-main">
                {/* TOC drawer (left) */}
                <Drawer
                    open={tocOpen}
                    onClose={() => setTocOpen(false)}
                    anchor="left"
                    PaperProps={{className: 'rd-drawer-paper', style: themeStyle(theme)}}
                    ModalProps={{keepMounted: true}}
                >
                    <div className="rd-drawer-header">
                        <div className="rd-drawer-title">目录</div>
                        <div className="rd-drawer-sub">{book?.title || ''}</div>
                    </div>
                    <div className="rd-toc-list">
                        {toc.length === 0 ? (
                            <div className="rd-empty">暂无目录</div>
                        ) : (
                            <List dense disablePadding>
                                {toc.map((item, idx) => {
                                    const itemHref = normalizeHref(item.href);
                                    const active = activeTocHref && itemHref && activeTocHref === itemHref;
                                    return (
                                    <ListItemButton
                                        key={`${item.href}-${idx}`}
                                        selected={!!active}
                                        onClick={() => {
                                            if (isEpub) epubGoTo(item.href);
                                            else if (isPdf) {
                                                const m = item.href?.match(/#page=(\d+)/);
                                                if (m) { pdfGoToPage(Number(m[1])); setTocOpen(false); }
                                            }
                                        }}
                                        sx={{pl: 2 + (item.depth || 0) * 2}}
                                        className={`rd-toc-item ${active ? 'active' : ''}`}
                                    >
                                        <ListItemText
                                            primary={item.label}
                                            primaryTypographyProps={{fontSize: 14, lineHeight: 1.5, noWrap: false}}
                                        />
                                    </ListItemButton>
                                    );
                                })}
                            </List>
                        )}
                    </div>
                </Drawer>

                {/* Reader content */}
                <div className="rd-content">
                    {loading ? <ReaderLoading text="正在打开书籍…" /> : null}
                    {!loading && error ? <ReaderError error={error} onRetry={() => setReloadKey(k => k + 1)} onClose={onCloseReader} /> : null}

                    {!error ? (
                        <div className={`rd-view-wrap ${loading ? 'is-loading' : ''}`}>
                            {isEpub ? (
                                <foliate-view
                                    ref={viewRef}
                                    className="rd-foliate-view"
                                    style={{width: '100%', height: '100%', display: loading ? 'none' : 'block'}}
                                />
                            ) : null}
                            {isPdf ? (
                                <div className="rd-pdf-scroll" ref={pdfCanvasHostRef} style={{display: loading ? 'none' : 'block'}} />
                            ) : null}
                            {!isEpub && !isPdf && !loading ? (
                                <div className="reader-state reader-error"><div>不支持的格式：{String(book?.format || '')}</div></div>
                            ) : null}
                        </div>
                    ) : null}
                </div>

                {/* Settings drawer (right) */}
                <Drawer
                    open={settingsOpen}
                    onClose={() => setSettingsOpen(false)}
                    anchor="right"
                    PaperProps={{className: 'rd-drawer-paper rd-settings-paper', style: themeStyle(theme)}}
                    ModalProps={{keepMounted: true}}
                >
                    <AppearancePanel prefs={prefs} onChange={persistPrefs} onClose={() => setSettingsOpen(false)} />
                </Drawer>
            </div>

            {/* Bottom bar - Readest-like */}
            <footer className="rd-bottombar">
                <div className="rd-nav-btns">
                    <Tooltip title="上一页">
                        <span><IconButton size="small" onClick={goPrev} className="rd-icon-btn" aria-label="上一页" disabled={loading || !!error}>
                            <ChevronLeftIcon />
                        </IconButton></span>
                    </Tooltip>
                    <Tooltip title="下一页">
                        <span><IconButton size="small" onClick={goNext} className="rd-icon-btn" aria-label="下一页" disabled={loading || !!error}>
                            <ChevronRightIcon />
                        </IconButton></span>
                    </Tooltip>
                </div>
                <div className="rd-progress-wrap">
                    <Slider
                        size="small"
                        min={0}
                        max={100}
                        value={clamp(progress, 0, 100)}
                        onChange={onProgressSlider}
                        aria-label="阅读进度"
                        className="rd-progress-slider"
                        disabled={loading || !!error}
                    />
                </div>
                <div className="rd-progress-label">
                    <span className="rd-progress-pct">{progress}%</span>
                    <span className="rd-progress-loc">{isPdf ? progressLabel : (locationLabel || (isEpub ? '' : progressLabel))}</span>
                </div>
            </footer>
        </div>
    );

    return createPortal(content, portalTarget);
}
