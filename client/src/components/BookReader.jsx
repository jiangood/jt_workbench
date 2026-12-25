import React, {useCallback, useEffect, useRef, useState} from 'react';
import ePub from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from '../pdfWorker.js?worker';
import {api, errorText} from '../api.js';
import {Modal} from './Modal.jsx';
import BookAiPanel, {ReaderSelectionBar} from './BookAiPanel.jsx';
import {SpeechModelModal} from './SpeechModelModal.jsx';
import {useAndroidBack} from '../useAndroidBack.js';
import {
    captureEpubContext,
    capturePdfPageText,
    normalizeSelectionText,
} from '../readerAi.js';
import {
    SPEECH_RATES,
    SPEECH_SLEEP_OPTIONS,
    SPEECH_VOICES,
    SPEECH_VOLUMES,
    SpeechPlayer,
    domToText,
    formatSleepRemaining,
    formatSpeechRate,
    formatSpeechVoice,
    formatSpeechVolume,
    loadSpeechRate,
    loadSpeechVoice,
    loadSpeechVolume,
    saveSpeechRate,
    saveSpeechVoice,
    saveSpeechVolume,
    speechSupported,
    splitSpeechText,
} from '../speech.js';
import {
    DEFAULT_READER_PREFS,
    READER_AUTO_SCROLL_OPTIONS,
    READER_FONT_FAMILIES,
    READER_FONT_WEIGHTS,
    READER_LINE_HEIGHTS,
    READER_MARGINS,
    READER_PREFS_CACHE,
    READER_THEMES,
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

const IS_ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
let nativeSelectionMenuSuppressed = false;

/** Android WebView 划词时会弹出系统复制/全选工具栏，阅读页内改为隐藏它，只保留 AI 划词栏 */
function setNativeSelectionMenuSuppressed(enabled) {
    if (!IS_ANDROID) return;
    const next = !!enabled;
    if (nativeSelectionMenuSuppressed === next) return;
    nativeSelectionMenuSuppressed = next;
    api.readerSelectionSuppressNativeMenu(next).catch(() => {
        if (nativeSelectionMenuSuppressed === next) nativeSelectionMenuSuppressed = !next;
    });
}

function normalizeHref(href) {
    return String(href || '').split('#')[0].split('?')[0].replace(/^\.\//, '');
}

function compactSpeechText(text) {
    return String(text || '')
        .replace(/[\s\u00a0]+/g, '')
        .replace(/[“”"'‘’《》〈〉【】\[\]（）()·•\-—–_:：,，.。!！?？;；、]/g, '');
}

/** 正文里已经出现章节标题（忽略空白、标点及「第X章」序号差异）时不再额外播报标题 */
function speechTitleInBody(title, body) {
    const key = compactSpeechText(title);
    if (!key) return true;
    const bodyKey = compactSpeechText(body);
    if (bodyKey.includes(key)) return true;
    const tail = key.replace(/^第[0-9一二三四五六七八九十百千零〇两]+[章节回卷部篇集]/, '');
    return tail.length >= 2 && bodyKey.includes(tail);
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
                <button className="btn" onClick={onRetry}>重试</button>
                <button className="btn primary" onClick={onClose}>返回书架</button>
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

function SparkleIcon() {
    return (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
            <path d="M11 3.2l1.75 5.05L17.8 10l-5.05 1.75L11 16.8l-1.75-5.05L4.2 10l5.05-1.75L11 3.2z"/>
            <path d="M18.2 14.2l.75 2.05 2.05.75-2.05.75-.75 2.05-.75-2.05-2.05-.75 2.05-.75.75-2.05z"/>
            <path d="M5.2 16.5l.55 1.45 1.45.55-1.45.55-.55 1.45-.55-1.45-1.45-.55 1.45-.55.55-1.45z"/>
        </svg>
    );
}

function SkipIcon({direction = 1}) {
    return (
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"
             style={direction < 0 ? {transform: 'scaleX(-1)'} : undefined}
             aria-hidden="true">
            <path d="M6 6l8 6-8 6V6z"/>
            <rect x="16" y="6" width="2.4" height="12" rx="1"/>
        </svg>
    );
}

function speechBusyLabel(busy) {
    switch (busy) {
        case 'loading':
            return '正在加载离线语音模型…';
        case 'voice':
            return '正在切换音色…';
        case 'rate':
            return '正在调整语速…';
        case 'buffering':
            return '正在合成语音…';
        default:
            return '';
    }
}

function SpeechMiniBar({theme, status, busy, title, onOpenPlayer, onToggle, onPrev, onNext, onStop}) {
    const paused = status === 'paused';
    const busyText = paused ? '' : speechBusyLabel(busy);
    return (
        <div className="speech-mini" style={themeStyle(theme)} role="region" aria-label="正在听书">
            <button
                className="speech-mini-info speech-mini-info-btn"
                onClick={onOpenPlayer}
                aria-label="打开听书播放器"
                title="打开听书播放器"
            >
                <div className="speech-mini-title">{title || '听书'}</div>
                <div className={`speech-mini-sub${busyText ? ' is-busy' : ''}`}>
                    {paused ? '已暂停' : (busyText || '正在朗读…')}
                </div>
            </button>
            <button className="speech-mini-btn" onClick={onPrev} aria-label="上一句" title="上一句">
                <SkipIcon direction={-1}/>
            </button>
            <button className="speech-mini-btn speech-mini-toggle" onClick={onToggle}
                    aria-label={paused ? '继续听书' : '暂停听书'} title={paused ? '继续听书' : '暂停听书'}>
                {paused ? <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8 5l11 7-11 7V5z"/></svg> : <PauseIcon/>}
            </button>
            <button className="speech-mini-btn" onClick={onNext} aria-label="下一句" title="下一句">
                <SkipIcon direction={1}/>
            </button>
            <button className="speech-mini-btn speech-mini-close" onClick={onStop} aria-label="停止听书" title="停止听书">×</button>
        </div>
    );
}

function SpeechSliderRow({label, options, value, valueText, onChange}) {
    const index = Math.max(0, options.findIndex((item) => item.value === value));
    const current = options[index] || options[0];
    return (
        <div className="speech-slider-row">
            <span className="speech-slider-label">{label}</span>
            <input
                type="range"
                className="speech-slider"
                min={0}
                max={options.length - 1}
                step={1}
                value={index}
                aria-label={label}
                aria-valuetext={valueText}
                onChange={(e) => onChange(options[Number(e.target.value)]?.value)}
            />
            <span className="speech-slider-value">{valueText || current?.label}</span>
        </div>
    );
}

function SpeechPlayerOverlay({
    open,
    theme,
    book,
    coverUrl,
    chapterTitle,
    status,
    busy,
    text,
    notice,
    speechVoice,
    speechRate,
    speechVolume,
    sleepTimerMinutes,
    sleepTimerRemainingMs,
    onClose,
    onToggle,
    onPrev,
    onNext,
    onStop,
    onSpeechVoiceChange,
    onSpeechRateChange,
    onSpeechVolumeChange,
    onSleepTimerChange,
}) {
    if (!open) return null;
    const paused = status === 'paused';
    const busyLabel = paused ? '' : speechBusyLabel(busy);
    const title = String(book?.title || '听书');
    const coverChar = title.trim().slice(0, 1) || '听';
    return (
        <div className="speech-player-overlay" style={themeStyle(theme)} role="dialog" aria-modal="true" aria-label="听书播放器">
            <div className="speech-player-inner">
                <div className="speech-player-head">
                    <button className="reader-icon-btn" onClick={onClose} aria-label="查看原文" title="查看原文">
                        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
                             strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M6 9l6 6 6-6"/>
                        </svg>
                    </button>
                    <div className="speech-player-head-title">正在听书</div>
                    <span className="speech-player-head-spacer"/>
                </div>
                {notice ? <div className="speech-player-notice" role="status">{notice}</div> : null}
                <div className="speech-player-stage">
                    <div className={`speech-player-cover ${paused ? 'is-paused' : ''}${coverUrl ? ' has-cover' : ''}`}>
                        {coverUrl ? (
                            <img
                                className="speech-player-cover-img"
                                src={coverUrl}
                                alt=""
                                draggable={false}
                            />
                        ) : coverChar}
                    </div>
                </div>
                <div className="speech-player-info">
                    <div className="speech-player-title">{title}</div>
                    <div className="speech-player-sub">{chapterTitle || (paused ? '已暂停' : '正在朗读…')}</div>
                    <div className={`speech-player-status${busyLabel ? ' is-busy' : ''}`}>
                        {busyLabel ? (
                            <>
                                <span className="spinner small speech-spinner" aria-hidden="true"/>
                                <span>{busyLabel}</span>
                            </>
                        ) : (
                            `${paused ? '已暂停' : '正在朗读'} · ${formatSpeechVoice(speechVoice)} · ${formatSpeechRate(speechRate)} · ${formatSpeechVolume(speechVolume)}`
                        )}
                    </div>
                    {text ? (
                        <div className="speech-player-text" title={text}>{text}</div>
                    ) : <div className="speech-player-text is-empty" aria-hidden="true"/>}
                </div>
                <div className="speech-player-controls">
                    <button className="speech-player-skip" onClick={onPrev} aria-label="上一句" title="上一句">
                        <SkipIcon direction={-1}/>
                    </button>
                    <button className="speech-player-toggle" onClick={onToggle}
                            aria-label={paused ? '继续听书' : '暂停听书'} title={paused ? '继续听书' : '暂停听书'}>
                        {paused ? <svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor" aria-hidden="true"><path d="M8 5l11 7-11 7V5z"/></svg> : <PauseIcon/>}
                    </button>
                    <button className="speech-player-skip" onClick={onNext} aria-label="下一句" title="下一句">
                        <SkipIcon direction={1}/>
                    </button>
                </div>
                <div className="speech-player-actions">
                    <button className="speech-player-action primary" onClick={onClose}>查看原文</button>
                    <button className="speech-player-action" onClick={onStop}>停止听书</button>
                </div>
                <div className="speech-player-settings">
                    {SPEECH_VOICES.length > 1 ? (
                        <ReaderChoiceRow
                            className="speech-setting-row speech-setting-voices"
                            label="音色"
                            options={SPEECH_VOICES.map((item) => ({value: item.value, label: item.label}))}
                            value={speechVoice}
                            onChange={onSpeechVoiceChange}
                        />
                    ) : null}
                    <SpeechSliderRow
                        label="语速"
                        options={SPEECH_RATES.map((rate) => ({value: rate, label: formatSpeechRate(rate)}))}
                        value={speechRate}
                        valueText={formatSpeechRate(speechRate)}
                        onChange={onSpeechRateChange}
                    />
                    <SpeechSliderRow
                        label="音量"
                        options={SPEECH_VOLUMES.map((item) => ({value: item.value, label: item.label}))}
                        value={speechVolume}
                        valueText={formatSpeechVolume(speechVolume)}
                        onChange={onSpeechVolumeChange}
                    />
                    <SpeechSliderRow
                        label="定时"
                        options={SPEECH_SLEEP_OPTIONS}
                        value={sleepTimerMinutes}
                        valueText={sleepTimerMinutes > 0 ? `${sleepTimerMinutes} 分钟` : '关闭'}
                        onChange={onSleepTimerChange}
                    />
                    {sleepTimerMinutes > 0 ? (
                        <div className="speech-sleep-hint" role="status">
                            将在 {formatSleepRemaining(sleepTimerRemainingMs)} 后自动停止
                        </div>
                    ) : null}
                </div>
                <p className="field-hint speech-player-tip">
                    端侧离线语音（Piper VITS 中文音色可选，每个音色约 20MB），首次使用某音色按需下载模型并校验，之后全程离线；
                    支持锁屏与通知栏控制，语速即时生效。
                </p>
            </div>
        </div>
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
                    <button className="btn" onClick={() => onChange(DEFAULT_READER_PREFS)}>恢复默认</button>
                    <button className="btn primary" onClick={onClose}>完成</button>
                </>
            )}
        >
            <div className="reader-settings" style={themeStyle(theme)}>
                <div className="reader-setting-row reader-setting-row-swatches">
                    <span className="reader-setting-label">背景</span>
                    <div className="reader-setting-col">
                        <div className="reader-swatches">
                            {READER_THEMES.map((item) => (
                                <button
                                    key={item.key}
                                    className={`reader-swatch ${prefs.theme === item.key ? 'active' : ''}`}
                                    style={{background: item.bg, borderColor: prefs.theme === item.key ? theme.fg : item.border}}
                                    title={item.label}
                                    aria-label={item.label}
                                    onClick={() => onChange({...prefs, theme: item.key})}
                                />
                            ))}
                        </div>
                        <span className="reader-swatch-label">{theme.label}</span>
                    </div>
                </div>
                <div className="reader-setting-row">
                    <span className="reader-setting-label">字号</span>
                    <div className="reader-setting-controls">
                        <button
                            className="reader-pill-btn"
                            disabled={prefs.fontSize <= 14}
                            onClick={() => onChange({...prefs, fontSize: clamp(prefs.fontSize - 1, 14, 30)})}
                        >
                            A-
                        </button>
                        <span className="reader-setting-value">{prefs.fontSize}</span>
                        <button
                            className="reader-pill-btn"
                            disabled={prefs.fontSize >= 30}
                            onClick={() => onChange({...prefs, fontSize: clamp(prefs.fontSize + 1, 14, 30)})}
                        >
                            A+
                        </button>
                    </div>
                </div>
                <ReaderChoiceRow
                    label="字体"
                    options={READER_FONT_FAMILIES.map((item) => ({value: item.key, label: item.label}))}
                    value={prefs.family}
                    onChange={(family) => onChange({...prefs, family})}
                />
                <ReaderChoiceRow
                    label="字重"
                    options={READER_FONT_WEIGHTS.map((item) => ({value: item.value, label: item.label}))}
                    value={prefs.weight}
                    onChange={(weight) => onChange({...prefs, weight})}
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
                <ReaderChoiceRow
                    label="自动滚动"
                    options={READER_AUTO_SCROLL_OPTIONS}
                    value={prefs.autoScrollSpeed}
                    onChange={(autoScrollSpeed) => onChange({...prefs, autoScrollSpeed})}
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
                    <button
                        key={String(item.value)}
                        className={`reader-choice ${value === item.value ? 'active' : ''}`}
                        onClick={() => onChange(item.value)}
                    >
                        {item.label}
                    </button>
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
                    ) : toc.map((item, index) => {
                        const active = normalizedActive && normalizeHref(item.href) === normalizedActive;
                        return (
                            <button
                                key={`${item.href}-${index}`}
                                ref={active ? activeRef : undefined}
                                className={`reader-toc-item ${active ? 'active' : ''}`}
                                style={{paddingLeft: 16 + Math.min(4, item.depth) * 14}}
                                onClick={() => onSelect(item)}
                            >
                                {item.label}
                            </button>
                        );
                    })}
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
    onBack,
    onOpenToc,
    onOpenSettings,
    onOpenAi,
    onCycleTheme,
    theme,
    speechAvailable = false,
    speechStatus = 'idle',
    onSpeechToggle,
}) {
    const speechLabel = speechStatus === 'speaking' ? '暂停听书'
        : speechStatus === 'paused' ? '继续听书' : '听书';
    return (
        <div className={`reader-top ${controlsVisible ? '' : 'is-hidden'}`} style={themeStyle(theme)}>
            <button className="reader-icon-btn" onClick={onBack} aria-label="返回书架">←</button>
            <div className="reader-title-wrap">
                <div className="reader-title">{book.title}</div>
                {chapterTitle ? <div className="reader-subtitle">{chapterTitle}</div> : null}
            </div>
            <button
                className="reader-icon-btn reader-ai-top-btn"
                onClick={onOpenAi}
                aria-label="AI 伴读"
                title="AI 伴读"
            >
                <SparkleIcon/>
            </button>
            {speechAvailable ? (
                <button
                    className="reader-icon-btn"
                    onClick={onSpeechToggle}
                    aria-label={speechLabel}
                    title={speechLabel}
                >
                    {speechStatus === 'speaking' ? <PauseIcon/> : <SoundIcon/>}
                </button>
            ) : null}
            <button className="reader-icon-btn" onClick={onOpenToc} aria-label="目录">☰</button>
            <div className="reader-menu-wrap">
                <button className="reader-icon-btn" onClick={onToggleMenu} aria-label="更多">⋯</button>
                {menuOpen ? (
                    <>
                        <div className="reader-menu-mask" onClick={onToggleMenu}/>
                        <div className="reader-menu">
                            <button onClick={() => { onToggleMenu(); onOpenSettings(); }}>阅读设置</button>
                            <button onClick={() => { onToggleMenu(); onOpenAi(); }}>AI 伴读</button>
                            <button onClick={() => { onToggleMenu(); onCycleTheme(); }}>切换背景</button>
                        </div>
                    </>
                ) : null}
            </div>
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
    const [speechPlayerOpen, setSpeechPlayerOpen] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [aiSelection, setAiSelection] = useState(null);
    const [aiOpen, setAiOpen] = useState(false);
    const aiRef = useRef(null);
    const overlayRef = useRef(null);
    const [notice, setNotice] = useState('');
    const [speechAvailable] = useState(() => speechSupported());
    const [speechStatus, setSpeechStatus] = useState('idle');
    const [speechBusy, setSpeechBusy] = useState('');
    const [speechText, setSpeechText] = useState('');
    const [speechCoverUrl, setSpeechCoverUrl] = useState('');
    const [speechRate, setSpeechRate] = useState(() => loadSpeechRate());
    const [speechVoice, setSpeechVoice] = useState(() => loadSpeechVoice());
    const [speechVolume, setSpeechVolume] = useState(() => loadSpeechVolume());
    const [speechSleepMinutes, setSpeechSleepMinutes] = useState(0);
    const [speechSleepRemainingMs, setSpeechSleepRemainingMs] = useState(0);
    const [speechChapterTitle, setSpeechChapterTitle] = useState('');
    const [modelModalOpen, setModelModalOpen] = useState(false);
    const [modelModalIntent, setModelModalIntent] = useState('start');
    const [modelModalNotice, setModelModalNotice] = useState('');
    const [modelModalVoice, setModelModalVoice] = useState(() => loadSpeechVoice());
    const speechActive = speechStatus !== 'idle';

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
    const autoScrollRef = useRef(0);
    const speechRef = useRef(null);
    const speechRateRef = useRef(speechRate);
    const speechVolumeRef = useRef(speechVolume);
    const speechVoiceRef = useRef(speechVoice);
    const speechContinueRef = useRef(null);
    const speechSessionRef = useRef(0);
    const speechPlayingSpineRef = useRef(-1);
    const speechQueuedSpineRef = useRef(-1);
    const speechPreloadChainRef = useRef(Promise.resolve());
    const chapterIndexRef = useRef(0);
    const speechStartingRef = useRef(false);

    useEffect(() => { speechRateRef.current = speechRate; }, [speechRate]);
    useEffect(() => { speechVolumeRef.current = speechVolume; }, [speechVolume]);
    useEffect(() => { speechVoiceRef.current = speechVoice; }, [speechVoice]);

    // 听书时加载书籍封面；离线或尚未抽取封面时回退到书名首字
    useEffect(() => {
        if (!speechAvailable || !speechActive || !book?.id || !book?.version) {
            setSpeechCoverUrl('');
            return undefined;
        }
        let cancelled = false;
        let objectUrl = '';
        setSpeechCoverUrl('');
        api.bookGetCover(book.id, book.version).then((bytes) => {
            if (cancelled) return;
            const blob = new Blob([bytes], {type: 'image/jpeg'});
            objectUrl = URL.createObjectURL(blob);
            setSpeechCoverUrl(objectUrl);
        }).catch(() => {
            if (!cancelled) setSpeechCoverUrl('');
        });
        return () => {
            cancelled = true;
            if (objectUrl) {
                try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
            }
        };
    }, [speechAvailable, speechActive, book?.id, book?.version]);

    useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
    useEffect(() => { onCacheUpdatedRef.current = onCacheUpdated; }, [onCacheUpdated]);
    useEffect(() => {
        if (!notice) return undefined;
        const timer = window.setTimeout(() => setNotice(''), 2800);
        return () => window.clearTimeout(timer);
    }, [notice]);

    useEffect(() => {
        setNativeSelectionMenuSuppressed(!loading && !error && !aiOpen);
    }, [loading, error, aiOpen]);

    useEffect(() => () => {
        setNativeSelectionMenuSuppressed(false);
    }, []);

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

    const captureAiContext = useCallback(async (selectedText) => {
        const rendition = renditionRef.current;
        if (!rendition) return {chapterTitle, context: ''};
        const container = rendition.manager?.container || viewerRef.current;
        const start = rendition.location?.start;
        const spineIndex = Number.isFinite(Number(start?.index))
            ? Number(start.index)
            : chapterIndexRef.current;
        return {
            chapterTitle: currentTocTitle(start?.href || '', spineIndex),
            context: captureEpubContext({rendition, container, selectedText}),
        };
    }, [chapterTitle, currentTocTitle]);

    /** 读取指定章节正文并切块；优先读取缓存章节，失败时回退当前已渲染内容 */
    const chapterSpeechChunks = useCallback(async (spineIndex, hrefHint = '') => {
        const ebook = ebookRef.current;
        if (!ebook) return [];
        let node = null;
        let href = hrefHint || '';
        try {
            const section = ebook.spine?.get?.(spineIndex);
            if (section) {
                try {
                    await section.load(ebook.load.bind(ebook));
                } catch {
                    /* 单章加载失败时回退已渲染内容 */
                }
                const doc = section.document;
                let body = null;
                try {
                    body = doc?.getElementsByTagName?.('body')?.[0] || doc?.body || null;
                } catch {
                    body = null;
                }
                const root = body || section.contents || doc?.documentElement;
                if (root) node = root;
                if (section.href) href = section.href;
            }
        } catch {
            /* 忽略索引异常 */
        }
        if (!node) {
            try {
                const contents = renditionRef.current?.getContents?.() || [];
                const list = Array.isArray(contents) ? contents : [contents];
                const match = list.find((item) => Number(item?.sectionIndex) === spineIndex) || list[0];
                node = match?.document?.body || null;
            } catch {
                /* 忽略已渲染内容读取异常 */
            }
        }
        if (!node) return [];
        const title = currentTocTitle(href, spineIndex);
        const bodyText = domToText(node);
        const chunks = [];
        // 标题单独成块：既让朗读先报章节名，也避免标题和正文首句粘在一起后无法在正文中定位高亮
        if (title && !speechTitleInBody(title, bodyText)) chunks.push(...splitSpeechText(title));
        chunks.push(...splitSpeechText(bodyText));
        return chunks;
    }, [currentTocTitle]);

    /** 把指定章节切块并追加到原生朗读队列；不依赖正文渲染，锁屏时也能继续加载 */
    const queueSpeechChapter = useCallback(async (spineIndex, session = speechSessionRef.current) => {
        const player = speechRef.current;
        const ebook = ebookRef.current;
        if (!player?.active || !ebook) return false;
        const section = ebook.spine?.get?.(spineIndex);
        const href = String(section?.href || '');
        const chunks = await chapterSpeechChunks(spineIndex, href);
        if (!player.active || speechSessionRef.current !== session) return false;
        if (!chunks.length) return false;
        const title = currentTocTitle(href, spineIndex);
        const meta = {index: spineIndex, href, title, key: spineIndex};
        player.append(chunks, title, book.title, meta);
        return true;
    }, [book.title, chapterSpeechChunks, currentTocTitle]);

    /** 提前把后续章节追加进原生队列，避免锁屏/切后台时因网页暂停渲染而停在章末 */
    const preloadSpeechAhead = useCallback(() => {
        const run = async () => {
            const session = speechSessionRef.current;
            const player = speechRef.current;
            const ebook = ebookRef.current;
            if (!player?.active || !ebook) return;
            const total = Number(ebook.spine?.length) || 0;
            if (total <= 0) return;
            const base = speechPlayingSpineRef.current >= 0
                ? speechPlayingSpineRef.current
                : Math.max(0, speechQueuedSpineRef.current);
            const target = Math.min(total - 1, base + 3);
            try {
                while (speechQueuedSpineRef.current < target) {
                    if (!player.active || speechSessionRef.current !== session) return;
                    const nextIndex = speechQueuedSpineRef.current + 1;
                    await queueSpeechChapter(nextIndex, session);
                    if (!player.active || speechSessionRef.current !== session) return;
                    speechQueuedSpineRef.current = Math.max(speechQueuedSpineRef.current, nextIndex);
                }
            } catch {
                /* 预加载失败不影响当前章节播放 */
            }
        };
        const chain = speechPreloadChainRef.current || Promise.resolve();
        const next = chain.then(run, run);
        speechPreloadChainRef.current = next.catch(() => {});
        return next;
    }, [queueSpeechChapter]);

    /** 当前章节读完后兜底续读；正常情况下后续章节已提前追加 */
    const continueSpeechAfterDrain = useCallback(async () => {
        const player = speechRef.current;
        const ebook = ebookRef.current;
        if (!player?.active || !ebook) return;
        await preloadSpeechAhead();
        if (!player.active) return;
        const total = Number(ebook.spine?.length) || 0;
        if (player.drained && speechQueuedSpineRef.current >= total - 1) {
            player.stop();
            setNotice('已朗读到最后一章');
        }
    }, [preloadSpeechAhead]);
    speechContinueRef.current = continueSpeechAfterDrain;

    /** 原生开始朗读新章节时更新播放标题并继续预加载后续章节（不切换正文显示） */
    const handleSpeechChapter = useCallback((meta) => {
        if (!meta) return;
        speechPlayingSpineRef.current = meta.index;
        if (meta.title) setSpeechChapterTitle(meta.title);
        void preloadSpeechAhead();
    }, [preloadSpeechAhead]);

    // 原生 TTS 事件监听与生命周期
    useEffect(() => {
        if (!speechAvailable) return undefined;
        const player = new SpeechPlayer({
            onState: (status) => setSpeechStatus(status),
            onBusy: (busy) => setSpeechBusy(busy || ''),
            onText: (text) => setSpeechText(text || ''),
            onDrained: () => {
                void speechContinueRef.current?.();
            },
            onChapter: (meta) => handleSpeechChapter(meta),
            onNotice: (message) => {
                if (message) setNotice(message);
            },
            onSleepTimer: (state) => {
                setSpeechSleepMinutes(Number(state?.minutes) || 0);
                setSpeechSleepRemainingMs(Number(state?.remainingMs) || 0);
            },
            onError: (message, code) => {
                if (code === 'neural-model-missing' || code === 'neural-model-corrupt') {
                    setSpeechPlayerOpen(false);
                    setModelModalVoice(speechVoiceRef.current);
                    setModelModalIntent('start');
                    setModelModalNotice(
                        code === 'neural-model-corrupt'
                            ? '离线语音模型文件校验失败，请重新下载。'
                            : (message || '请先下载离线语音模型。')
                    );
                    setModelModalOpen(true);
                    return;
                }
                setNotice(message || '语音朗读失败，请重试');
            },
        });
        speechRef.current = player;
        return () => {
            if (speechRef.current === player) speechRef.current = null;
            try {
                player.dispose();
            } catch {
                /* ignore */
            }
        };
    }, [speechAvailable, handleSpeechChapter]);

    useEffect(() => {
        if (speechStatus === 'idle') setSpeechPlayerOpen(false);
    }, [speechStatus]);

    /** 模型就绪后真正启动朗读（在此之前只负责准备文本并交给原生队列） */
    const beginSpeech = useCallback(async () => {
        const player = speechRef.current;
        if (!player) {
            setNotice('当前客户端不支持听书');
            return;
        }
        if (speechStartingRef.current) return;
        const rendition = renditionRef.current;
        if (!rendition) return;
        speechStartingRef.current = true;
        try {
            const startIndexRaw = Number(rendition.location?.start?.index);
            const startIndex = Number.isFinite(startIndexRaw) ? startIndexRaw : chapterIndexRef.current;
            const href = rendition.location?.start?.href
                || String(ebookRef.current?.spine?.get?.(startIndex)?.href || '');
            const chunks = await chapterSpeechChunks(startIndex, href);
            if (player.active) return;
            if (!chunks.length) {
                setNotice('当前章节没有可朗读的内容');
                return;
            }
            const title = currentTocTitle(href, startIndex);
            const meta = {index: startIndex, href, title, key: startIndex};
            speechSessionRef.current += 1;
            speechPlayingSpineRef.current = startIndex;
            speechQueuedSpineRef.current = startIndex;
            speechPreloadChainRef.current = Promise.resolve();
            setSpeechChapterTitle(title);
            player.setRate(speechRateRef.current);
            player.setVolume(speechVolumeRef.current);
            if (!player.start(chunks, title, book.title, meta)) {
                setNotice('无法启动语音朗读');
                return;
            }
            setSpeechPlayerOpen(true);
            void preloadSpeechAhead();
        } finally {
            speechStartingRef.current = false;
        }
    }, [book.title, chapterSpeechChunks, currentTocTitle, preloadSpeechAhead]);

    /** 点击「听书」入口：先确认离线语音模型是否就绪，未下载时弹出独立下载界面 */
    const startSpeech = useCallback(async () => {
        const player = speechRef.current;
        if (!player) {
            setNotice('当前客户端不支持听书');
            return;
        }
        const voice = speechVoiceRef.current;
        let state = null;
        try {
            state = await api.ttsModelStatus(voice);
        } catch (err) {
            setNotice(`检查离线语音模型失败：${errorText(err)}`);
            return;
        }
        if (speechRef.current !== player) return;
        if (String(state?.status || '') !== 'installed') {
            setModelModalVoice(voice);
            setModelModalNotice('');
            setModelModalIntent('start');
            setModelModalOpen(true);
            return;
        }
        await beginSpeech();
    }, [beginSpeech]);

    const toggleSpeech = useCallback(() => {
        const player = speechRef.current;
        if (!player) return;
        if (player.active) player.toggle();
        else void startSpeech();
    }, [startSpeech]);

    const changeSpeechSleepTimer = useCallback((minutes) => {
        speechRef.current?.setSleepTimer(minutes);
    }, []);

    const stopSpeech = useCallback(() => {
        speechSessionRef.current += 1;
        speechPlayingSpineRef.current = -1;
        speechQueuedSpineRef.current = -1;
        speechPreloadChainRef.current = Promise.resolve();
        setSpeechChapterTitle('');
        setSpeechBusy('');
        setSpeechText('');
        setSpeechPlayerOpen(false);
        try {
            speechRef.current?.stop();
        } catch {
            /* ignore */
        }
    }, []);

    const prevSpeechSentence = useCallback(() => {
        try {
            speechRef.current?.prev();
        } catch {
            /* ignore */
        }
    }, []);

    const nextSpeechSentence = useCallback(() => {
        try {
            speechRef.current?.next();
        } catch {
            /* ignore */
        }
    }, []);

    const changeSpeechRate = useCallback((rate) => {
        const value = Number(rate);
        if (!Number.isFinite(value)) return;
        setSpeechRate(value);
        speechRateRef.current = value;
        saveSpeechRate(value);
        speechRef.current?.setRate(value);
    }, []);

    const changeSpeechVolume = useCallback((volume) => {
        const value = Number(volume);
        if (!Number.isFinite(value)) return;
        setSpeechVolume(value);
        speechVolumeRef.current = value;
        saveSpeechVolume(value);
        speechRef.current?.setVolume(value);
    }, []);

    const applySpeechVoice = useCallback((voice) => {
        const value = Number(voice);
        if (!Number.isFinite(value)) return;
        const normalized = SPEECH_VOICES.some((item) => item.value === value)
            ? value
            : loadSpeechVoice();
        setSpeechVoice(normalized);
        speechVoiceRef.current = normalized;
        saveSpeechVoice(normalized);
        speechRef.current?.setVoice(normalized);
    }, []);

    const changeSpeechVoice = useCallback(async (voice) => {
        const value = Number(voice);
        if (!Number.isFinite(value) || value === speechVoiceRef.current) return;
        let state = null;
        try {
            state = await api.ttsModelStatus(value);
        } catch (err) {
            setNotice(`检查离线语音模型失败：${errorText(err)}`);
            return;
        }
        if (String(state?.status || '') !== 'installed') {
            setModelModalVoice(value);
            setModelModalIntent('voice');
            setModelModalNotice(`音色「${formatSpeechVoice(value)}」尚未下载，下载后即可切换。`);
            setModelModalOpen(true);
            return;
        }
        applySpeechVoice(value);
    }, [applySpeechVoice]);

    /** 查看原文：跳到正在朗读的章节，不打断播放 */
    const showSpeechText = useCallback(() => {
        const spineIndex = speechPlayingSpineRef.current;
        const rendition = renditionRef.current;
        if (rendition && spineIndex >= 0) {
            const href = String(ebookRef.current?.spine?.get?.(spineIndex)?.href || spineIndex);
            Promise.resolve(rendition.display(href || spineIndex)).catch(() => {});
        }
        setSpeechPlayerOpen(false);
    }, []);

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
            } else if (speechPlayerOpen) {
                event.preventDefault();
                showSpeechText();
            }
            return;
        }
        if (loading || error || settingsOpen || speechPlayerOpen || tocOpen || menuOpen || aiOpen) return;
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
        stopSpeech();
        const last = lastReportRef.current;
        onProgressRef.current?.(book.r2Key, {
            progress: safeProgress(last.progress >= 0 ? last.progress : progress),
            readCfi: last.cfi || book.readCfi || null,
            readCfiVersion: book.version,
            readChapter: chapterTitle || null,
            lastReadAt: Date.now(),
        });
        onClose?.();
    }, [book.r2Key, book.version, book.readCfi, chapterTitle, progress, onClose, stopSpeech]);

    useAndroidBack(() => {
        if (settingsOpen) {
            setSettingsOpen(false);
            return true;
        }
        if (speechPlayerOpen) {
            showSpeechText();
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
        let selectionTimer = 0;
        let extraScrollContainer = null;
        const viewport = viewerRef.current;
        const hideAiSelection = () => setAiSelection(null);
        viewport?.addEventListener('scroll', hideAiSelection, {passive: true});
        exitingRef.current = false;
        try { speechRef.current?.stop(); } catch { /* ignore */ }
        chapterIndexRef.current = 0;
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
                if (rendition.manager?.container && rendition.manager.container !== viewport) {
                    extraScrollContainer = rendition.manager.container;
                    extraScrollContainer.addEventListener('scroll', hideAiSelection, {passive: true});
                }

                const reportSelection = (contents) => {
                    if (cancelled) return;
                    const doc = contents?.document;
                    if (!doc) return;
                    let selection = null;
                    let text = '';
                    try {
                        selection = doc.defaultView?.getSelection?.() || null;
                        text = normalizeSelectionText(selection?.toString?.() || '');
                    } catch {
                        text = '';
                    }
                    if (!text || !selection?.rangeCount) {
                        setAiSelection(null);
                        return;
                    }
                    let rect = null;
                    try {
                        const range = selection.getRangeAt(0);
                        const rects = Array.from(range.getClientRects())
                            .filter((item) => item.width > 0 && item.height > 0);
                        rect = rects[rects.length - 1] || range.getBoundingClientRect();
                    } catch {
                        rect = null;
                    }
                    const overlay = overlayRef.current;
                    if (!rect || !overlay) return;
                    const frameRect = doc.defaultView?.frameElement?.getBoundingClientRect?.()
                        || {left: 0, top: 0};
                    const overlayRect = overlay.getBoundingClientRect();
                    const width = overlayRect.width || window.innerWidth || 360;
                    const height = overlayRect.height || window.innerHeight || 640;
                    const centerX = frameRect.left + rect.left + rect.width / 2 - overlayRect.left;
                    const topY = frameRect.top + rect.top - overlayRect.top;
                    const bottomY = frameRect.top + rect.bottom - overlayRect.top;
                    const x = clamp(centerX, 110, Math.max(110, width - 110));
                    const y = topY > 120 ? topY - 48 : clamp(bottomY + 10, 70, height - 120);
                    setAiSelection({text, x, y});
                };
                const scheduleSelectionReport = (contents) => {
                    if (selectionTimer) window.clearTimeout(selectionTimer);
                    selectionTimer = window.setTimeout(() => {
                        selectionTimer = 0;
                        if (!cancelled) reportSelection(contents);
                    }, 140);
                };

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
                        const onSelectionChange = () => scheduleSelectionReport(contents);
                        for (const eventName of ['mouseup', 'touchend', 'keyup', 'selectionchange']) {
                            doc.addEventListener(eventName, onSelectionChange, {passive: true});
                        }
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
            if (selectionTimer) window.clearTimeout(selectionTimer);
            viewport?.removeEventListener('scroll', hideAiSelection);
            extraScrollContainer?.removeEventListener('scroll', hideAiSelection);
            setAiSelection(null);
            autoScrollRef.current = 0;
            try { speechRef.current?.stop(); } catch { /* ignore */ }
            try { rendition?.destroy(); } catch { /* ignore */ }
            try { ebook?.destroy(); } catch { /* ignore */ }
            renditionRef.current = null;
            ebookRef.current = null;
            locationsRef.current = null;
            if (viewerRef.current) viewerRef.current.innerHTML = '';
        };
    }, [book.id, book.path, book.version, book.format, reloadKey, currentTocTitle, pushProgress]);

    // 自动滚动：隐藏工具栏后按设置速度滚动，连续滚动会在接近底部时自动追加下一章
    useEffect(() => {
        autoScrollRef.current = 0;
        if (!prefs.autoScrollSpeed || loading || error) return undefined;
        if (controlsVisible) return undefined;
        const speed = prefs.autoScrollSpeed;
        const pxPerSecond = speed === 1 ? 18 : speed === 2 ? 32 : 56;
        let lastFillAt = 0;
        const timer = window.setInterval(() => {
            const rendition = renditionRef.current;
            const ebook = ebookRef.current;
            if (!rendition || !ebook) return;
            const container = rendition.manager?.container || viewerRef.current;
            if (!container) return;
            const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
            if (container.scrollTop >= maxScroll - 2) {
                const spineIndex = Number(rendition.location?.start?.index);
                const total = ebook.spine?.length || 0;
                if (Number.isFinite(spineIndex) && spineIndex < total - 1) {
                    const now = Date.now();
                    if (now - lastFillAt > 800) {
                        lastFillAt = now;
                        rendition.manager?.fill?.();
                    }
                    return;
                }
                autoScrollRef.current = 0;
                updatePrefs({...prefsRef.current, autoScrollSpeed: 0});
                setNotice('已读到末尾，自动滚动已关闭');
                return;
            }
            container.scrollTop += pxPerSecond / 30;
        }, 33);
        return () => window.clearInterval(timer);
    }, [prefs.autoScrollSpeed, controlsVisible, loading, error, updatePrefs]);

    zoneHandlerRef.current = (zone) => {
        setAiSelection(null);
        if (zone === 'center') {
            setControlsVisible((visible) => !visible);
            return;
        }
        if (zone === 'left') scrollPage(-1);
        else if (zone === 'right') scrollPage(1);
    };

    const cycleTheme = () => {
        const index = READER_THEMES.findIndex((item) => item.key === prefs.theme);
        const next = READER_THEMES[(Math.max(0, index) + 1) % READER_THEMES.length];
        updatePrefs({...prefs, theme: next.key});
    };

    const handleTocSelect = async (item) => {
        setTocOpen(false);
        stopSpeech();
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

    return (
        <div className="reader-overlay" style={themeStyle(theme)} ref={overlayRef}>
            <ReaderTopBar
                book={book}
                chapterTitle={chapterTitle}
                controlsVisible={controlsVisible}
                menuOpen={menuOpen}
                onToggleMenu={() => { setAiSelection(null); setMenuOpen((v) => !v); }}
                onBack={closeReader}
                onOpenToc={() => { setAiSelection(null); setTocOpen(true); }}
                onOpenSettings={() => { setAiSelection(null); setSettingsOpen(true); }}
                onOpenAi={() => { setAiSelection(null); setMenuOpen(false); aiRef.current?.open(); }}
                onCycleTheme={cycleTheme}
                theme={theme}
                speechAvailable={speechAvailable}
                speechStatus={speechStatus}
                onSpeechToggle={toggleSpeech}
            />
            {speechStatus !== 'idle' ? (
                <SpeechMiniBar
                    theme={theme}
                    status={speechStatus}
                    busy={speechBusy}
                    title={speechChapterTitle || chapterTitle}
                    onOpenPlayer={() => { setAiSelection(null); setSpeechPlayerOpen(true); }}
                    onToggle={toggleSpeech}
                    onPrev={prevSpeechSentence}
                    onNext={nextSpeechSentence}
                    onStop={stopSpeech}
                />
            ) : null}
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
            <ReaderSelectionBar
                selection={aiSelection}
                onExplain={() => {
                    const text = aiSelection?.text;
                    setAiSelection(null);
                    if (text) aiRef.current?.run('explain', text);
                }}
                onTranslate={() => {
                    const text = aiSelection?.text;
                    setAiSelection(null);
                    if (text) aiRef.current?.run('translate', text);
                }}
                onAttach={() => {
                    const text = aiSelection?.text;
                    setAiSelection(null);
                    if (text) aiRef.current?.attach(text);
                }}
            />
            <BookAiPanel
                ref={aiRef}
                book={book}
                chapterTitle={chapterTitle}
                getContext={captureAiContext}
                onOpenChange={setAiOpen}
            />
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
            {speechAvailable ? (
                <SpeechPlayerOverlay
                    open={speechPlayerOpen && speechStatus !== 'idle'}
                    theme={theme}
                    book={book}
                    coverUrl={speechCoverUrl}
                    chapterTitle={speechChapterTitle}
                    status={speechStatus}
                    busy={speechBusy}
                    text={speechText}
                    notice={notice}
                    speechVoice={speechVoice}
                    speechRate={speechRate}
                    speechVolume={speechVolume}
                    sleepTimerMinutes={speechSleepMinutes}
                    sleepTimerRemainingMs={speechSleepRemainingMs}
                    onClose={showSpeechText}
                    onToggle={toggleSpeech}
                    onPrev={prevSpeechSentence}
                    onNext={nextSpeechSentence}
                    onStop={stopSpeech}
                    onSpeechVoiceChange={changeSpeechVoice}
                    onSpeechRateChange={changeSpeechRate}
                    onSpeechVolumeChange={changeSpeechVolume}
                    onSleepTimerChange={changeSpeechSleepTimer}
                />
            ) : null}
            {speechAvailable ? (
                <SpeechModelModal
                    open={modelModalOpen}
                    intent={modelModalIntent}
                    notice={modelModalNotice}
                    voice={modelModalVoice}
                    onVoiceChange={setModelModalVoice}
                    onClose={() => {
                        setModelModalOpen(false);
                        setModelModalNotice('');
                    }}
                    onReady={() => {
                        const target = modelModalVoice;
                        const shouldStart = modelModalIntent === 'start';
                        setModelModalOpen(false);
                        setModelModalNotice('');
                        applySpeechVoice(target);
                        if (shouldStart) void beginSpeech();
                    }}
                />
            ) : null}
        </div>
    );
}

function PdfPage({pdf, pageIndex, width, height, pixelRatio, onError}) {
    const canvasRef = useRef(null);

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

    return <canvas ref={canvasRef} className="pdf-canvas" style={{width: `${width}px`, height: `${height}px`}}/>;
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
    const [renderRange, setRenderRange] = useState({start: 0, end: 0});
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
    const aiRef = useRef(null);
    const pdfPageTextCacheRef = useRef(new Map());

    useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
    useEffect(() => { onCacheUpdatedRef.current = onCacheUpdated; }, [onCacheUpdated]);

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

    const capturePdfAiContext = useCallback(async () => {
        const pdf = pdfRef.current;
        const page = currentPageRef.current;
        let text = '';
        if (pdf) {
            const cache = pdfPageTextCacheRef.current;
            if (cache.has(page)) {
                text = cache.get(page);
            } else {
                text = await capturePdfPageText(pdf, page);
                if (cache.size > 24) cache.clear();
                cache.set(page, text);
            }
        }
        return {
            chapterTitle: pageCount > 0 ? `第 ${page + 1} / ${pageCount} 页` : 'PDF',
            context: text,
        };
    }, [pageCount]);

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
        setRenderRange({start: 0, end: 0});
        currentPageRef.current = 0;
        pendingScrollRef.current = null;
        lastReportRef.current = {progress: -1, ts: 0};
        pdfPageTextCacheRef.current.clear();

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
    }, [loading, error, pageSizes, pageCount, stageWidth, pushProgress]);

    const goPage = (nextIndex) => {
        if (loading || error || pageCount <= 0) return;
        const index = clamp(nextIndex, 0, pageCount - 1);
        currentPageRef.current = index;
        setPageIndex(index);
        const pct = pageCount <= 1 ? 100 : (index / (pageCount - 1)) * 100;
        pushProgress(pct, true);
        const stage = stageRef.current;
        const slot = slotsRef.current[index];
        if (stage && slot) {
            const top = slot.getBoundingClientRect().top - stage.getBoundingClientRect().top + stage.scrollTop - 10;
            stage.scrollTo({top: Math.max(0, top), behavior: 'smooth'});
        }
    };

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
    const pageHeights = pageSizes
        ? pageSizes.map((size) => Math.max(1, Math.round(stageWidth * (size.height / size.width))))
        : [];

    return (
        <div className="reader-overlay pdf-reader">
            <div className="pdf-topbar">
                <button className="reader-icon-btn" onClick={onClose} aria-label="返回书架">←</button>
                <div className="reader-title-wrap">
                    <div className="reader-title">{book.title}</div>
                    <div className="reader-subtitle">
                        {pageCount > 0 ? `PDF · 第 ${pageIndex + 1} / ${pageCount} 页 · ${percent}%` : 'PDF'}
                    </div>
                </div>
                <button
                    className="reader-icon-btn reader-ai-top-btn"
                    onClick={() => aiRef.current?.open()}
                    aria-label="AI 伴读"
                    title="AI 伴读"
                >
                    <SparkleIcon/>
                </button>
                <span className="pdf-top-spacer"/>
            </div>
            <div className="pdf-stage" ref={stageRef}>
                {loading ? <ReaderLoading text={loadingText}/> : null}
                {!loading && error ? <ReaderError error={error} onRetry={retry} onClose={onClose}/> : null}
                {!loading && !error && pageSizes ? (
                    <div className="pdf-pages" ref={pagesRef} style={{width: `${stageWidth}px`}}>
                        {pageSizes.map((size, index) => {
                            const height = pageHeights[index];
                            const shouldRender = index >= renderRange.start && index <= renderRange.end;
                            return (
                                <div
                                    key={index}
                                    className="pdf-page-slot"
                                    style={{height: `${height}px`}}
                                    ref={(el) => { slotsRef.current[index] = el; }}
                                >
                                    {shouldRender ? (
                                        <PdfPage
                                            pdf={pdfRef.current}
                                            pageIndex={index}
                                            width={stageWidth}
                                            height={height}
                                            pixelRatio={pixelRatio}
                                            onError={handlePageError}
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
            <div className="reader-bottom pdf-bottom">
                <div className="reader-bottom-head">
                    <span className="reader-bottom-title">
                        {pageCount > 0 ? `第 ${pageIndex + 1} / ${pageCount} 页` : '—'}
                    </span>
                    <span className="reader-bottom-percent">{percent}%</span>
                </div>
                <input
                    className="reader-slider"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={percent}
                    disabled={loading || !!error || pageCount <= 1}
                    onChange={(e) => {
                        const value = Number(e.target.value);
                        const total = pageCount;
                        if (total <= 0) return;
                        goPage(Math.round((value / 100) * (total - 1)));
                    }}
                />
                <div className="reader-bottom-row">
                    <button className="reader-pill-btn" disabled={pageIndex <= 0 || loading} onClick={() => goPage(pageIndex - 1)}>
                        上一页
                    </button>
                    <span className="reader-chapter-count">{pageCount > 0 ? `${pageIndex + 1} / ${pageCount}` : '—'}</span>
                    <button className="reader-pill-btn" disabled={pageIndex >= pageCount - 1 || loading} onClick={() => goPage(pageIndex + 1)}>
                        下一页
                    </button>
                </div>
            </div>
            <BookAiPanel
                ref={aiRef}
                book={book}
                chapterTitle={pageCount > 0 ? `第 ${pageIndex + 1} / ${pageCount} 页` : 'PDF'}
                getContext={capturePdfAiContext}
            />
        </div>
    );
}

export default function BookReader(props) {
    const format = String(props.book?.format || 'epub').toLowerCase();
    return format === 'pdf' ? <PdfReader {...props}/> : <EpubReader {...props}/>;
}
