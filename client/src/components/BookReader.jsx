import React, {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import ListSubheader from '@mui/material/ListSubheader';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Slider from '@mui/material/Slider';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import MenuIcon from '@mui/icons-material/Menu';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import ePub from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from '../pdfWorker.js?worker';
import {pdfPageTextFromItems} from '../pdfText.js';
import {api, errorText} from '../api.js';
import {Modal, PromptModal} from './Modal.jsx';
import {ReaderSpeechMiniBar} from './SpeechPlayerUi.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {domRangeForTextOffsets, speechChunksForDom, speechSupported, splitSpeechTextDetailed} from '../speech.js';
import {
    startBookSpeech,
    stopSpeech,
    toggleSpeechPlayback,
    useSpeechPlayer,
} from '../speechPlayer.js';
import {
    DEFAULT_READER_PREFS,
    READER_FONT_FAMILIES,
    READER_LINE_HEIGHTS,
    READER_MARGINS,
    READER_PREFS_CACHE,
    createReaderCss,
    marginOf,
    normalizeReaderPrefs,
    themeByKey,
} from '../books.js';
function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}

function shouldIgnoreReaderNav(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return true;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return false;
    if (target.isContentEditable) return true;
    return !!target.closest('input, textarea, select, button, a, [contenteditable]');
}

function pdfStageWidthFor(width) {
    const available = Math.max(240, Number(width) || 800);
    const desktop = typeof window !== 'undefined' && (window.innerWidth || 0) > 760;
    const gutter = desktop ? 48 : 16;
    const maxWidth = desktop ? 960 : 1200;
    return Math.max(240, Math.min(maxWidth, available - gutter));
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
        if (Array.isArray(item?.subitems) && item.subitems.length) {
            flattenToc(item.subitems, Math.min(4, depth + 1), out);
        }
    }
    return out;
}

function applyContentsStyle(contents, prefs) {
    try {
        const doc = contents?.document;
        if (!doc) return;
        const ensure = () => {
            if (!doc.head) return;
            let style = doc.getElementById('jt-reader-style');
            if (!style) {
                style = doc.createElement('style');
                style.id = 'jt-reader-style';
                doc.head.appendChild(style);
            }
            style.textContent = createReaderCss(prefs);
        };
        if (doc.head) ensure();
        else doc.addEventListener('DOMContentLoaded', ensure, {once: true});
    } catch {
        /* 个别书籍内容页结构异常时不影响阅读 */
    }
}

const IMG_LIMIT_FALLBACK = 600;

/**
 * 图片（含整页封面）的高度上限必须按外层阅读区高度算成像素。
 * 连续滚动模式下 iframe 高度跟随内容增长，在 iframe 内写 100vh 会自反馈，
 * 最终把整页封面压成很细的一条甚至看不见。
 */
function imageLimitPx(rendition) {
    const stage = rendition?.manager?.container;
    const height = Number(stage?.clientHeight || stage?.getBoundingClientRect?.().height);
    if (!Number.isFinite(height) || height <= 0) return IMG_LIMIT_FALLBACK;
    return Math.max(160, Math.round(height * 0.95) - 8);
}

function applyImageLimit(doc, rendition) {
    const limit = `${imageLimitPx(rendition)}px`;
    try {
        const root = doc?.documentElement;
        if (!root || root.style.getPropertyValue('--rd-img-max') === limit) return;
        root.style.setProperty('--rd-img-max', limit);
    } catch {
        /* iframe 尚未就绪：下次渲染再设置 */
    }
}

