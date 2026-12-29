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
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from '../pdfWorker.js?worker';
import {api, errorText} from '../api.js';
import {ReaderSpeechMiniBar} from './SpeechPlayerUi.jsx';
import {createPdfStage} from '../pdfStage.js';
import {useAndroidBack} from '../useAndroidBack.js';
import {domRangeForTextOffsets, speechChunksForDom, speechSupported} from '../speech.js';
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

const epubSpeechChunkCache = new WeakMap();
function epubDocumentRoot(doc) {
    return doc?.body || doc?.documentElement || null;
}
function epubSpeechChunks(doc, title) {
    const root = epubDocumentRoot(doc);
    if (!root) return [];
    const cached = epubSpeechChunkCache.get(root);
    if (cached && cached.title === (title || '')) return cached.chunks;
    const chunks = speechChunksForDom(root, title || '');
    epubSpeechChunkCache.set(root, {title: title || '', chunks});
    return chunks;
}
/** 旧书封面常带 preserveAspectRatio="none"，在受限版心里会被拉扁，改为等比缩放 */
function fixCoverAspect(doc) {
    try {
        const body = doc?.body;
        const svg = body?.querySelector('svg');
        if (!svg?.getAttribute('viewBox')) return;
        if (String(body.textContent || '').trim()) return;
        if (doc.querySelectorAll('img, svg, table, p, h1, h2, h3').length !== 1) return;
        if (String(svg.getAttribute('preserveAspectRatio') || '').trim().toLowerCase() !== 'none') return;
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    } catch {
        /* 结构异常：保持原书样式 */
    }
}
function gapPercentFor(marginKey) {
    if (marginKey === 'narrow') return 4;
    if (marginKey === 'wide') return 8;
    return 6;
}
/** 没有内容路径的 CFI 只定位到章节开头，进度恢复时可优先使用百分比 */
function isSectionOnlyCfi(cfi) {
    const value = String(cfi || '').trim();
    return !value || !value.includes('!') || /!\s*\)?$/.test(value);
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

function AppearancePanel({prefs, onChange, onClose, isPdf, pdfZoom, onPdfZoomChange}) {
    const set = (patch) => onChange({...prefs, ...patch});
    if (isPdf) {
        const zoom = clamp(Number(pdfZoom) || 1, 1, 3);
        const zoomPct = Math.round(zoom * 100);
        const fit = prefs.pdfFit === 'page' ? 'page' : 'width';
        return (
            <div className="reader-appearance">
                <div className="reader-appearance-header">
                    <div className="reader-appearance-title">PDF 排版</div>
                    <Button size="small" color="inherit" onClick={onClose}>完成</Button>
                </div>

                <div className="reader-setting-group">
                    <div className="reader-setting-label">页面适配</div>
                    <div className="reader-choice-row">
                        <button type="button" className={`reader-choice ${fit === 'width' ? 'active' : ''}`}
                            onClick={() => set({pdfFit: 'width'})}>适应宽度</button>
                        <button type="button" className={`reader-choice ${fit === 'page' ? 'active' : ''}`}
                            onClick={() => set({pdfFit: 'page'})}>适应整页</button>
                    </div>
                </div>

                <div className="reader-setting-group">
                    <div className="reader-setting-label">缩放 <span className="reader-setting-value">{zoomPct}%</span></div>
                    <div className="reader-font-size-row">
                        <IconButton size="small" onClick={() => onPdfZoomChange(clamp(zoom - 0.1, 1, 3))} aria-label="缩小">
                            <span style={{fontSize: 20, fontWeight: 700}}>−</span>
                        </IconButton>
                        <Slider
                            size="small"
                            min={1}
                            max={3}
                            step={0.05}
                            value={zoom}
                            onChange={(_, v) => onPdfZoomChange(v)}
                            aria-label="PDF 缩放"
                        />
                        <IconButton size="small" onClick={() => onPdfZoomChange(clamp(zoom + 0.1, 1, 3))} aria-label="放大">
                            <span style={{fontSize: 20, fontWeight: 700}}>+</span>
                        </IconButton>
                    </div>
                    <div className="reader-setting-hint">页面内双指捏合缩放，双击快速放大 / 还原。</div>
                </div>

                <div className="reader-setting-actions">
                    <Button size="small" color="inherit" onClick={() => {
                        onChange({...prefs, pdfFit: 'width'});
                        onPdfZoomChange(1);
                    }}>恢复默认</Button>
                </div>
            </div>
        );
    }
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
                <Button size="small" color="inherit" onClick={() => onChange({...DEFAULT_READER_PREFS, flow: 'scrolled'})}>恢复默认</Button>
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
            // flow 默认上下滚动；旧版曾默认分页，首次升级时统一迁移为滚动，之后尊重用户手动选择
            const cached = raw ? JSON.parse(raw) : null;
            const flow = cached?.flowDefaultScrolled && cached.flow === 'paginated' ? 'paginated' : 'scrolled';
            return {...base, flow};
        } catch {
            return {...DEFAULT_READER_PREFS, flow: 'scrolled'};
        }
    });
    const prefsRef = useRef(prefs);
    useEffect(() => { prefsRef.current = prefs; }, [prefs]);
    const persistPrefs = useCallback((next) => {
        const normalized = {
            ...normalizeReaderPrefs(next),
            flow: next?.flow === 'paginated' ? 'paginated' : 'scrolled',
            flowDefaultScrolled: true,
            pdfFit: next?.pdfFit === 'page' ? 'page' : 'width',
        };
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
    const pdfCanvasHostRef = useRef(null);
    const lastLocationRef = useRef(null);
    const lastReportRef = useRef({cfi: '', progress: -1, ts: 0});
    const hasRelocatedRef = useRef(false);
    const zoneHandlerRef = useRef(null);
    const keyHandlerRef = useRef(null);
    const progressRef = useRef(safeProgress(book?.progress));
    const mountedRef = useRef(true);
    const speech = useSpeechPlayer();
    const speechSupportedFlag = useMemo(() => speechSupported(), []);

    useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
    useEffect(() => { progressRef.current = progress; }, [progress]);

    const isEpub = String(book?.format || '').toLowerCase() === 'epub';
    const isPdf = String(book?.format || '').toLowerCase() === 'pdf';

    // Report progress to parent: (r2Key, patch) 与 BooksPage.handleReaderProgress 保持一致
    const reportProgress = useCallback((patch, options = {}) => {
        if (!onProgress || !book?.r2Key) return;
        const now = Date.now();
        const cleanPct = safeProgress(patch?.progress);
        const cfi = patch?.readCfi || '';
        const last = lastReportRef.current;
        if (!options.force && last.cfi === cfi && last.progress === cleanPct && now - last.ts < 900) return;
        lastReportRef.current = {cfi, progress: cleanPct, ts: now};
        const next = {
            progress: cleanPct,
            readCfi: cfi || null,
            readCfiVersion: cfi ? (book?.version || null) : null,
            readChapter: patch?.readChapter || null,
            lastReadAt: patch?.lastReadAt || now,
        };
        if (patch?.status) next.status = patch.status;
        if (options.allowFinish !== false && cleanPct >= 100) {
            next.status = 'read';
            next.finishedAt = now;
        }
        onProgress(book.r2Key, next);
    }, [onProgress, book?.r2Key, book?.version]);

    // --- EPUB (foliate-js kernel) ---
    const applyEpubStyles = useCallback(() => {
        const view = viewRef.current;
        const p = prefsRef.current;
        const t = themeByKey();
        if (!view?.renderer) return;
        const margin = marginOf(p.margin);
        const gapPct = gapPercentFor(p.margin);
        const family = p.family === 'serif'
            ? '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", Georgia, serif'
            : '"Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", system-ui, -apple-system, sans-serif';
        // Readest-like layout attributes
        view.renderer.setAttribute('flow', p.flow === 'scrolled' ? 'scrolled' : 'paginated');
        view.renderer.setAttribute('gap', `${gapPct}%`);
        view.renderer.setAttribute('margin', `${margin}px`);
        view.renderer.setAttribute('max-inline-size', '720px');
        view.renderer.setAttribute('max-block-size', '100%');
        view.renderer.setAttribute('max-column-count', '2');
        view.renderer.setStyles?.(`
            @namespace epub "http://www.idpf.org/2007/ops";
            html { color-scheme: ${t.key === 'night' ? 'dark' : 'light'}; }
            body, html {
                background: ${t.bg} !important;
                color: ${t.fg} !important;
            }
            body * { color: inherit !important; }
            body {
                font-family: ${family} !important;
                font-size: ${Number(p.fontSize) || 21}px !important;
                line-height: ${Number(p.lineHeight) || 1.75} !important;
                overflow-wrap: anywhere;
                word-wrap: break-word;
                -webkit-text-size-adjust: 100%;
            }
            p { margin: 0 0 0.85em !important; }
            h1, h2, h3, h4, h5, h6 { line-height: 1.4 !important; color: ${t.fg} !important; }
            h1 { font-size: 1.45em !important; }
            h2 { font-size: 1.28em !important; }
            h3 { font-size: 1.14em !important; }
            a, a * { color: ${t.link || '#1f6f54'} !important; text-decoration: none; }
            img, video { max-width: 100% !important; height: auto !important; object-fit: contain; }
            svg, image { max-width: 100% !important; }
            blockquote {
                margin: 0.8em 0 !important;
                padding: 0.2em 0 0.2em 0.9em !important;
                border-left: 3px solid ${t.sub} !important;
                color: ${t.sub} !important;
            }
            blockquote * { color: ${t.sub} !important; }
            pre, code {
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;
                background: ${t.panel} !important;
                border-radius: 6px;
            }
            pre { padding: 10px 12px !important; overflow-x: auto !important; font-size: 0.86em !important; }
            code { padding: 1px 4px !important; }
            table { max-width: 100% !important; border-collapse: collapse !important; }
            td, th { border: 1px solid ${t.border} !important; padding: 4px 6px !important; }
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
            lastLocationRef.current = null;
            lastReportRef.current = {cfi: '', progress: -1, ts: 0};
            hasRelocatedRef.current = false;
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
                    const sectionIndex = Number(d.section?.current);
                    const sectionHref = Number.isFinite(sectionIndex)
                        ? String(bookObj.sections?.[sectionIndex]?.id || bookObj.sections?.[sectionIndex]?.href || '')
                        : '';
                    const tocHref = d.tocItem?.href ? String(d.tocItem.href) : sectionHref;
                    if (tocHref) setActiveTocHref(normalizeHref(tocHref));
                    const tocMatch = !d.tocItem?.label && tocHref
                        ? tocItems.find((item) => normalizeHref(item.href) === normalizeHref(tocHref))
                        : null;
                    const chapter = d.tocItem?.label
                        ? String(d.tocItem.label).trim()
                        : (tocMatch?.label || (Number.isFinite(sectionIndex) ? `第 ${sectionIndex + 1} 章` : ''));
                    if (pct != null) {
                        const isInitial = !hasRelocatedRef.current;
                        hasRelocatedRef.current = true;
                        progressRef.current = pct;
                        setProgress(pct);
                        setLocationLabel(chapter);
                        reportProgress({
                            progress: pct,
                            readCfi: d.cfi || null,
                            readChapter: chapter || null,
                        }, {allowFinish: !isInitial});
                    } else if (chapter) {
                        setLocationLabel(chapter);
                    }
                }, {signal: ac.signal});

                view.addEventListener('load', (e) => {
                    if (cancelled) return;
                    const doc = e.detail?.doc;
                    fixCoverAspect(doc);
                    applyEpubStyles();
                    try {
                        doc?.addEventListener('click', (event) => {
                            if (cancelled || event.defaultPrevented) return;
                            if (event.target?.closest?.('a, button, input, textarea, select')) return;
                            const selection = doc.defaultView?.getSelection?.()?.toString?.();
                            if (selection && selection.trim()) return;
                            const width = doc.documentElement?.clientWidth || doc.defaultView?.innerWidth || window.innerWidth;
                            // 分页模式下 iframe 宽度是整章展开宽度，clientX 是整章坐标；
                            // 对页宽（含双栏 spread）取模，换算成当前页内坐标后再判断左右区域。
                            const rawX = Number(event.clientX) || 0;
                            const x = width > 0 ? ((rawX % width) + width) % width : rawX;
                            if (x < width * 0.28) zoneHandlerRef.current?.('left');
                            else if (x > width * 0.72) zoneHandlerRef.current?.('right');
                            else zoneHandlerRef.current?.('center');
                        }, {signal: ac.signal});
                        doc?.addEventListener('keydown', (event) => {
                            if (cancelled) return;
                            keyHandlerRef.current?.(event);
                        }, {signal: ac.signal});
                    } catch {
                        /* 个别环境不支持信号清理：旧文档销毁后监听自然失效 */
                    }
                }, {signal: ac.signal});

                await view.open(bookObj);
                if (cancelled) return;
                applyEpubStyles();

                const initialProgress = safeProgress(book?.progress);
                const versionOk = !book?.readCfiVersion || book.readCfiVersion === book.version;
                const initialCfi = book?.readCfi && versionOk ? book.readCfi : '';
                let restored = false;
                if (initialCfi && !isSectionOnlyCfi(initialCfi)) {
                    try {
                        const resolved = await view.goTo(initialCfi);
                        restored = !!(resolved && Number.isInteger(resolved.index) && resolved.index >= 0);
                    } catch {
                        restored = false;
                    }
                }
                if (!restored && initialProgress > 0 && initialProgress < 100) {
                    try {
                        await view.goToFraction(initialProgress / 100);
                        restored = true;
                    } catch {
                        restored = false;
                    }
                }
                if (!restored && initialCfi && isSectionOnlyCfi(initialCfi)) {
                    try {
                        const resolved = await view.goTo(initialCfi);
                        restored = !!(resolved && Number.isInteger(resolved.index) && resolved.index >= 0);
                    } catch {
                        restored = false;
                    }
                }
                if (!restored) await view.init({showTextStart: true});
                if (!cancelled) {
                    setLoading(false);
                    onCacheUpdated?.(book.id);
                }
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
    const epubPrev = useCallback(() => {
        try { return Promise.resolve(viewRef.current?.prev?.()).catch(() => {}); } catch { /* ignore */ }
    }, []);
    const epubNext = useCallback(() => {
        try { return Promise.resolve(viewRef.current?.next?.()).catch(() => {}); } catch { /* ignore */ }
    }, []);
    const epubGoTo = useCallback(async (href) => {
        if (!href) return;
        try { await viewRef.current?.goTo?.(href); setTocOpen(false); } catch {}
    }, []);
    const epubGoToFraction = useCallback((frac) => {
        try { viewRef.current?.goToFraction?.(clamp(frac, 0, 1)); } catch {}
    }, []);

    // --- PDF (pdf.js + stable slot stage) ---
    const [pdfNumPages, setPdfNumPages] = useState(0);
    const [pdfPage, setPdfPage] = useState(1);
    const [pdfZoom, setPdfZoom] = useState(1);
    const [pdfCompact, setPdfCompact] = useState(() => (
        typeof window !== 'undefined'
        && !!window.matchMedia?.('(max-width: 760px), (pointer: coarse)').matches
    ));
    const [pdfChromeHidden, setPdfChromeHidden] = useState(false);
    const [pdfPinchPreview, setPdfPinchPreview] = useState(0);

    const pdfStageRef = useRef(null);
    const pdfPageRef = useRef(1);
    const pdfZoomRef = useRef(1);
    const pdfFitRef = useRef(prefs.pdfFit === 'page' ? 'page' : 'width');
    const pdfCompactRef = useRef(pdfCompact);
    const pdfPendingOpenRef = useRef(null);
    const reportProgressRef = useRef(reportProgress);
    const applyPdfZoomRef = useRef(null);

    useEffect(() => { reportProgressRef.current = reportProgress; }, [reportProgress]);
    useEffect(() => { pdfPageRef.current = pdfPage; }, [pdfPage]);

    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return undefined;
        const query = window.matchMedia('(max-width: 760px), (pointer: coarse)');
        const update = () => setPdfCompact(!!query.matches);
        update();
        query.addEventListener?.('change', update);
        return () => query.removeEventListener?.('change', update);
    }, []);

    useEffect(() => {
        pdfCompactRef.current = pdfCompact;
        pdfStageRef.current?.setCompact(pdfCompact);
    }, [pdfCompact]);

    useEffect(() => {
        const fit = prefs.pdfFit === 'page' ? 'page' : 'width';
        pdfFitRef.current = fit;
        pdfStageRef.current?.setFit(fit);
    }, [prefs.pdfFit]);

    // 稳定渲染舞台：一次创建并常驻，打开/关闭文档只切换内容，不随页面/缩放重建
    useEffect(() => {
        if (!isPdf || error) return undefined;
        const host = pdfCanvasHostRef.current;
        if (!host) return undefined;
        const stage = createPdfStage(host, {
            fit: pdfFitRef.current,
            zoom: pdfZoomRef.current,
            compact: pdfCompactRef.current,
            onPageChange: (page, pct) => {
                pdfPageRef.current = page;
                setPdfPage(page);
                const clean = safeProgress(pct);
                progressRef.current = clean;
                setProgress(clean);
                reportProgressRef.current?.({
                    progress: clean,
                    readCfi: `#page=${page}`,
                    readChapter: `第 ${page} 页`,
                });
            },
        });
        pdfStageRef.current = stage;
        return () => {
            pdfPendingOpenRef.current = null;
            try { stage.dispose(); } catch { /* ignore */ }
            if (pdfStageRef.current === stage) pdfStageRef.current = null;
        };
    }, [isPdf, error]);

    const applyPdfZoom = useCallback((value, clientX, clientY) => {
        const next = clamp(Number(value) || 1, 1, 3);
        const stage = pdfStageRef.current;
        const applied = stage ? stage.setZoom(next, clientX, clientY) : Math.round(next * 100) / 100;
        pdfZoomRef.current = applied;
        setPdfZoom(applied);
    }, []);
    useEffect(() => { applyPdfZoomRef.current = applyPdfZoom; }, [applyPdfZoom]);

    useEffect(() => {
        if (!isPdf) return undefined;
        let cancelled = false;
        let loadingTask = null;
        async function openPdf() {
            setLoading(true);
            setError('');
            setPdfNumPages(0);
            setPdfPage(1);
            pdfPageRef.current = 1;
            setPdfZoom(1);
            pdfZoomRef.current = 1;
            setPdfChromeHidden(false);
            setPdfPinchPreview(0);
            pdfPendingOpenRef.current = null;
            try {
                try { pdfStageRef.current?.clear?.(); } catch { /* ignore */ }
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
                const versionOk = !book?.readCfiVersion || book.readCfiVersion === book.version;
                const cfiPageMatch = versionOk ? String(book?.readCfi || '').match(/^#page=(\d+)$/) : null;
                const initial = cfiPageMatch
                    ? clamp(Number(cfiPageMatch[1]), 1, doc.numPages)
                    : Math.max(1, Math.min(doc.numPages, Math.round(((Number(book?.progress) || 0) / 100) * doc.numPages) || 1));
                const initialPct = safeProgress((initial / Math.max(1, doc.numPages)) * 100);
                progressRef.current = initialPct;
                setProgress(initialPct);
                pdfPageRef.current = initial;
                setPdfPage(initial);
                pdfPendingOpenRef.current = {doc, page: initial};
                if (!cancelled) setLoading(false);
            } catch (err) {
                if (!cancelled) { setError(errorText(err)); setLoading(false); }
            }
        }
        openPdf();
        return () => {
            cancelled = true;
            pdfPendingOpenRef.current = null;
            try { loadingTask?.destroy?.(); } catch {}
            try { pdfStageRef.current?.clear?.(); } catch {}
            try { pdfDocRef.current?.destroy?.(); } catch {}
            pdfDocRef.current = null;
        };
    }, [isPdf, book?.id, book?.version, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

    // 等视图真正显示后再建立页面占位，避免隐藏状态下量到 0 宽度
    useEffect(() => {
        if (!isPdf || loading || error) return;
        const pending = pdfPendingOpenRef.current;
        if (!pending || pending.doc !== pdfDocRef.current) return;
        pdfPendingOpenRef.current = null;
        const stage = pdfStageRef.current;
        if (!stage) return;
        stage.configure({
            fit: pdfFitRef.current,
            zoom: pdfZoomRef.current,
            compact: pdfCompactRef.current,
        });
        stage.open(pending.doc, pending.page).catch((err) => {
            console.warn('PDF 渲染初始化失败', err);
        });
    }, [isPdf, loading, error, pdfCompact]);

    const pdfGoToPage = useCallback((pageNum) => {
        const stage = pdfStageRef.current;
        if (!stage) return;
        stage.goToPage(pageNum);
    }, []);

    // 手机端手势：双指缩放预览、双指松开后统一应用；双击快速放大/还原；单击显隐工具栏
    useEffect(() => {
        if (!isPdf) return undefined;
        const host = pdfCanvasHostRef.current;
        if (!host) return undefined;
        let pinching = false;
        let pinchStartDistance = 1;
        let pinchStartZoom = 1;
        let pinchZoom = 1;
        let lastCx = 0;
        let lastCy = 0;
        let singleStart = null;
        let lastTap = null;
        let tapTimer = 0;
        let previewRaf = 0;
        let previewValue = 0;
        const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        const publishPreview = (value) => {
            previewValue = value;
            if (previewRaf) return;
            previewRaf = requestAnimationFrame(() => {
                previewRaf = 0;
                setPdfPinchPreview(previewValue);
            });
        };
        const clearTapTimer = () => {
            if (tapTimer) {
                window.clearTimeout(tapTimer);
                tapTimer = 0;
            }
        };
        const onTouchStart = (event) => {
            if (!pdfStageRef.current?.hasDocument?.()) return;
            if (event.touches.length === 2) {
                clearTapTimer();
                singleStart = null;
                lastTap = null;
                pinching = true;
                pinchStartDistance = Math.max(1, distance(event.touches[0], event.touches[1]));
                pinchStartZoom = pdfZoomRef.current;
                pinchZoom = pinchStartZoom;
                lastCx = (event.touches[0].clientX + event.touches[1].clientX) / 2;
                lastCy = (event.touches[0].clientY + event.touches[1].clientY) / 2;
                publishPreview(pinchZoom);
                if (event.cancelable) event.preventDefault();
                return;
            }
            if (event.touches.length === 1 && !pinching) {
                clearTapTimer();
                const touch = event.touches[0];
                singleStart = {x: touch.clientX, y: touch.clientY, time: Date.now()};
            }
        };
        const onTouchMove = (event) => {
            if (pinching && event.touches.length >= 2) {
                if (event.cancelable) event.preventDefault();
                const ratio = distance(event.touches[0], event.touches[1]) / pinchStartDistance;
                pinchZoom = clamp(pinchStartZoom * ratio, 1, 3);
                lastCx = (event.touches[0].clientX + event.touches[1].clientX) / 2;
                lastCy = (event.touches[0].clientY + event.touches[1].clientY) / 2;
                publishPreview(pinchZoom);
                return;
            }
            if (singleStart && event.touches.length === 1) {
                const touch = event.touches[0];
                if (Math.hypot(touch.clientX - singleStart.x, touch.clientY - singleStart.y) > 10) {
                    singleStart = null;
                    clearTapTimer();
                    lastTap = null;
                }
            }
        };
        const finishPinch = () => {
            const nextZoom = pinchZoom;
            pinching = false;
            publishPreview(0);
            const current = pdfStageRef.current?.getZoom?.() ?? pdfZoomRef.current;
            if (Math.abs(nextZoom - current) > 0.02) {
                applyPdfZoomRef.current?.(nextZoom, lastCx, lastCy);
            }
        };
        const onTouchEnd = (event) => {
            if (pinching) {
                if (event.touches.length < 2) finishPinch();
                return;
            }
            if (event.touches.length > 0 || !singleStart || !event.changedTouches?.[0]) return;
            const touch = event.changedTouches[0];
            const moved = Math.hypot(touch.clientX - singleStart.x, touch.clientY - singleStart.y);
            const elapsed = Date.now() - singleStart.time;
            singleStart = null;
            if (moved > 12 || elapsed > 450) return;
            if (!pdfCompactRef.current) return;
            const now = Date.now();
            if (lastTap && now - lastTap.time < 320
                && Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) < 44) {
                clearTapTimer();
                lastTap = null;
                const current = pdfStageRef.current?.getZoom?.() ?? pdfZoomRef.current;
                applyPdfZoomRef.current?.(current > 1.05 ? 1 : 2, touch.clientX, touch.clientY);
                return;
            }
            lastTap = {x: touch.clientX, y: touch.clientY, time: now};
            clearTapTimer();
            tapTimer = window.setTimeout(() => {
                tapTimer = 0;
                lastTap = null;
                setPdfChromeHidden((value) => !value);
            }, 280);
        };
        const onTouchCancel = () => {
            singleStart = null;
            if (pinching) finishPinch();
        };
        host.addEventListener('touchstart', onTouchStart, {passive: false});
        host.addEventListener('touchmove', onTouchMove, {passive: false});
        host.addEventListener('touchend', onTouchEnd, {passive: false});
        host.addEventListener('touchcancel', onTouchCancel, {passive: false});
        return () => {
            clearTapTimer();
            if (previewRaf) cancelAnimationFrame(previewRaf);
            host.removeEventListener('touchstart', onTouchStart);
            host.removeEventListener('touchmove', onTouchMove);
            host.removeEventListener('touchend', onTouchEnd);
            host.removeEventListener('touchcancel', onTouchCancel);
        };
    }, [isPdf]);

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
            if (isEpub) {
                // 用 foliate 当前 spine 序号作为起点，避免 foliate CFI 与 epubjs 解析不一致
                const sectionIndex = Number(lastLocationRef.current?.section?.current);
                if (Number.isFinite(sectionIndex) && sectionIndex >= 0) opts.startIndex = sectionIndex;
            }
            if (isPdf && pdfPage > 0) opts.startIndex = Math.max(0, pdfPage - 1);
            await startBookSpeech({
                ...book,
                title: title || book?.title || '书籍',
                progress: progressRef.current,
            }, opts);
        } catch (e) {
            console.warn('TTS start failed', e);
        } finally {
            setBusySpeech(false);
        }
    }, [ttsForThisBook, busySpeech, isEpub, isPdf, book, title, pdfPage]);

    const clearTtsHighlight = useCallback(() => {
        const view = viewRef.current;
        const contents = view?.renderer?.getContents?.() || [];
        for (const item of contents) {
            try { item?.overlayer?.remove?.('__tts__'); } catch { /* ignore */ }
        }
    }, []);

    // PDF 听书跟随：speech.chapterIndex 对 PDF 是页序号
    useEffect(() => {
        if (!ttsForThisBook || !isPdf) return;
        if (speech.status !== 'speaking' && speech.status !== 'loading') return;
        const idx = Number(speech.chapterIndex);
        if (!Number.isFinite(idx) || idx < 0) return;
        pdfGoToPage(idx + 1);
    }, [ttsForThisBook, speech.status, speech.chapterIndex, isPdf, pdfGoToPage]);

    // EPUB 听书跟随：按与听书相同的切块偏移定位当前句，高亮并翻到对应页
    useEffect(() => {
        if (!isEpub || !ttsForThisBook) {
            clearTtsHighlight();
            return undefined;
        }
        if (speech.status === 'idle') {
            clearTtsHighlight();
            return undefined;
        }
        const view = viewRef.current;
        const idx = Number(speech.chapterIndex);
        const chunkIdx = Number(speech.chunkIndex);
        if (!view?.renderer || !Number.isFinite(idx) || idx < 0) {
            clearTtsHighlight();
            return undefined;
        }
        if (speech.status === 'paused') return undefined;

        let cancelled = false;
        const waitFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
        const run = async () => {
            clearTtsHighlight();
            if (!view.renderer) return;
            let content = view.renderer.getContents?.().find((c) => Number(c.index) === idx);
            if (!content) {
                const sec = epubBookRef.current?.sections?.[idx];
                const href = sec?.href || sec?.id;
                if (!href) return;
                try { await view.goTo(href); } catch { /* ignore */ }
                if (cancelled) return;
                for (let attempt = 0; attempt < 12; attempt += 1) {
                    await waitFrame();
                    if (cancelled) return;
                    content = view.renderer.getContents?.().find((c) => Number(c.index) === idx);
                    if (content?.doc) break;
                }
            }
            if (cancelled || !content?.doc) return;
            if (!Number.isFinite(chunkIdx) || chunkIdx < 0) return;
            const chunks = epubSpeechChunks(content.doc, speech.chapterTitle || '');
            const chunk = chunks[chunkIdx];
            if (!chunk || chunk.start == null || chunk.end == null) return;
            const range = domRangeForTextOffsets(epubDocumentRoot(content.doc), chunk.start, chunk.end);
            if (!range) return;
            try {
                content.overlayer?.add('__tts__', range, Overlayer.highlight, {color: 'rgba(255, 220, 80, 0.35)'});
            } catch {
                /* 覆盖层尚未就绪 */
            }
            try {
                if (typeof view.renderer.scrollToAnchor === 'function') {
                    await view.renderer.scrollToAnchor(range, true);
                }
            } catch {
                /* 无法滚动时保持当前页 */
            }
        };
        const timer = setTimeout(() => { if (!cancelled) void run(); }, 80);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [
        isEpub,
        ttsForThisBook,
        speech.status,
        speech.chapterIndex,
        speech.chunkIndex,
        speech.chapterTitle,
        speech.reveal?.token,
        clearTtsHighlight,
    ]);

    // --- UI handlers ---
    const onCloseReader = useCallback(() => {
        // persist final progress
        const p = progressRef.current;
        const versionOk = !book?.readCfiVersion || book.readCfiVersion === book.version;
        const lastCfi = isEpub
            ? (lastLocationRef.current?.cfi || (book?.readCfi && versionOk ? book.readCfi : null))
            : (isPdf ? `#page=${pdfPage || 1}` : null);
        reportProgress({
            progress: p,
            readCfi: lastCfi,
            readChapter: locationLabel || null,
            status: p >= 100 ? 'read' : (p > 0 ? 'reading' : 'unread'),
        }, {force: true, allowFinish: false});
        onClose?.();
    }, [
        onClose,
        reportProgress,
        isEpub,
        isPdf,
        book?.readCfi,
        book?.readCfiVersion,
        book?.version,
        locationLabel,
        pdfPage,
    ]);

    useAndroidBack(() => {
        if (settingsOpen) { setSettingsOpen(false); return true; }
        if (tocOpen) { setTocOpen(false); return true; }
        if (isPdf && pdfCompact && pdfChromeHidden) { setPdfChromeHidden(false); return true; }
        onCloseReader();
        return true;
    }, true);

    const goPrev = useCallback(() => {
        if (isEpub) return epubPrev();
        if (isPdf) return pdfStageRef.current?.stepPage?.(-1);
    }, [isEpub, isPdf, epubPrev]);

    const goNext = useCallback(() => {
        if (isEpub) return epubNext();
        if (isPdf) return pdfStageRef.current?.stepPage?.(1);
    }, [isEpub, isPdf, epubNext]);

    zoneHandlerRef.current = (zone) => {
        // 不提供全屏沉浸模式：中间区域不做处理，保留顶栏/底栏
        const rtl = isEpub && epubBookRef.current?.dir === 'rtl';
        if (zone === 'left') {
            if (rtl) goNext();
            else goPrev();
        } else if (zone === 'right') {
            if (rtl) goPrev();
            else goNext();
        }
    };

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
            if (settingsOpen || tocOpen || loading || error) return;
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            const tag = (e.target?.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
            const rtl = isEpub && epubBookRef.current?.dir === 'rtl';
            if (e.key === 'ArrowLeft') {
                e.preventDefault();
                if (rtl) goNext(); else goPrev();
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                if (rtl) goPrev(); else goNext();
            } else if (e.key === 'PageUp') { e.preventDefault(); goPrev(); }
            else if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) { e.preventDefault(); goNext(); }
        };
        keyHandlerRef.current = onKeyDown;
        window.addEventListener('keydown', onKeyDown);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            if (keyHandlerRef.current === onKeyDown) keyHandlerRef.current = null;
        };
    }, [goPrev, goNext, settingsOpen, tocOpen, loading, error, isEpub]);

    const progressLabel = isPdf && pdfNumPages
        ? `${pdfPage} / ${pdfNumPages}`
        : `${progress}%`;

    const flow = prefs.flow || 'scrolled';

    const content = (
        <div
            className={`reader-shell reader-shell-readest ${isPdf ? 'is-pdf' : ''} ${isPdf && pdfCompact ? 'is-pdf-compact' : ''} ${isPdf && pdfCompact && pdfChromeHidden ? 'is-pdf-chrome-hidden' : ''}`}
            style={themeStyle(theme)}
            data-flow={isEpub ? flow : 'scrolled'}
        >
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
                            {isPdf && pdfCompact && pdfChromeHidden && pdfNumPages ? (
                                <div className="rd-pdf-page-badge">{pdfPage} / {pdfNumPages}</div>
                            ) : null}
                            {isPdf && pdfPinchPreview ? (
                                <div className="rd-pdf-zoom-preview">{Math.round(pdfPinchPreview * 100)}%</div>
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
                    <AppearancePanel
                        prefs={prefs}
                        onChange={persistPrefs}
                        onClose={() => setSettingsOpen(false)}
                        isPdf={isPdf}
                        pdfZoom={pdfZoom}
                        onPdfZoomChange={(value) => applyPdfZoom(value)}
                    />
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
                    <span className="rd-progress-pct">{isPdf && pdfNumPages ? `${pdfPage} / ${pdfNumPages}` : `${progress}%`}</span>
                    <span className="rd-progress-loc">{isPdf ? `${progress}%` : (locationLabel || (isEpub ? '' : progressLabel))}</span>
                </div>
            </footer>
        </div>
    );

    return createPortal(content, portalTarget);
}