/** 整页封面常带 preserveAspectRatio="none"，收窄后会被拉扁，改为等比缩放 */
function keepCoverAspect(doc) {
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

function tidyArchivePath(path) {
    const out = [];
    for (const part of String(path || '').split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') out.pop();
        else out.push(part);
    }
    return out.join('/');
}

/** 相对路径 / 大小写 / URL 编码与 manifest 不一致时，按 zip 条目逐个尝试解析图片 */
async function resolveEpubImage(ebook, raw, chapterHref) {
    const archive = ebook?.archive;
    if (!archive) return null;
    const href = String(chapterHref || '');
    const chapterDir = href.includes('/') ? href.slice(0, href.lastIndexOf('/') + 1) : '';
    const bare = String(raw || '').split(/[?#]/)[0];
    if (!bare) return null;
    const variants = new Set([tidyArchivePath(chapterDir + bare), tidyArchivePath(bare)]);
    try {
        variants.add(tidyArchivePath(chapterDir + decodeURIComponent(bare)));
    } catch {
        /* 非法百分号编码：按原样尝试 */
    }
    const wanted = new Set();
    for (const rel of variants) {
        if (!rel) continue;
        const abs = ebook.resolve(rel, false);
        if (!abs) continue;
        wanted.add(String(abs).replace(/^\/+/, '').toLowerCase());
        try {
            const url = await archive.createUrl(abs);
            if (typeof url === 'string' && url) return url;
        } catch {
            /* 不在 zip 中：尝试下一个候选路径 */
        }
    }
    // 旧书常见 Windows 大小写不一致（如 COVER.JPG vs cover.jpg），按 zip 条目忽略大小写再找一次
    const zipFiles = archive.zip?.files;
    if (zipFiles && wanted.size) {
        for (const name of Object.keys(zipFiles)) {
            if (!wanted.has(String(name).replace(/^\/+/, '').toLowerCase())) continue;
            try {
                const url = await archive.createUrl(`/${name}`);
                if (typeof url === 'string' && url) return url;
            } catch {
                /* 试下一个同名条目 */
            }
        }
    }
    return null;
}

function fixContentImages(ebook, contents, rendition, isCancelled) {
    const doc = contents?.document;
    if (!doc) return;
    applyImageLimit(doc, rendition);
    keepCoverAspect(doc);
    if (!ebook?.archive) return;
    const chapterHref = ebook.spine?.get(contents.sectionIndex)?.href || '';
    const expandContents = () => {
        if (isCancelled()) return;
        try {
            const views = rendition?.manager?.views?.all?.() || [];
            const view = views.find((item) => item?.contents === contents)
                || views.find((item) => Number(item?.section?.index) === Number(contents.sectionIndex));
            if (view?.expand) view.expand();
        } catch {
            /* 视图已销毁：忽略 */
        }
    };
    for (const el of Array.from(doc.querySelectorAll('img, image'))) {
        const isSvgImage = el.tagName.toLowerCase() === 'image';
        const raw = String(
            (isSvgImage ? el.getAttribute('xlink:href') : el.getAttribute('src'))
            || el.getAttribute('href')
            || '',
        ).trim();
        if (!raw || /^(?:blob:|data:|https?:|javascript:)/i.test(raw)) continue;
        resolveEpubImage(ebook, raw, chapterHref).then((url) => {
            if (isCancelled()) return;
            if (!url) {
                el.setAttribute('data-rd-img', 'missing');
                return;
            }
            try {
                el.addEventListener('load', expandContents, {once: true});
            } catch {
                /* 个别环境不支持 load 监听 */
            }
            if (isSvgImage) {
                el.setAttribute('href', url);
                try {
                    el.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', url);
                } catch {
                    el.setAttribute('xlink:href', url);
                }
            } else {
                el.setAttribute('src', url);
            }
            el.setAttribute('data-rd-img', 'ok');
            requestAnimationFrame(expandContents);
        }).catch(() => {
            if (!isCancelled()) el.setAttribute('data-rd-img', 'missing');
        });
    }
}

function refreshRenderedImageLimits(rendition, isCancelled) {
    if (isCancelled()) return;
    try {
        const contents = rendition?.getContents ? rendition.getContents() : [];
        for (const item of contents) {
            applyImageLimit(item?.document, rendition);
            keepCoverAspect(item?.document);
        }
    } catch {
        /* 视图还没渲染好 */
    }
}

function safeProgress(n) {
    const value = Number(n);
    if (!Number.isFinite(value)) return 0;
    return clamp(Math.round(value), 0, 100);
}

function progressForLocation(rendition, ebook, location, fallback = 0) {
    const start = location?.start;
    if (!start) return safeProgress(fallback);
    if (location?.atEnd) return 100;
    // 优先使用 epubjs locations 的百分比：与进度滑块跳转、回退定位保持同一套口径，
    // 且按全书内容长度计算，不会因章节长短不同而跳动。
    const locationPercentage = Number(start.percentage);
    if (Number.isFinite(locationPercentage) && locationPercentage >= 0) {
        return safeProgress(locationPercentage * 100);
    }
    const total = Number(ebook?.spine?.length) || 0;
    if (total <= 0) return safeProgress(fallback);
    const spineIndex = clamp(Number.isFinite(Number(start.index)) ? Number(start.index) : 0, 0, total - 1);
    const container = rendition?.manager?.container;
    let fraction = 0;
    if (container) {
        const views = rendition.manager?.views?.all?.() || [];
        const view = views.find((item) => Number(item?.section?.index) === spineIndex);
        if (view?.element) {
            const viewTop = view.element.offsetTop;
            const viewHeight = view.element.offsetHeight;
            const viewport = container.clientHeight || 1;
            const scrollable = Math.max(1, viewHeight - viewport);
            fraction = viewHeight <= viewport + 4
                ? 0
                : clamp((container.scrollTop - viewTop) / scrollable, 0, 1);
        } else {
            const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
            // 短章节一屏即可完整显示时，当前位置仍是章节开头，不能当作已读完整个章节。
            fraction = maxScroll <= 4 ? 0 : clamp(container.scrollTop / maxScroll, 0, 1);
        }
    }
    return safeProgress(((spineIndex + fraction) / total) * 100);
}

const epubSpeechChunkCache = new WeakMap();

function epubDocumentBody(doc) {
    return doc?.getElementsByTagName?.('body')?.[0] || doc?.body || doc?.documentElement || doc;
}

function epubSpeechChunks(doc, title) {
    const root = epubDocumentBody(doc);
    if (!root) return [];
    const cached = epubSpeechChunkCache.get(root);
    if (cached && cached.title === (title || '')) return cached.chunks;
    const chunks = speechChunksForDom(root, title || '');
    epubSpeechChunkCache.set(root, {title: title || '', chunks});
    return chunks;
}

function findEpubSpeechView(rendition, index) {
    const views = rendition?.manager?.views?.all?.() || [];
    return views.find((view) => {
        const viewIndex = Number(view?.section?.index ?? view?.index);
        return Number.isFinite(viewIndex) && viewIndex === index;
    }) || null;
}

function applyEpubSpeechHighlight(range, view) {
    const doc = range.startContainer?.ownerDocument || range.commonAncestorContainer?.ownerDocument;
    const win = doc?.defaultView;
    const HighlightCtor = win?.Highlight || globalThis.Highlight;
    if (win?.CSS?.highlights && typeof HighlightCtor === 'function') {
        try {
            const highlight = new HighlightCtor();
            highlight.add(range);
            win.CSS.highlights.set('jt-speech', highlight);
            return () => {
                try {
                    if (win.CSS.highlights.get?.('jt-speech') === highlight) {
                        win.CSS.highlights.delete('jt-speech');
                    }
                } catch {
                    /* 文档已销毁 */
                }
            };
        } catch {
            /* 不支持时走 DOM 覆盖层回退 */
        }
    }
    const host = view?.element;
    if (!host) return null;
    try {
        const wrapper = document.createElement('div');
        wrapper.className = 'epub-speech-highlights';
        wrapper.setAttribute('aria-hidden', 'true');
        const iframeRect = win?.frameElement?.getBoundingClientRect?.();
        const hostRect = host.getBoundingClientRect();
        const offsetLeft = (iframeRect?.left || 0) - hostRect.left;
        const offsetTop = (iframeRect?.top || 0) - hostRect.top;
        for (const rect of Array.from(range.getClientRects())) {
            if (!rect.width || !rect.height) continue;
            const item = document.createElement('div');
            item.className = 'epub-speech-highlight';
            item.style.left = `${offsetLeft + rect.left}px`;
            item.style.top = `${offsetTop + rect.top}px`;
            item.style.width = `${rect.width}px`;
            item.style.height = `${rect.height}px`;
            wrapper.appendChild(item);
        }
        if (!wrapper.firstChild) return null;
        host.appendChild(wrapper);
        return () => {
            try { wrapper.remove(); } catch { /* ignore */ }
        };
    } catch {
        return null;
    }
}

function scrollEpubRangeIntoView(rendition, viewer, contents, range, viewElement) {
    const container = rendition?.manager?.container || viewer;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    const viewHeight = container.clientHeight || window.innerHeight || 1;
    let top = 0;
    let bottom = 0;
    if (range) {
        const rect = range.getBoundingClientRect();
        if (!rect || (!rect.width && !rect.height)) return;
        const frame = contents?.document?.defaultView?.frameElement;
        const frameRect = frame?.getBoundingClientRect?.();
        const frameTop = frameRect ? frameRect.top - containerRect.top : 0;
        top = container.scrollTop + frameTop + rect.top;
        bottom = top + rect.height;
    } else if (viewElement) {
        const rect = viewElement.getBoundingClientRect();
        top = container.scrollTop + (rect.top - containerRect.top);
        bottom = top + Math.min(32, rect.height || 32);
    } else {
        return;
    }
    const comfortTop = container.scrollTop + viewHeight * 0.2;
    const comfortBottom = container.scrollTop + viewHeight * 0.78;
    if (top >= comfortTop && bottom <= comfortBottom) return;
    const desired = Math.max(0, top - viewHeight * 0.32);
    const behavior = Math.abs(desired - container.scrollTop) > viewHeight * 2 ? 'auto' : 'smooth';
    try {
        container.scrollTo({top: desired, behavior});
    } catch {
        container.scrollTop = desired;
    }
}

const LOCATIONS_CHARS = 1200;

function locationsCacheKey(book) {
    return `book_locations_${book.id}_${book.version}`;
}

/** 后台生成全书定位点：逐章解析但不再像 epubjs 那样每章强制等待 100ms */
async function generateLocations(ebook, isCancelled) {
    const locations = ebook.locations;
    const items = [];
    const sections = ebook.spine?.spineItems || [];
    for (const section of sections) {
        if (isCancelled()) return null;
        if (!section?.linear) continue;
        try {
            const xml = await ebook.load(section.url);
            if (isCancelled()) return null;
            const parsed = locations.parse(xml.documentElement, section.cfiBase, LOCATIONS_CHARS);
            if (parsed?.length) items.push(...parsed);
        } catch {
            /* 单章解析失败时跳过，不影响其余章节定位 */
        }
        // 让出主线程，避免大书定位时界面卡顿
        await new Promise((resolve) => window.setTimeout(resolve, 0));
    }
    if (isCancelled() || !items.length) return null;
    locations.load(items);
    return items;
}

function themeStyle(theme) {
    return {
        '--reader-bg': theme.bg,
        '--reader-fg': theme.fg,
        '--reader-sub': theme.sub,
        '--reader-border': theme.border,
        '--reader-panel': theme.panel,
        '--reader-accent': theme.accent || '#1f6f54',
        '--reader-accent-soft': theme.accentSoft || 'rgba(31, 111, 84, 0.12)',
        '--reader-highlight-blend': theme.highlightBlend || 'multiply',
    };
}

function ReaderLoading({text}) {
    return (
        <div className="reader-state">
            <span className="spinner"/>
            <span>{text}</span>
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

function SoundIcon() {
    return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 9v6h4l5 4V5L8 9H4z"/>
            <path d="M16.5 8.5a5 5 0 0 1 0 7"/>
            <path d="M19 6a8.5 8.5 0 0 1 0 12"/>
        </svg>
    );
}

function PauseIcon() {
    return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
            <rect x="7" y="5" width="3.5" height="14" rx="1"/>
            <rect x="13.5" y="5" width="3.5" height="14" rx="1"/>
        </svg>
    );
}

function ReaderSettingsModal({
    open,
    prefs,
    onChange,
    onClose,
}) {
    const theme = themeByKey(prefs.theme);
    return (
        <Modal
            open={open}
            title="阅读设置"
            width={560}
            onClose={onClose}
            footer={(
                <>
                    <Button color="inherit" onClick={() => onChange(DEFAULT_READER_PREFS)}>恢复默认</Button>
                    <Button variant="contained" onClick={onClose}>完成</Button>
                </>
            )}
        >
            <div className="reader-settings" style={themeStyle(theme)}>
                <div className="reader-setting-row">
                    <span className="reader-setting-label">字号</span>
                    <div className="reader-setting-controls">
                        <Button
                            variant="outlined"
                            size="small"
                            className="reader-pill-btn"
                            disabled={prefs.fontSize <= 14}
                            onClick={() => onChange({...prefs, fontSize: clamp(prefs.fontSize - 1, 14, 30)})}
                        >
                            A-
                        </Button>
                        <span className="reader-setting-value">{prefs.fontSize}</span>
                        <Button
                            variant="outlined"
                            size="small"
                            className="reader-pill-btn"
                            disabled={prefs.fontSize >= 30}
                            onClick={() => onChange({...prefs, fontSize: clamp(prefs.fontSize + 1, 14, 30)})}
                        >
                            A+
                        </Button>
                    </div>
                </div>
                <ReaderChoiceRow
                    label="字体"
                    options={READER_FONT_FAMILIES.map((item) => ({value: item.key, label: item.label}))}
                    value={prefs.family}
                    onChange={(family) => onChange({...prefs, family})}
                />
                <ReaderChoiceRow
                    label="行距"
                    options={READER_LINE_HEIGHTS.map((item) => ({value: item.value, label: item.label}))}
                    value={prefs.lineHeight}
                    onChange={(lineHeight) => onChange({...prefs, lineHeight})}
                />
                <ReaderChoiceRow
                    label="边距"
                    options={READER_MARGINS.map((item) => ({value: item.key, label: item.label}))}
                    value={prefs.margin}
                    onChange={(margin) => onChange({...prefs, margin})}
                />
                <p className="field-hint reader-settings-tip">
                    提示：轻点正文中央显示 / 隐藏工具栏；隐藏后轻点左右两侧可前后翻页。
                    电脑端支持 ← / →、PageUp / PageDown、空格翻页，↑ / ↓ 小幅滚动，Esc 关闭弹层。
                </p>
            </div>
        </Modal>
    );
}

function ReaderChoiceRow({label, options, value, onChange, className = ''}) {
    return (
        <div className={`reader-setting-row${className ? ` ${className}` : ''}`}>
            <span className="reader-setting-label">{label}</span>
            <div className="reader-choice-list">
                {options.map((item) => (
                    <Button
                        key={String(item.value)}
                        variant={value === item.value ? 'contained' : 'outlined'}
                        size="small"
                        className={`reader-choice ${value === item.value ? 'active' : ''}`}
                        onClick={() => onChange(item.value)}
                    >
                        {item.label}
                    </Button>
                ))}
            </div>
        </div>
    );
}

function ReaderTocDrawer({open, book, toc, activeHref, progress, onSelect, onClose}) {
    const normalizedActive = normalizeHref(activeHref);
    const activeRef = useRef(null);
    useEffect(() => {
        if (!open) return;
        const el = activeRef.current;
        if (!el) return;
        try {
            el.scrollIntoView({block: 'center', inline: 'nearest'});
        } catch {
            /* 旧环境不支持选项对象时忽略 */
        }
    }, [open, normalizedActive]);
    if (!open) return null;
    return (
        <div className="reader-drawer-mask" onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
        }}>
            <aside className="reader-drawer">
                <div className="reader-drawer-head">
                    <div className="reader-drawer-title">{book.title}</div>
                    <div className="reader-drawer-sub">目录 · 共 {toc.length} 项 · 已读 {progress}%</div>
                </div>
                <div className="reader-drawer-list">
                    {toc.length === 0 ? (
                        <div className="reader-drawer-empty">暂无目录</div>
                    ) : (
                        <List disablePadding dense>
                            {toc.map((item, index) => {
                                const active = normalizedActive && normalizeHref(item.href) === normalizedActive;
                                return (
                                    <ListItemButton
                                        key={`${item.href}-${index}`}
                                        ref={active ? activeRef : undefined}
                                        selected={!!active}
                                        className={`reader-toc-item ${active ? 'active' : ''}`}
                                        style={{paddingLeft: 16 + Math.min(4, item.depth) * 14}}
                                        onClick={() => onSelect(item)}
                                    >
                                        <ListItemText primary={item.label}/>
                                    </ListItemButton>
                                );
                            })}
                        </List>
                    )}
                </div>
            </aside>
        </div>
    );
}

function ReaderTopBar({
    book,
    chapterTitle,
    controlsVisible,
    menuOpen,
    onToggleMenu,
    onCloseMenu,
    onBack,
    onOpenToc,
    onOpenSettings,
    theme,
    speechAvailable = false,
    speechActive = false,
    speechStatus = 'idle',
    onSpeechToggle,
}) {
    const [menuAnchorEl, setMenuAnchorEl] = useState(null);
    const speechLabel = speechStatus === 'speaking' ? '暂停听书'
        : speechStatus === 'paused' ? '继续听书' : '听书';
    const closeMenu = () => {
        setMenuAnchorEl(null);
        onCloseMenu?.();
    };
    const runMenuAction = (action) => {
        setMenuAnchorEl(null);
        onCloseMenu?.();
        action?.();
    };
    return (
        <div className={`reader-top ${controlsVisible ? '' : 'is-hidden'}`} style={themeStyle(theme)}>
            <IconButton
                className="reader-icon-btn"
                onClick={onBack}
                aria-label="返回书架"
                title="返回书架"
            >
                <ArrowBackIcon fontSize="small"/>
            </IconButton>
            <div className="reader-title-wrap">
                <div className="reader-title">{book.title}</div>
                {chapterTitle ? <div className="reader-subtitle">{chapterTitle}</div> : null}
            </div>
            {speechAvailable && !speechActive ? (
                <IconButton
                    className="reader-icon-btn"
                    onClick={onSpeechToggle}
                    aria-label={speechLabel}
                    title={speechLabel}
                >
                    {speechStatus === 'speaking' ? <PauseIcon/> : <SoundIcon/>}
                </IconButton>
            ) : null}
            <IconButton
                className="reader-icon-btn"
                onClick={onOpenToc}
                aria-label="目录"
                title="目录"
            >
                <MenuIcon fontSize="small"/>
            </IconButton>
            <IconButton
                className="reader-icon-btn"
                onClick={(event) => {
                    if (menuOpen) setMenuAnchorEl(null);
                    else setMenuAnchorEl(event.currentTarget);
                    onToggleMenu();
                }}
                aria-label="更多"
                title="更多"
            >
                <MoreHorizIcon fontSize="small"/>
            </IconButton>
            <Menu
                open={menuOpen && !!menuAnchorEl}
                anchorEl={menuAnchorEl}
                onClose={closeMenu}
                anchorOrigin={{vertical: 'bottom', horizontal: 'right'}}
                transformOrigin={{vertical: 'top', horizontal: 'right'}}
                slotProps={{paper: {sx: {minWidth: 180, borderRadius: '12px'}}}}
            >
                <ListSubheader sx={{lineHeight: '30px', fontSize: 12, fontWeight: 600, color: 'text.secondary'}}>
                    阅读菜单
                </ListSubheader>
                <MenuItem onClick={() => runMenuAction(onOpenSettings)}>阅读设置</MenuItem>
                <MenuItem onClick={closeMenu}>取消</MenuItem>
            </Menu>
        </div>
    );
}

function useReaderPrefs() {
    const [prefs, setPrefs] = useState(normalizeReaderPrefs(DEFAULT_READER_PREFS));
    const prefsRef = useRef(prefs);
    useEffect(() => {
        prefsRef.current = prefs;
    }, [prefs]);
    useEffect(() => {
        let disposed = false;
        (async () => {
            try {
                const raw = await api.cacheGet(READER_PREFS_CACHE);
                if (!disposed && raw) setPrefs(normalizeReaderPrefs(JSON.parse(raw)));
            } catch {
                /* 读不到设置时使用默认值 */
            }
        })();
        return () => { disposed = true; };
    }, []);
    const updatePrefs = useCallback((value) => {
        const next = normalizeReaderPrefs(value);
        prefsRef.current = next;
        setPrefs(next);
        api.cacheSet(READER_PREFS_CACHE, JSON.stringify(next)).catch(() => {});
    }, []);
    return [prefs, prefsRef, updatePrefs];
}

function EpubReader({book, onProgress, onClose, onCacheUpdated}) {
    const [prefs, prefsRef, updatePrefs] = useReaderPrefs();
    const theme = themeByKey(prefs.theme);
    const [loading, setLoading] = useState(true);
    const [loadingText, setLoadingText] = useState('正在打开书籍…');
    const [error, setError] = useState('');
    const [reloadKey, setReloadKey] = useState(0);
    const [toc, setToc] = useState([]);
    const [chapterTitle, setChapterTitle] = useState('');
    const [progress, setProgress] = useState(safeProgress(book.progress));
    const [activeHref, setActiveHref] = useState('');
    const [controlsVisible, setControlsVisible] = useState(true);
    const [tocOpen, setTocOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [notice, setNotice] = useState('');
    const [speechAvailable] = useState(() => speechSupported());
    const speech = useSpeechPlayer();
    const speechForBook = speech.book?.id === book.id;
    const speechStatus = speechForBook && speech.status !== 'idle' ? speech.status : 'idle';
    const speechVisible = !!speech.book && (speech.status !== 'idle' || speech.starting);
    // 听书条已提供暂停/继续按钮时，隐藏顶栏重复的听书入口
    const speechActiveHere = speechForBook && (speechStatus !== 'idle' || speech.starting);

    const viewerRef = useRef(null);
    const renditionRef = useRef(null);
    const ebookRef = useRef(null);
    const locationsRef = useRef(null);
    const tocRef = useRef([]);
    const onProgressRef = useRef(onProgress);
    const onCacheUpdatedRef = useRef(onCacheUpdated);
    const lastReportRef = useRef({cfi: '', progress: -1, ts: 0});
    const hasRelocatedRef = useRef(false);
    const initialRef = useRef({
        progress: safeProgress(book.progress),
        readCfi: book.readCfi || '',
        readCfiVersion: book.readCfiVersion || '',
        status: book.status || 'unread',
    });
    const zoneHandlerRef = useRef(null);
    const keyHandlerRef = useRef(null);
    const chapterIndexRef = useRef(0);
    const speechHighlightRef = useRef(null);

    const clearSpeechHighlight = useCallback(() => {
        const current = speechHighlightRef.current;
        speechHighlightRef.current = null;
        if (!current) return;
        try {
            current.cleanup?.();
        } catch {
            /* 文档/视图已销毁时忽略 */
        }
    }, []);

    useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
    useEffect(() => { onCacheUpdatedRef.current = onCacheUpdated; }, [onCacheUpdated]);
    useEffect(() => {
        if (!notice) return undefined;
        const timer = window.setTimeout(() => setNotice(''), 2800);
        return () => window.clearTimeout(timer);
    }, [notice]);

    const pushProgress = useCallback(({cfi, href, title, pct, force = false, allowFinish = true}) => {
        const now = Date.now();
        const cleanPct = safeProgress(pct);
        const last = lastReportRef.current;
        if (!force && last.cfi === (cfi || '') && last.progress === cleanPct && now - last.ts < 900) return;
        lastReportRef.current = {cfi: cfi || '', progress: cleanPct, ts: now};
        const patch = {
            progress: cleanPct,
            readCfi: cfi || null,
            readCfiVersion: cfi ? book.version : null,
            readChapter: title || null,
            lastReadAt: now,
        };
        if (allowFinish && cleanPct >= 100) {
            patch.status = 'read';
            patch.finishedAt = now;
        }
        onProgressRef.current?.(book.r2Key, patch);
    }, [book.r2Key, book.version]);

    const currentTocTitle = useCallback((href, spineIndex) => {
        const normalized = normalizeHref(href);
        const items = tocRef.current || [];
        const match = items.find((item) => normalizeHref(item.href) === normalized);
        if (match) return match.label;
        return spineIndex >= 0 ? `第 ${spineIndex + 1} 章` : book.title;
    }, [book.title]);

    /** 阅读器内听书入口：同一本书暂停/继续，否则从当前章节开始听 */
    const toggleSpeech = useCallback(() => {
        if (speechForBook && speech.status !== 'idle') {
            toggleSpeechPlayback();
            return;
        }
        const last = lastReportRef.current;
        const cfi = last.cfi || book.readCfi || '';
        const pct = last.progress >= 0 ? last.progress : progress;
        void startBookSpeech(
            {
                ...book,
                progress: pct,
                readCfi: cfi || null,
                readCfiVersion: cfi ? book.version : null,
            },
            {startIndex: chapterIndexRef.current, readCfi: cfi || null},
        );
    }, [book, progress, speech.status, speechForBook]);

    // 听书跟随：定位到当前朗读句并高亮，随句子/章节切换自动滚动
    useEffect(() => {
        const rendition = renditionRef.current;
        const ebook = ebookRef.current;
        const viewer = viewerRef.current;
        if (loading || error || !rendition || !ebook || !viewer) return undefined;
        if (!speechForBook || speechStatus === 'idle') {
            clearSpeechHighlight();
            return undefined;
        }
        const chapterIndex = Number(speech.chapterIndex);
        const chunkIndex = Number(speech.chunkIndex);
        if (!Number.isFinite(chapterIndex) || chapterIndex < 0
            || !Number.isFinite(chunkIndex) || chunkIndex < 0) {
            return undefined;
        }
        let cancelled = false;
        const waitFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
        const run = async () => {
            clearSpeechHighlight();
            let view = findEpubSpeechView(rendition, chapterIndex);
            if (!view || !view.displayed || !view.contents?.document) {
                const href = String(ebook.spine?.get?.(chapterIndex)?.href || chapterIndex);
                try {
                    await rendition.display(href || chapterIndex);
                } catch {
                    return;
                }
                if (cancelled) return;
                for (let attempt = 0; attempt < 12; attempt += 1) {
                    await waitFrame();
                    if (cancelled) return;
                    view = findEpubSpeechView(rendition, chapterIndex);
                    if (view?.displayed && view.contents?.document) break;
                }
            }
            if (cancelled) return;
            const contents = view?.contents;
            const doc = contents?.document;
            if (!doc) return;
            const title = speech.chapterTitle || currentTocTitle('', chapterIndex);
            const chunks = epubSpeechChunks(doc, title);
            const chunk = chunks[chunkIndex];
            let range = null;
            if (chunk && chunk.start != null && chunk.end != null) {
                range = domRangeForTextOffsets(epubDocumentBody(doc), chunk.start, chunk.end);
            }
            if (range) {
                const cleanup = applyEpubSpeechHighlight(range, view);
                if (cleanup) speechHighlightRef.current = {cleanup};
            }
            scrollEpubRangeIntoView(rendition, viewer, contents, range, view?.element);
        };
        void run();
        return () => {
            cancelled = true;
        };
    }, [
        speechForBook,
        speechStatus,
        speech.chapterIndex,
        speech.chunkIndex,
        speech.chapterTitle,
        speech.reveal?.token,
        loading,
        error,
        clearSpeechHighlight,
        currentTocTitle,
    ]);

    const updateContentsStyles = useCallback(() => {
        const rendition = renditionRef.current;
        if (!rendition) return;
        try {
            const contents = rendition.getContents ? rendition.getContents() : [];
            for (const item of contents) applyContentsStyle(item, prefsRef.current);
        } catch {
            /* 忽略样式刷新的瞬时错误 */
        }
    }, [prefsRef]);

    useEffect(() => {
        updateContentsStyles();
    }, [prefs, updateContentsStyles]);

    const scrollPage = useCallback((direction) => {
        const rendition = renditionRef.current;
        if (!rendition) return;
        const manager = rendition.manager;
        const container = manager?.container || viewerRef.current;
        if (!container) return;
        const page = Math.max(160, (container.clientHeight || window.innerHeight) * 0.82);
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        if (direction > 0) {
            if (container.scrollTop < maxScroll - 8) {
                container.scrollBy({top: page, behavior: 'smooth'});
            } else {
                rendition.next();
            }
        } else if (container.scrollTop > 8) {
            container.scrollBy({top: -page, behavior: 'smooth'});
        } else {
            rendition.prev();
        }
    }, []);

    keyHandlerRef.current = (event) => {
        if (!event || event.defaultPrevented) return;
        if (event.key === 'Escape') {
            if (menuOpen) {
                event.preventDefault();
                setMenuOpen(false);
            } else if (tocOpen) {
                event.preventDefault();
                setTocOpen(false);
            }
            return;
        }
        if (loading || error || settingsOpen || tocOpen || menuOpen) return;
        if (shouldIgnoreReaderNav(event)) return;
        const container = renditionRef.current?.manager?.container || viewerRef.current;
        if (!container) return;
        const key = event.key;
        const scrollSmall = (delta) => {
            container.scrollBy({top: delta, behavior: 'smooth'});
        };
        if (key === 'ArrowLeft' || key === 'PageUp') {
            event.preventDefault();
            scrollPage(-1);
        } else if (key === 'ArrowRight' || key === 'PageDown') {
            event.preventDefault();
            scrollPage(1);
        } else if (key === ' ' || key === 'Spacebar') {
            event.preventDefault();
            scrollPage(event.shiftKey ? -1 : 1);
        } else if (key === 'ArrowUp') {
            event.preventDefault();
            scrollSmall(-120);
        } else if (key === 'ArrowDown') {
            event.preventDefault();
            scrollSmall(120);
        }
    };

    useEffect(() => {
        const onKey = (event) => keyHandlerRef.current?.(event);
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    const exitingRef = useRef(false);
    const closeReader = useCallback(() => {
        if (exitingRef.current) return;
        exitingRef.current = true;
        const last = lastReportRef.current;
        onProgressRef.current?.(book.r2Key, {
            progress: safeProgress(last.progress >= 0 ? last.progress : progress),
            readCfi: last.cfi || book.readCfi || null,
            readCfiVersion: book.version,
            readChapter: chapterTitle || null,
            lastReadAt: Date.now(),
        });
        onClose?.();
    }, [book.r2Key, book.version, book.readCfi, chapterTitle, progress, onClose]);

    useAndroidBack(() => {
        if (settingsOpen) {
            setSettingsOpen(false);
            return true;
        }
        if (tocOpen) {
            setTocOpen(false);
            return true;
        }
        if (menuOpen) {
            setMenuOpen(false);
            return true;
        }
        closeReader();
        return true;
    }, {priority: 50});

    // EPUB 加载、渲染、进度恢复与清理
    useEffect(() => {
        let cancelled = false;
        let rendition = null;
        let ebook = null;
        exitingRef.current = false;
        chapterIndexRef.current = 0;
        clearSpeechHighlight();
        setLoading(true);
        setLoadingText('正在加载书籍…');
        setError('');
        setToc([]);
        tocRef.current = [];
        setChapterTitle('');
        setActiveHref('');
        lastReportRef.current = {cfi: '', progress: -1, ts: 0};
        hasRelocatedRef.current = false;

        (async () => {
            try {
                const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
                if (cancelled) return;
                if (!bytes) throw new Error('读取书籍文件失败');
                const buffer = bytes instanceof ArrayBuffer
                    ? bytes
                    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                setLoadingText('正在解析 EPUB…');
                ebook = ePub(buffer, {openAs: 'binary'});
                await ebook.ready;
                if (cancelled) return;
                const navigation = await ebook.loaded.navigation.catch(() => null);
                if (cancelled) return;
                const tocItems = flattenToc(navigation?.toc || []);
                tocRef.current = tocItems;
                setToc(tocItems);
                const viewer = viewerRef.current;
                if (!viewer) throw new Error('阅读区域尚未就绪');
                viewer.innerHTML = '';
                rendition = ebook.renderTo(viewer, {
                    width: '100%',
                    height: '100%',
                    manager: 'continuous',
                    flow: 'scrolled',
                    spread: 'none',
                    allowScriptedContent: false,
                });
                renditionRef.current = rendition;
                ebookRef.current = ebook;

                rendition.hooks.content.register((contents) => {
                    if (cancelled) return;
                    applyContentsStyle(contents, prefsRef.current);
                    fixContentImages(ebook, contents, rendition, () => cancelled);
                    try {
                        const doc = contents.document;
                        doc.addEventListener('click', (event) => {
                            if (cancelled) return;
                            const selection = doc.defaultView?.getSelection?.()?.toString?.();
                            if (selection && selection.trim()) return;
                            if (event.target?.closest?.('a')) return;
                            const width = doc.documentElement?.clientWidth || contents.window?.innerWidth || window.innerWidth;
                            const x = event.clientX;
                            if (x < width * 0.28) zoneHandlerRef.current?.('left');
                            else if (x > width * 0.72) zoneHandlerRef.current?.('right');
                            else zoneHandlerRef.current?.('center');
                        });
                        doc.addEventListener('keydown', (event) => keyHandlerRef.current?.(event));
                    } catch {
                        /* 忽略点击区域绑定失败 */
                    }
                });

                setLoadingText('正在恢复阅读位置…');
                const cacheKey = locationsCacheKey(book);
                let locationsReady = false;
                try {
                    const raw = await api.cacheGet(cacheKey);
                    if (raw) {
                        const cached = JSON.parse(raw);
                        if (Array.isArray(cached) && cached.length > 0) {
                            ebook.locations.load(cached);
                            locationsRef.current = ebook.locations;
                            locationsReady = true;
                        }
                    }
                } catch {
                    /* 定位缓存不可用时忽略，之后在后台重新生成 */
                }
                if (cancelled) return;

                rendition.on('resized', () => {
                    refreshRenderedImageLimits(rendition, () => cancelled);
                });

                rendition.on('relocated', (location) => {
                    if (cancelled || !location?.start) return;
                    const start = location.start;
                    const cfi = start.cfi || '';
                    const href = start.href || '';
                    const spineIndex = Number.isFinite(Number(start.index)) ? Number(start.index) : 0;
                    const isInitialRelocation = !hasRelocatedRef.current;
                    hasRelocatedRef.current = true;
                    const pct = progressForLocation(rendition, ebook, location, initialRef.current.progress);
                    const title = currentTocTitle(href, spineIndex);
                    setProgress(pct);
                    chapterIndexRef.current = spineIndex;
                    setChapterTitle(title);
                    setActiveHref(href);
                    // 首次定位（打开书籍时自动恢复位置）不直接把书标记为已读。
                    pushProgress({cfi, href, title, pct, allowFinish: !isInitialRelocation});
                });

                const initial = initialRef.current;
                let target = null;
                if (initial.readCfi && (!initial.readCfiVersion || initial.readCfiVersion === book.version)) {
                    target = initial.readCfi;
                } else if (initial.progress > 0 && locationsRef.current) {
                    try {
                        target = locationsRef.current.cfiFromPercentage(clamp(initial.progress / 100, 0, 1));
                    } catch {
                        target = null;
                    }
                }
                let displayed = false;
                let displayedCfi = '';
                if (target) {
                    try {
                        await rendition.display(target);
                        displayed = true;
                        displayedCfi = target;
                    } catch {
                        displayed = false;
                    }
                }
                if (!displayed && initial.progress > 0 && locationsRef.current) {
                    try {
                        const fallbackCfi = locationsRef.current.cfiFromPercentage(clamp(initial.progress / 100, 0, 1));
                        if (fallbackCfi && fallbackCfi !== target) {
                            await rendition.display(fallbackCfi);
                            displayed = true;
                            displayedCfi = fallbackCfi;
                        }
                    } catch {
                        displayed = false;
                    }
                }
                if (!displayed && initial.progress > 0 && !locationsRef.current) {
                    // 定位点尚未就绪（首次打开且缓存缺失）时按章节比例先恢复大致位置，不阻塞阅读
                    const total = ebook.spine?.length || 0;
                    if (total > 0) {
                        const index = clamp(Math.floor((initial.progress / 100) * total), 0, total - 1);
                        try {
                            await rendition.display(index);
                            displayed = true;
                        } catch {
                            displayed = false;
                        }
                    }
                }
                if (!displayed) await rendition.display();
                if (cancelled) return;
                setLoading(false);
                const firstLocation = rendition.location;
                const firstPct = firstLocation?.start
                    ? progressForLocation(rendition, ebook, firstLocation, initial.progress)
                    : initial.progress;
                setProgress(firstPct);
                // 首次打开时确保状态从 unread 变为 reading 并保存最近阅读时间。
                pushProgress({
                    cfi: firstLocation?.start?.cfi || displayedCfi || '',
                    href: firstLocation?.start?.href || '',
                    title: currentTocTitle(firstLocation?.start?.href || '', Number(firstLocation?.start?.index) || 0),
                    pct: firstPct,
                    force: true,
                    allowFinish: false,
                });
                if (!locationsReady) {
                    // 后台生成并缓存定位点，生成完成后刷新百分比，避免阻塞打开速度
                    void (async () => {
                        try {
                            const generated = await generateLocations(ebook, () => cancelled);
                            if (cancelled || !generated) return;
                            locationsRef.current = ebook.locations;
                            api.cacheSet(cacheKey, JSON.stringify(generated)).catch(() => {});
                            const current = rendition.location;
                            if (!current?.start) return;
                            const pct = progressForLocation(rendition, ebook, current, initial.progress);
                            setProgress(pct);
                            const href = current.start.href || '';
                            const spineIndex = Number.isFinite(Number(current.start.index)) ? Number(current.start.index) : 0;
                            pushProgress({
                                cfi: current.start.cfi || '',
                                href,
                                title: currentTocTitle(href, spineIndex),
                                pct,
                            });
                        } catch {
                            /* 后台定位失败不影响正常阅读 */
                        }
                    })();
                }
                onCacheUpdatedRef.current?.(book.id);
            } catch (err) {
                if (!cancelled) {
                    setLoading(false);
                    setError(errorText(err));
                }
            }
        })();

        return () => {
            cancelled = true;
            try { rendition?.destroy(); } catch { /* ignore */ }
            try { ebook?.destroy(); } catch { /* ignore */ }
            renditionRef.current = null;
            ebookRef.current = null;
            locationsRef.current = null;
            clearSpeechHighlight();
            if (viewerRef.current) viewerRef.current.innerHTML = '';
        };
    }, [book.id, book.path, book.version, book.format, reloadKey, currentTocTitle, pushProgress, clearSpeechHighlight]);

    zoneHandlerRef.current = (zone) => {
        if (zone === 'center') {
            setControlsVisible((visible) => !visible);
            return;
        }
        if (zone === 'left') scrollPage(-1);
        else if (zone === 'right') scrollPage(1);
    };

    const handleTocSelect = async (item) => {
        setTocOpen(false);
        if (speechForBook) stopSpeech();
        const rendition = renditionRef.current;
        if (!rendition) return;
        try {
            await rendition.display(item.href);
        } catch (err) {
            setNotice(`打开章节失败：${errorText(err)}`);
        }
    };

    const retry = () => {
        if (error && /EPUB|解析/.test(error)) {
            api.bookRemoveCache(book.id).catch(() => {});
        }
        setReloadKey((key) => key + 1);
    };

    return createPortal(
        <div className="reader-overlay" style={themeStyle(theme)}>
            <ReaderTopBar
                book={book}
                chapterTitle={chapterTitle}
                controlsVisible={controlsVisible}
                menuOpen={menuOpen}
                onToggleMenu={() => { setMenuOpen((v) => !v); }}
                onCloseMenu={() => setMenuOpen(false)}
                onBack={closeReader}
                onOpenToc={() => setTocOpen(true)}
                onOpenSettings={() => setSettingsOpen(true)}
                theme={theme}
                speechAvailable={speechAvailable}
                speechActive={speechActiveHere}
                speechStatus={speechStatus}
                onSpeechToggle={toggleSpeech}
            />
            {speechVisible ? <ReaderSpeechMiniBar theme={theme}/> : null}
            <div className="reader-stage" style={{background: theme.bg}}>
                <div
                    ref={viewerRef}
                    className="reader-viewport"
                    style={{paddingLeft: marginOf(prefs.margin), paddingRight: marginOf(prefs.margin)}}
                />
                {loading ? <ReaderLoading text={loadingText}/> : null}
                {!loading && error ? <ReaderError error={error} onRetry={retry} onClose={closeReader}/> : null}
                {notice ? <div className="reader-toast">{notice}</div> : null}
            </div>
            <ReaderTocDrawer
                open={tocOpen}
                book={book}
                toc={toc}
                activeHref={activeHref}
                progress={safeProgress(progress)}
                onSelect={handleTocSelect}
                onClose={() => setTocOpen(false)}
            />
            <ReaderSettingsModal
                open={settingsOpen}
                prefs={prefs}
                onChange={updatePrefs}
                onClose={() => setSettingsOpen(false)}
            />
        </div>,
        readerPortalTarget(),
    );
}

function segmentTextPoint(segments, offset, isEnd) {
    if (!segments.length) return null;
    if (!isEnd) {
        for (const seg of segments) {
            if (offset >= seg.start && offset < seg.end) {
                return {node: seg.node, offset: offset - seg.start};
            }
        }
        const next = segments.find((seg) => seg.start >= offset);
        if (next) return {node: next.node, offset: 0};
        return null;
    }
    for (const seg of segments) {
        if (offset > seg.start && offset <= seg.end) {
            return {node: seg.node, offset: offset - seg.start};
        }
    }
    let prev = null;
    for (const seg of segments) {
        if (seg.end <= offset) prev = seg;
        else break;
    }
    if (prev) return {node: prev.node, offset: String(prev.node.nodeValue || '').length};
    const next = segments.find((seg) => seg.start >= offset);
    if (next) return {node: next.node, offset: 0};
    return null;
}

function PdfPage({
    pdf,
    pageIndex,
    width,
    height,
    pixelRatio,
    onError,
    speechActive = false,
    speechChunkIndex = -1,
}) {
    const canvasRef = useRef(null);
    const textLayerRef = useRef(null);
    const textItemsRef = useRef([]);
    const textSpansRef = useRef([]);
    const [layerVersion, setLayerVersion] = useState(0);
    const [highlightRects, setHighlightRects] = useState([]);

    useEffect(() => {
        let cancelled = false;
        let task = null;
        const canvas = canvasRef.current;
        if (!pdf || !canvas) return undefined;

        (async () => {
            try {
                const page = await pdf.getPage(pageIndex + 1);
                if (cancelled) return;
                const baseViewport = page.getViewport({scale: 1});
                const scale = (width / baseViewport.width) * pixelRatio;
                const viewport = page.getViewport({scale});
                canvas.width = Math.max(1, Math.floor(viewport.width));
                canvas.height = Math.max(1, Math.floor(viewport.height));
                const context = canvas.getContext('2d', {alpha: false});
                task = page.render({canvasContext: context, viewport});
                await task.promise;
            } catch (err) {
                if (cancelled || err?.name === 'RenderingCancelledException') return;
                onError?.(err);
            }
        })();

        return () => {
            cancelled = true;
            try { task?.cancel(); } catch { /* ignore */ }
        };
    }, [pdf, pageIndex, width, height, pixelRatio, onError]);

    // 透明文本层用于取得逐字坐标，以高亮当前朗读句
    useEffect(() => {
        let cancelled = false;
        let layer = null;
        const container = textLayerRef.current;
        if (!pdf || !container) return undefined;
        container.innerHTML = '';
        container.style.removeProperty('--scale-factor');
        textItemsRef.current = [];
        textSpansRef.current = [];
        setHighlightRects([]);
        setLayerVersion((value) => value + 1);

        (async () => {
            try {
                const page = await pdf.getPage(pageIndex + 1);
                if (cancelled) return;
                const baseViewport = page.getViewport({scale: 1});
                const cssScale = width / (baseViewport.width || 1);
                const viewport = page.getViewport({scale: cssScale});
                const textContent = await page.getTextContent();
                if (cancelled) return;
                const TextLayer = pdfjsLib.TextLayer;
                if (!TextLayer) return;
                container.style.setProperty('--scale-factor', String(cssScale));
                layer = new TextLayer({textContentSource: textContent, container, viewport});
                await layer.render();
                if (cancelled) {
                    try { layer.cancel?.(); } catch { /* ignore */ }
                    return;
                }
                textItemsRef.current = textContent.items || [];
                textSpansRef.current = layer.textDivs || [];
                setLayerVersion((value) => value + 1);
            } catch {
                /* 文本层失败时保持纯图片渲染 */
            }
        })();

        return () => {
            cancelled = true;
            try { layer?.cancel?.(); } catch { /* ignore */ }
            container.innerHTML = '';
        };
    }, [pdf, pageIndex, width, height]);

    useEffect(() => {
        const container = textLayerRef.current;
        if (!container) return;
        if (!speechActive || speechChunkIndex < 0 || !layerVersion) {
            setHighlightRects((prev) => (prev.length ? [] : prev));
            return;
        }
        const items = textItemsRef.current;
        const spans = textSpansRef.current;
        if (!items.length || !spans.length) return;
        const pageText = pdfPageTextFromItems(items);
        const segments = [];
        for (const part of pageText.segments) {
            const span = spans[part.ordinal];
            if (span?.firstChild) {
                segments.push({start: part.start, end: part.end, node: span.firstChild});
            }
        }
        const chunks = splitSpeechTextDetailed(pageText.text);
        const chunk = chunks[speechChunkIndex];
        if (!chunk) {
            setHighlightRects((prev) => (prev.length ? [] : prev));
            return;
        }
        const from = segmentTextPoint(segments, chunk.start, false);
        const to = segmentTextPoint(segments, chunk.end, true);
        if (!from || !to) {
            setHighlightRects((prev) => (prev.length ? [] : prev));
            return;
        }
        const slot = container.closest('.pdf-page-slot');
        let rects = [];
        let slotRect = null;
        try {
            const doc = container.ownerDocument;
            const range = doc.createRange();
            range.setStart(from.node, from.offset);
            range.setEnd(to.node, to.offset);
            const rawRects = Array.from(range.getClientRects())
                .filter((rect) => rect.width > 0 && rect.height > 0);
            slotRect = slot?.getBoundingClientRect?.() || container.getBoundingClientRect();
            rects = rawRects.map((rect) => ({
                left: rect.left - slotRect.left,
                top: rect.top - slotRect.top,
                width: rect.width,
                height: rect.height,
            }));
        } catch {
            rects = [];
        }
        setHighlightRects(rects);
        if (!rects.length) return;
        const stage = slot?.closest?.('.pdf-stage');
        if (!stage || !slotRect) return;
        const stageRect = stage.getBoundingClientRect();
        const minTop = Math.min(...rects.map((rect) => rect.top));
        const maxBottom = Math.max(...rects.map((rect) => rect.top + rect.height));
        const top = stage.scrollTop + (slotRect.top - stageRect.top) + minTop;
        const bottom = stage.scrollTop + (slotRect.top - stageRect.top) + maxBottom;
        const viewHeight = stage.clientHeight || window.innerHeight || 1;
        const comfortTop = stage.scrollTop + viewHeight * 0.2;
        const comfortBottom = stage.scrollTop + viewHeight * 0.78;
        const desiredTop = Math.max(0, top - viewHeight * 0.32);
        let desiredLeft = stage.scrollLeft;
        if (stage.scrollWidth > stage.clientWidth + 2) {
            const minLeft = Math.min(...rects.map((rect) => rect.left));
            const maxRight = Math.max(...rects.map((rect) => rect.left + rect.width));
            const left = stage.scrollLeft + (slotRect.left - stageRect.left) + minLeft;
            const right = stage.scrollLeft + (slotRect.left - stageRect.left) + maxRight;
            const viewWidth = stage.clientWidth || window.innerWidth || 1;
            if (left < stage.scrollLeft + 12 || right > stage.scrollLeft + viewWidth - 12) {
                desiredLeft = Math.max(0, left - viewWidth * 0.12);
            }
        }
        const verticalOk = top >= comfortTop && bottom <= comfortBottom;
        const horizontalOk = Math.abs(desiredLeft - stage.scrollLeft) < 1;
        if (verticalOk && horizontalOk) return;
        const behavior = Math.abs(desiredTop - stage.scrollTop) > viewHeight * 2 ? 'auto' : 'smooth';
        try {
            stage.scrollTo({top: verticalOk ? stage.scrollTop : desiredTop, left: desiredLeft, behavior});
        } catch {
            if (!verticalOk) stage.scrollTop = desiredTop;
            stage.scrollLeft = desiredLeft;
        }
    }, [speechActive, speechChunkIndex, layerVersion]);

    return (
        <>
            <canvas ref={canvasRef} className="pdf-canvas" style={{width: `${width}px`, height: `${height}px`}}/>
            <div ref={textLayerRef} className="pdf-text-layer" aria-hidden="true"/>
            {highlightRects.length ? (
                <div className="pdf-speech-highlights" aria-hidden="true">
                    {highlightRects.map((rect, index) => (
                        <div
                            key={index}
                            className="pdf-speech-highlight"
                            style={{
                                left: `${rect.left}px`,
                                top: `${rect.top}px`,
                                width: `${rect.width}px`,
                                height: `${rect.height}px`,
                            }}
                        />
                    ))}
                </div>
            ) : null}
        </>
    );
}

function PdfReader({book, onProgress, onClose, onCacheUpdated}) {
    const [loading, setLoading] = useState(true);
    const [loadingText, setLoadingText] = useState('正在打开 PDF…');
    const [error, setError] = useState('');
    const [reloadKey, setReloadKey] = useState(0);
    const [pageIndex, setPageIndex] = useState(0);
    const [pageCount, setPageCount] = useState(0);
    const [pageSizes, setPageSizes] = useState(null);
    const [stageWidth, setStageWidth] = useState(() => pdfStageWidthFor(window.innerWidth || 800));
    const [zoom, setZoom] = useState(1);
    const [compact, setCompact] = useState(() => (
        typeof window !== 'undefined'
        && !!window.matchMedia?.('(max-width: 760px), (pointer: coarse)').matches
    ));
    const [chromeHidden, setChromeHidden] = useState(false);
    const [jumpOpen, setJumpOpen] = useState(false);
    const [pinchPreview, setPinchPreview] = useState(0);
    const [renderRange, setRenderRange] = useState({start: 0, end: 0});
    const [speechAvailable] = useState(() => speechSupported());
    const speech = useSpeechPlayer();
    const speechForBook = speech.book?.id === book.id;
    const speechStatus = speechForBook && speech.status !== 'idle' ? speech.status : 'idle';
    const speechVisible = !!speech.book && (speech.status !== 'idle' || speech.starting);
    // 听书条已提供暂停/继续按钮时，隐藏顶栏重复的听书入口
    const speechActiveHere = speechForBook && (speechStatus !== 'idle' || speech.starting);
    const stageRef = useRef(null);
    const pagesRef = useRef(null);
    const slotsRef = useRef([]);
    const pdfRef = useRef(null);
    const frameRef = useRef(0);
    const currentPageRef = useRef(0);
    const pendingScrollRef = useRef(null);
    const keyHandlerRef = useRef(null);
    const onProgressRef = useRef(onProgress);
    const onCacheUpdatedRef = useRef(onCacheUpdated);
    const lastReportRef = useRef({progress: -1, ts: 0});
    const initialRef = useRef({progress: safeProgress(book.progress)});
    const zoomRef = useRef(1);
    const applyZoomRef = useRef(null);
    const compactRef = useRef(compact);
    const zoomAnchorRef = useRef(null);

    useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
    useEffect(() => { onCacheUpdatedRef.current = onCacheUpdated; }, [onCacheUpdated]);
    useEffect(() => { zoomRef.current = zoom; }, [zoom]);
    useEffect(() => { compactRef.current = compact; }, [compact]);
    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return undefined;
        const query = window.matchMedia('(max-width: 760px), (pointer: coarse)');
        const update = () => setCompact(!!query.matches);
        update();
        query.addEventListener?.('change', update);
        return () => query.removeEventListener?.('change', update);
    }, []);

    const applyZoom = useCallback((nextZoom, anchorStageX, anchorStageY) => {
        const value = clamp(Math.round(Number(nextZoom) * 100) / 100, 1, 3);
        const current = zoomRef.current;
        if (!Number.isFinite(value) || Math.abs(value - current) < 0.01) return;
        const stage = stageRef.current;
        if (!stage) return;
        const active = clamp(currentPageRef.current, 0, Math.max(0, pageCount - 1));
        const slot = slotsRef.current[active];
        const stageRect = stage.getBoundingClientRect();
        const sx = anchorStageX ?? stage.clientWidth / 2;
        const sy = anchorStageY ?? stage.clientHeight / 2;
        if (slot) {
            const slotRect = slot.getBoundingClientRect();
            const slotLeft = slotRect.left - stageRect.left + stage.scrollLeft;
            const slotTop = slotRect.top - stageRect.top + stage.scrollTop;
            zoomAnchorRef.current = {
                index: active,
                relX: (stage.scrollLeft + sx - slotLeft) / current,
                relY: (stage.scrollTop + sy - slotTop) / current,
                viewportX: sx,
                viewportY: sy,
            };
        } else {
            zoomAnchorRef.current = null;
        }
        zoomRef.current = value;
        setZoom(value);
    }, [pageCount]);
    applyZoomRef.current = applyZoom;

    useEffect(() => {
        const anchor = zoomAnchorRef.current;
        if (!anchor || !pageSizes) return undefined;
        zoomAnchorRef.current = null;
        const raf = requestAnimationFrame(() => {
            const stage = stageRef.current;
            const slot = slotsRef.current[anchor.index];
            if (!stage || !slot) return;
            const stageRect = stage.getBoundingClientRect();
            const slotRect = slot.getBoundingClientRect();
            const slotLeft = slotRect.left - stageRect.left + stage.scrollLeft;
            const slotTop = slotRect.top - stageRect.top + stage.scrollTop;
            const targetLeft = slotLeft + anchor.relX * zoom;
            const targetTop = slotTop + anchor.relY * zoom;
            stage.scrollLeft = Math.max(0, targetLeft - anchor.viewportX);
            stage.scrollTop = Math.max(0, targetTop - anchor.viewportY);
        });
        return () => cancelAnimationFrame(raf);
    }, [zoom, pageSizes]);

    const pushProgress = useCallback((pct, force = false) => {
        const clean = safeProgress(pct);
        const now = Date.now();
        const last = lastReportRef.current;
        if (!force && last.progress === clean && now - last.ts < 900) return;
        lastReportRef.current = {progress: clean, ts: now};
        const patch = {
            progress: clean,
            readCfi: null,
            readCfiVersion: null,
            readChapter: null,
            lastReadAt: now,
        };
        const total = pdfRef.current?.numPages || 0;
        if (clean >= 100 && total > 1) {
            patch.status = 'read';
            patch.finishedAt = now;
        }
        onProgressRef.current?.(book.r2Key, patch);
    }, [book.r2Key]);

    const handlePageError = useCallback((err) => {
        setError(errorText(err));
    }, []);

    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return undefined;
        const updateWidth = () => {
            const width = stage.clientWidth || window.innerWidth || 800;
            setStageWidth(pdfStageWidthFor(width));
        };
        updateWidth();
        const observer = new ResizeObserver(updateWidth);
        observer.observe(stage);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        let cancelled = false;
        let pdf = null;
        let loadingTask = null;
        let worker = null;
        setLoading(true);
        setLoadingText('正在加载 PDF…');
        setError('');
        setPageCount(0);
        setPageIndex(0);
        setPageSizes(null);
        setZoom(1);
        zoomRef.current = 1;
        setChromeHidden(false);
        setJumpOpen(false);
        setPinchPreview(0);
        zoomAnchorRef.current = null;
        setRenderRange({start: 0, end: 0});
        currentPageRef.current = 0;
        pendingScrollRef.current = null;
        lastReportRef.current = {progress: -1, ts: 0};

        (async () => {
            try {
                const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
                if (cancelled) return;
                if (!bytes) throw new Error('读取 PDF 文件失败');
                const buffer = bytes instanceof ArrayBuffer
                    ? new Uint8Array(bytes)
                    : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                setLoadingText('正在解析 PDF…');
                worker = new PdfWorker();
                pdfjsLib.GlobalWorkerOptions.workerPort = worker;
                loadingTask = pdfjsLib.getDocument({data: buffer});
                pdf = await loadingTask.promise;
                if (cancelled) {
                    pdf.destroy().catch(() => {});
                    return;
                }
                pdfRef.current = pdf;
                const total = pdf.numPages || 0;
                if (total <= 0) throw new Error('PDF 没有可显示的页面');

                // 先取全部页面尺寸，连续滚动时占位高度稳定，不会因懒加载跳动
                const sizes = new Array(total);
                const chunkSize = 12;
                for (let start = 0; start < total; start += chunkSize) {
                    if (cancelled) return;
                    const end = Math.min(total, start + chunkSize);
                    await Promise.all(Array.from({length: end - start}, (_, offset) => {
                        const index = start + offset;
                        return pdf.getPage(index + 1).then((page) => {
                            const viewport = page.getViewport({scale: 1});
                            sizes[index] = {width: viewport.width, height: viewport.height};
                        });
                    }));
                    setLoadingText(`正在准备页面 ${end} / ${total}…`);
                }
                if (cancelled) return;

                const startPage = initialRef.current.progress > 0
                    ? clamp(Math.round((initialRef.current.progress / 100) * (total - 1)), 0, total - 1)
                    : 0;
                currentPageRef.current = startPage;
                pendingScrollRef.current = startPage;
                setPageSizes(sizes);
                setPageCount(total);
                setPageIndex(startPage);
                setRenderRange({
                    start: Math.max(0, startPage - 1),
                    end: Math.min(total - 1, startPage + 1),
                });
                setLoading(false);
                pushProgress(total <= 1 ? 100 : (startPage / (total - 1)) * 100, true);
                onCacheUpdatedRef.current?.(book.id);
            } catch (err) {
                if (!cancelled) {
                    setLoading(false);
                    setError(errorText(err));
                }
            }
        })();

        return () => {
            cancelled = true;
            try { pdf?.destroy(); } catch { /* ignore */ }
            try { loadingTask?.destroy(); } catch { /* ignore */ }
            try { worker?.terminate(); } catch { /* ignore */ }
            pdfRef.current = null;
        };
    }, [book.id, book.path, book.version, book.format, reloadKey, pushProgress]);

    // 移动端手势：双指缩放、双击切换缩放、单击显隐工具栏
    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return undefined;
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
                setPinchPreview(previewValue);
            });
        };
        const onTouchStart = (event) => {
            if (event.touches.length === 2) {
                if (tapTimer) {
                    window.clearTimeout(tapTimer);
                    tapTimer = 0;
                }
                singleStart = null;
                lastTap = null;
                pinching = true;
                pinchStartDistance = Math.max(1, distance(event.touches[0], event.touches[1]));
                pinchStartZoom = zoomRef.current;
                pinchZoom = pinchStartZoom;
                lastCx = (event.touches[0].clientX + event.touches[1].clientX) / 2;
                lastCy = (event.touches[0].clientY + event.touches[1].clientY) / 2;
                publishPreview(pinchZoom);
                if (event.cancelable) event.preventDefault();
                return;
            }
            if (event.touches.length === 1 && !pinching) {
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
                    if (tapTimer) {
                        window.clearTimeout(tapTimer);
                        tapTimer = 0;
                        lastTap = null;
                    }
                }
            }
        };
        const finishPinch = () => {
            pinching = false;
            publishPreview(0);
            if (Math.abs(pinchZoom - zoomRef.current) > 0.02) {
                const rect = stage.getBoundingClientRect();
                applyZoomRef.current?.(pinchZoom, lastCx - rect.left, lastCy - rect.top);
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
            if (moved > 12 || elapsed > 500) return;
            if (!compactRef.current) return;
            const now = Date.now();
            if (lastTap && now - lastTap.time < 320
                && Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) < 44) {
                if (tapTimer) {
                    window.clearTimeout(tapTimer);
                    tapTimer = 0;
                }
                lastTap = null;
                const rect = stage.getBoundingClientRect();
                const nextZoom = zoomRef.current > 1.05 ? 1 : 2;
                applyZoomRef.current?.(nextZoom, touch.clientX - rect.left, touch.clientY - rect.top);
                return;
            }
            lastTap = {x: touch.clientX, y: touch.clientY, time: now};
            tapTimer = window.setTimeout(() => {
                tapTimer = 0;
                lastTap = null;
                if (compactRef.current) setChromeHidden((value) => !value);
            }, 300);
        };
        const onTouchCancel = () => {
            singleStart = null;
            if (pinching) finishPinch();
        };
        stage.addEventListener('touchstart', onTouchStart, {passive: false});
        stage.addEventListener('touchmove', onTouchMove, {passive: false});
        stage.addEventListener('touchend', onTouchEnd, {passive: false});
        stage.addEventListener('touchcancel', onTouchCancel, {passive: false});
        return () => {
            if (tapTimer) window.clearTimeout(tapTimer);
            if (previewRaf) cancelAnimationFrame(previewRaf);
            stage.removeEventListener('touchstart', onTouchStart);
            stage.removeEventListener('touchmove', onTouchMove);
            stage.removeEventListener('touchend', onTouchEnd);
            stage.removeEventListener('touchcancel', onTouchCancel);
        };
    }, []);

    useEffect(() => {
        if (loading || error || !pageSizes || pageCount <= 0) return undefined;
        const stage = stageRef.current;
        const pagesEl = pagesRef.current;
        if (!stage || !pagesEl) return undefined;

        const measure = () => {
            frameRef.current = 0;
            const slots = slotsRef.current;
            if (!slots.length) return;
            const stageRect = stage.getBoundingClientRect();
            const viewTop = stage.scrollTop;
            const viewHeight = stage.clientHeight || 1;
            const viewBottom = viewTop + viewHeight;
            const slotsTop = slots.map((el) => (
                el ? el.getBoundingClientRect().top - stageRect.top + viewTop : 0
            ));
            let first = -1;
            let last = -1;
            for (let i = 0; i < slots.length; i++) {
                const el = slots[i];
                if (!el) continue;
                const top = slotsTop[i];
                const bottom = top + el.offsetHeight;
                if (bottom > viewTop && top < viewBottom) {
                    if (first === -1) first = i;
                    last = i;
                }
            }
            if (first === -1) first = last = clamp(currentPageRef.current, 0, slots.length - 1);

            let active = first;
            if (viewBottom >= stage.scrollHeight - 2) {
                active = slots.length - 1;
            } else if (viewTop <= 2) {
                active = 0;
            } else {
                const line = viewTop + viewHeight * 0.35;
                active = last;
                for (let i = first; i <= last; i++) {
                    const el = slots[i];
                    if (!el) continue;
                    if (line < slotsTop[i] + el.offsetHeight) {
                        active = i;
                        break;
                    }
                }
            }

            const nextStart = Math.max(0, first - 1);
            const nextEnd = Math.min(slots.length - 1, last + 1);
            setRenderRange((prev) => (
                prev.start === nextStart && prev.end === nextEnd ? prev : {start: nextStart, end: nextEnd}
            ));
            if (currentPageRef.current !== active) {
                currentPageRef.current = active;
                setPageIndex(active);
                const total = slots.length;
                pushProgress(total <= 1 ? 100 : (active / (total - 1)) * 100, true);
            }
        };

        const schedule = () => {
            if (frameRef.current) return;
            frameRef.current = requestAnimationFrame(measure);
        };

        stage.addEventListener('scroll', schedule, {passive: true});
        const raf = requestAnimationFrame(() => {
            const pending = pendingScrollRef.current;
            if (pending != null) {
                pendingScrollRef.current = null;
                const slot = slotsRef.current[clamp(pending, 0, pageCount - 1)];
                if (slot) {
                    const top = slot.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop - 10;
                    stage.scrollTop = Math.max(0, top);
                }
            }
            measure();
        });

        return () => {
            stage.removeEventListener('scroll', schedule);
            cancelAnimationFrame(raf);
            if (frameRef.current) cancelAnimationFrame(frameRef.current);
            frameRef.current = 0;
        };
    }, [loading, error, pageSizes, pageCount, stageWidth, zoom, chromeHidden, pushProgress]);

    const goPage = (nextIndex, options = {}) => {
        if (loading || error || pageCount <= 0) return;
        const index = clamp(nextIndex, 0, pageCount - 1);
        const instant = !!options.instant;
        currentPageRef.current = index;
        setPageIndex(index);
        const pct = pageCount <= 1 ? 100 : (index / (pageCount - 1)) * 100;
        pushProgress(pct, true);
        if (instant) {
            setRenderRange({
                start: Math.max(0, index - 1),
                end: Math.min(pageCount - 1, index + 1),
            });
        }
        const stage = stageRef.current;
        const slot = slotsRef.current[index];
        if (stage && slot) {
            const top = slot.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop - 10;
            stage.scrollLeft = 0;
            stage.scrollTo({top: Math.max(0, top), behavior: instant ? 'auto' : 'smooth'});
        }
    };

    const togglePdfSpeech = () => {
        if (speechForBook && speech.status !== 'idle') {
            toggleSpeechPlayback();
            return;
        }
        const total = pageCount || 1;
        const pct = total <= 1 ? 100 : safeProgress((currentPageRef.current / (total - 1)) * 100);
        void startBookSpeech(
            {...book, progress: pct},
            {startIndex: currentPageRef.current},
        );
    };

    useEffect(() => {
        const reveal = speech.reveal;
        if (!reveal || reveal.bookId !== book.id || loading) return;
        if (reveal.chapterIndex >= 0) goPage(reveal.chapterIndex);
        // reveal.token 变化即触发一次页面跳转
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [speech.reveal?.token, book.id, loading]);

    // 听书跟随：朗读页切换时自动翻到对应页面并高亮句子
    useEffect(() => {
        if (loading || error || pageCount <= 0) return;
        if (!speechForBook || speechStatus === 'idle') return;
        const chapterIndex = Number(speech.chapterIndex);
        if (!Number.isFinite(chapterIndex) || chapterIndex < 0) return;
        const target = clamp(chapterIndex, 0, pageCount - 1);
        if (currentPageRef.current === target) return;
        goPage(target, {instant: Math.abs(currentPageRef.current - target) > 2});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [speechForBook, speechStatus, speech.chapterIndex, speech.chunkIndex, loading, error, pageCount]);

    const retry = () => {
        if (error && /PDF/.test(error)) api.bookRemoveCache(book.id).catch(() => {});
        setReloadKey((key) => key + 1);
    };

    keyHandlerRef.current = (event) => {
        if (!event || event.defaultPrevented || event.key === 'Escape') return;
        if (loading || error || pageCount <= 0) return;
        if (shouldIgnoreReaderNav(event)) return;
        const stage = stageRef.current;
        const key = event.key;
        if (key === 'ArrowLeft' || key === 'PageUp') {
            event.preventDefault();
            goPage(pageIndex - 1);
        } else if (key === 'ArrowRight' || key === 'PageDown') {
            event.preventDefault();
            goPage(pageIndex + 1);
        } else if (key === ' ' || key === 'Spacebar') {
            event.preventDefault();
            goPage(event.shiftKey ? pageIndex - 1 : pageIndex + 1);
        } else if (key === 'ArrowUp' && stage) {
            event.preventDefault();
            stage.scrollBy({top: -120, behavior: 'smooth'});
        } else if (key === 'ArrowDown' && stage) {
            event.preventDefault();
            stage.scrollBy({top: 120, behavior: 'smooth'});
        } else if (key === 'Home') {
            event.preventDefault();
            goPage(0);
        } else if (key === 'End') {
            event.preventDefault();
            goPage(pageCount - 1);
        }
    };

    useEffect(() => {
        const onKey = (event) => keyHandlerRef.current?.(event);
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    useAndroidBack(() => {
        onClose();
        return true;
    }, {priority: 50});

    const percent = pageCount <= 1 ? (pageCount === 1 ? 100 : 0) : safeProgress((pageIndex / (pageCount - 1)) * 100);
    const pixelRatio = typeof window !== 'undefined' ? Math.min(3, window.devicePixelRatio || 1) : 1;
    const pageWidth = Math.max(1, Math.round(stageWidth * zoom));
    // 放大时限制画布分辨率，避免手机上同时渲染多页高分辨率画布占用过多内存
    const renderPixelRatio = Math.max(0.5, Math.min(pixelRatio, 1600 / pageWidth));
    const pageHeights = pageSizes
        ? pageSizes.map((size) => Math.max(1, Math.round(pageWidth * (size.height / size.width))))
        : [];

    return createPortal(
        <div className={`reader-overlay pdf-reader${compact ? ' is-compact' : ''}${chromeHidden ? ' chrome-hidden' : ''}`}>
            {compact && chromeHidden && pageCount > 0 ? (
                <div className="pdf-immersive-badge" aria-hidden="true">
                    {pageIndex + 1} / {pageCount}
                </div>
            ) : null}
            {pinchPreview > 0 ? (
                <div className="pdf-pinch-hint" aria-hidden="true">{Math.round(pinchPreview * 100)}%</div>
            ) : null}
            <div className="pdf-topbar">
                <IconButton
                    className="reader-icon-btn"
                    onClick={onClose}
                    aria-label="返回书架"
                    title="返回书架"
                >
                    <ArrowBackIcon fontSize="small"/>
                </IconButton>
                <div className="reader-title-wrap">
                    <div className="reader-title">{book.title}</div>
                    <div className="reader-subtitle">
                        {pageCount > 0 ? `PDF · 第 ${pageIndex + 1} / ${pageCount} 页 · ${percent}%` : 'PDF'}
                    </div>
                </div>
                {speechAvailable && !speechActiveHere ? (
                    <IconButton
                        className="reader-icon-btn"
                        onClick={togglePdfSpeech}
                        aria-label={speechStatus === 'speaking' ? '暂停听书' : (speechStatus === 'paused' ? '继续听书' : '听书')}
                        title={speechStatus === 'speaking' ? '暂停听书' : (speechStatus === 'paused' ? '继续听书' : '听书')}
                    >
                        {speechStatus === 'speaking' ? <PauseIcon/> : <SoundIcon/>}
                    </IconButton>
                ) : null}
                <span className="pdf-top-spacer"/>
            </div>
            {speechVisible ? <ReaderSpeechMiniBar/> : null}
            <div className="pdf-stage" ref={stageRef}>
                {loading ? <ReaderLoading text={loadingText}/> : null}
                {!loading && error ? <ReaderError error={error} onRetry={retry} onClose={onClose}/> : null}
                {!loading && !error && pageSizes ? (
                    <div className="pdf-pages" ref={pagesRef} style={{width: `${pageWidth}px`}}>
                        {pageSizes.map((size, index) => {
                            const height = pageHeights[index];
                            const shouldRender = index >= renderRange.start && index <= renderRange.end;
                            return (
                                <div
                                    key={index}
                                    className="pdf-page-slot"
                                    style={{width: `${pageWidth}px`, height: `${height}px`}}
                                    ref={(el) => { slotsRef.current[index] = el; }}
                                >
                                    {shouldRender ? (
                                        <PdfPage
                                            pdf={pdfRef.current}
                                            pageIndex={index}
                                            width={pageWidth}
                                            height={height}
                                            pixelRatio={renderPixelRatio}
                                            onError={handlePageError}
                                            speechActive={
                                                speechForBook
                                                && speechStatus !== 'idle'
                                                && Number(speech.chapterIndex) === index
                                                && Number(speech.chunkIndex) >= 0
                                            }
                                            speechChunkIndex={Number(speech.chunkIndex)}
                                        />
                                    ) : (
                                        <div className="pdf-page-placeholder">第 {index + 1} 页</div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                ) : null}
            </div>
            {compact && !chromeHidden ? (
                <div className="pdf-zoom-bar" role="group" aria-label="页面缩放">
                    <button
                        type="button"
                        className="pdf-zoom-btn"
                        onClick={() => applyZoom(zoom - 0.25)}
                        disabled={loading || !!error || zoom <= 1.001}
                        aria-label="缩小"
                        title="缩小"
                    >
                        −
                    </button>
                    <button
                        type="button"
                        className="pdf-zoom-btn pdf-zoom-value"
                        onClick={() => applyZoom(1)}
                        disabled={loading || !!error}
                        aria-label="恢复适合宽度"
                        title="恢复适合宽度"
                    >
                        {Math.round(zoom * 100)}%
                    </button>
                    <button
                        type="button"
                        className="pdf-zoom-btn"
                        onClick={() => applyZoom(zoom + 0.25)}
                        disabled={loading || !!error || zoom >= 2.999}
                        aria-label="放大"
                        title="放大"
                    >
                        +
                    </button>
                </div>
            ) : null}
            <div className="reader-bottom pdf-bottom">
                <div className="reader-bottom-head">
                    <span className="reader-bottom-title">
                        {pageCount > 0 ? `第 ${pageIndex + 1} / ${pageCount} 页` : '—'}
                    </span>
                    <span className="reader-bottom-percent">{percent}%</span>
                </div>
                <Slider
                    className="reader-slider jt-player-range"
                    min={0}
                    max={100}
                    step={1}
                    value={percent}
                    disabled={loading || !!error || pageCount <= 1}
                    onChange={(event, value) => {
                        const next = Number(Array.isArray(value) ? value[0] : value);
                        const total = pageCount;
                        if (total <= 0) return;
                        goPage(Math.round((next / 100) * (total - 1)));
                    }}
                    aria-label="PDF 翻页进度"
                />
                <div className="reader-bottom-row">
                    <Button
                        variant="outlined"
                        size="small"
                        className="reader-pill-btn"
                        disabled={pageIndex <= 0 || loading}
                        onClick={() => goPage(pageIndex - 1)}
                    >
                        上一页
                    </Button>
                    <Button
                        className="reader-page-jump"
                        color="inherit"
                        size="small"
                        disabled={pageCount <= 0 || loading || !!error}
                        onClick={() => setJumpOpen(true)}
                        aria-label="跳转页码"
                        title="跳转页码"
                    >
                        {pageCount > 0 ? `第 ${pageIndex + 1} / ${pageCount} 页` : '—'}
                    </Button>
                    <Button
                        variant="outlined"
                        size="small"
                        className="reader-pill-btn"
                        disabled={pageIndex >= pageCount - 1 || loading}
                        onClick={() => goPage(pageIndex + 1)}
                    >
                        下一页
                    </Button>
                </div>
            </div>
            <PromptModal
                open={jumpOpen}
                title="跳转到页码"
                label={pageCount > 0 ? `请输入 1 - ${pageCount} 之间的页码` : '请输入页码'}
                initialValue={pageCount > 0 ? String(pageIndex + 1) : ''}
                confirmText="跳转"
                onCancel={() => setJumpOpen(false)}
                onConfirm={(value) => {
                    const page = Number(String(value).trim());
                    if (!Number.isInteger(page) || page < 1 || page > pageCount) {
                        throw new Error(`请输入 1 - ${pageCount} 之间的页码`);
                    }
                    setJumpOpen(false);
                    goPage(page - 1, {instant: true});
                }}
            />
        </div>,
        readerPortalTarget(),
    );
}

export default function BookReader(props) {
    const format = String(props.book?.format || 'epub').toLowerCase();
    return format === 'pdf' ? <PdfReader {...props}/> : <EpubReader {...props}/>;
}
