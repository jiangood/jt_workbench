/**
 * 全局听书播放器（跨页面保持播放）。
 *
 * 原生 Android TTS 队列由 SpeechPlayer 驱动；本模块负责在应用层面持有当前书籍、
 * 章节加载与预读、封面、模型弹窗与播放状态，供书籍页、阅读器和顶部状态栏共享。
 * 切换页面不会销毁本模块，因此听书会像音乐一样继续播放。
 */

import {useRef, useSyncExternalStore} from 'react';
import ePub, {EpubCFI} from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import PdfWorker from './pdfWorker.js?worker';
import {api, errorText} from './api.js';
import {ensureBookProgressLoaded, getBookProgressFile, updateBookProgress} from './bookProgress.js';
import {registerSpeechStopper, stopMusicForSpeech} from './playbackBus.js';
import {
    SpeechPlayer,
    domToText,
    listSpeechVoices,
    loadSpeechRate,
    loadSpeechVoice,
    loadSpeechVolume,
    saveSpeechRate,
    saveSpeechVoice,
    saveSpeechVolume,
    speechProtocolUrl,
    speechSupported,
    speechTitleInBody,
    splitSpeechTextDetailed,
} from './speech.js';

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}

function safeProgress(n) {
    const value = Number(n);
    if (!Number.isFinite(value)) return 0;
    return clamp(Math.round(value), 0, 100);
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

const initialState = {
    status: 'idle',
    starting: false,
    busy: '',
    text: '',
    prevText: '',
    nextText: '',
    lines: [],
    paragraphEnds: [],
    book: null,
    coverUrl: '',
    chapterTitle: '',
    chapterIndex: -1,
    chunkIndex: -1,
    chunkCount: 0,
    chapterCount: 0,
    rate: loadSpeechRate(),
    voice: loadSpeechVoice(),
    voiceLabel: '',
    voices: [],
    volume: loadSpeechVolume(),
    sleepMinutes: 0,
    sleepRemainingMs: 0,
    notice: '',
    overlayOpen: false,
    reveal: null,
    cloudActive: false,
    cloudVoiceLabel: '',
    cloudModel: '',
};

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
}

export function useSpeechPlayer() {
    return useSyncExternalStore(subscribe, getState, getState);
}

export function useSpeechSelector(selector, equality = Object.is) {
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

export function getSpeechState() {
    return state;
}

let speech = null;
let session = null;
let sessionToken = 0;
let coverUrl = '';
let noticeTimer = 0;
let lastProgressPersistAt = 0;
let revealSeq = 0;

/** 听书过程中章节内进度（按朗读句子块比例估算）最多每 15 秒写入一次进度文件 */
const SPEECH_PROGRESS_SAVE_MS = 15000;

function revokeCover() {
    if (!coverUrl) return;
    try {
        URL.revokeObjectURL(coverUrl);
    } catch {
        /* ignore */
    }
    coverUrl = '';
}

function showNotice(message) {
    const text = String(message || '').trim();
    if (!text) return;
    setState({notice: text});
    if (noticeTimer) window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => {
        noticeTimer = 0;
        if (state.notice === text) setState({notice: ''});
    }, 3600);
}

function disposeSession() {
    const current = session;
    session = null;
    if (!current) return;
    try {
        current.ebook?.destroy?.();
    } catch {
        /* ignore */
    }
    try {
        current.loadingTask?.destroy?.();
    } catch {
        /* ignore */
    }
    try {
        current.pdf?.destroy?.();
    } catch {
        /* ignore */
    }
    try {
        current.worker?.terminate?.();
    } catch {
        /* ignore */
    }
}

function cleanupAfterStop() {
    if (session?.progressReady && !session.finishedSaved) {
        persistSpeechProgress({force: true});
    }
    sessionToken += 1;
    disposeSession();
    revokeCover();
    if (state.status === 'idle'
        && !state.starting
        && !state.book
        && !state.overlayOpen
        && !state.coverUrl) {
        return;
    }
    setState({
        status: 'idle',
        starting: false,
        busy: '',
        text: '',
        prevText: '',
        nextText: '',
        lines: [],
        paragraphEnds: [],
        book: null,
        coverUrl: '',
        chapterTitle: '',
        chapterIndex: -1,
        chunkIndex: -1,
        chunkCount: 0,
        chapterCount: 0,
        overlayOpen: false,
        reveal: null,
        cloudActive: false,
        cloudVoiceLabel: '',
        cloudModel: '',
    });
}

function handlePlayerState(status) {
    if (status === 'idle') {
        cleanupAfterStop();
        return;
    }
    setState({status});
    if (status === 'paused') persistSpeechProgress({force: true});
}

function handlePlayerError(message, code) {
    showNotice(message || '语音朗读失败，请重试');
}

function normalizeVoiceList(raw) {
    return (Array.isArray(raw?.voices) ? raw.voices : [])
        .map((item) => ({
            value: String(item?.value ?? item?.id ?? ''),
            label: String(item?.label || item?.value || '系统语音'),
            hint: String(item?.hint || ''),
            lang: String(item?.lang || ''),
        }))
        .filter((item) => item.value);
}

let voicesPromise = null;

/** 读取/刷新系统语音列表，返回 {available, voices, message} */
export async function ensureSpeechVoices() {
    if (voicesPromise) return voicesPromise;
    voicesPromise = (async () => {
        try {
            const info = await listSpeechVoices();
            const voices = normalizeVoiceList(info);
            let voice = state.voice;
            if (!voices.some((item) => item.value === voice)) {
                voice = voices[0]?.value || '';
            }
            const voiceLabel = voices.find((item) => item.value === voice)?.label || '';
            setState({voices, voice, voiceLabel});
            if (speech) speech.setVoice(voice);
            return {
                available: !!info?.available && voices.length > 0,
                voices,
                message: String(info?.message || ''),
            };
        } catch (err) {
            return {
                available: false,
                voices: [],
                message: `读取系统语音失败：${errorText(err)}`,
            };
        } finally {
            voicesPromise = null;
        }
    })();
    return voicesPromise;
}

function applySpeechVoice(voice) {
    const value = String(voice ?? '');
    const found = state.voices.find((item) => item.value === value);
    if (!found) return false;
    setState({voice: found.value, voiceLabel: found.label || ''});
    saveSpeechVoice(found.value);
    speech?.setVoice(found.value);
    return true;
}

function ensureSpeechPlayer() {
    if (!speechSupported()) return null;
    if (speech) return speech;
    speech = new SpeechPlayer({
        onState: handlePlayerState,
        onBusy: (busy) => setState({busy: busy || ''}),
        onText: (text) => setState({text: text || ''}),
        onDrained: () => {
            void continueAfterDrain();
        },
        onChapter: (meta) => handleSpeechChapter(meta),
        onChunk: (meta) => handleSpeechChunk(meta),
        onNotice: (message) => showNotice(message),
        onSleepTimer: (timerState) => {
            setState({
                sleepMinutes: Number(timerState?.minutes) || 0,
                sleepRemainingMs: Number(timerState?.remainingMs) || 0,
            });
        },
        onError: (message, code) => handlePlayerError(message, code),
    });
    return speech;
}

export function initSpeechPlayer() {
    if (!speechSupported()) return null;
    const player = ensureSpeechPlayer();
    void ensureSpeechVoices();
    return player;
}

function epubChapterLocation(current, index, fraction) {
    const total = Math.max(1, Number(current.total) || 1);
    const idx = clamp(Math.floor(Number(index) || 0), 0, total - 1);
    const frac = clamp(Number(fraction) || 0, 0, 1);
    let start = idx / total;
    let end = (idx + 1) / total;
    if (current.locationsReady) {
        try {
            const section = current.ebook.spine?.get?.(idx);
            if (section?.cfiBase) {
                const startCfi = new EpubCFI(null, section.cfiBase).toString();
                const startPct = current.ebook.locations?.percentageFromCfi?.(startCfi);
                if (Number.isFinite(startPct) && startPct >= 0) {
                    start = clamp(startPct, 0, 1);
                    const nextSection = current.ebook.spine?.get?.(idx + 1);
                    if (nextSection?.cfiBase) {
                        const nextCfi = new EpubCFI(null, nextSection.cfiBase).toString();
                        const nextPct = current.ebook.locations?.percentageFromCfi?.(nextCfi);
                        if (Number.isFinite(nextPct) && nextPct > start) {
                            end = clamp(nextPct, 0, 1);
                        }
                    } else if (idx >= total - 1) {
                        end = 1;
                    }
                }
            }
        } catch {
            /* 定位点不可用时回退章节比例 */
        }
    }
    if (end <= start) end = Math.min(1, start + 1 / total);
    return {percent: Math.round((start + (end - start) * frac) * 100), index: idx};
}

function epubCfiFor(current, index, percent) {
    if (current.locationsReady) {
        try {
            const cfi = current.ebook.locations?.cfiFromPercentage?.(clamp(percent / 100, 0, 1));
            if (cfi) return cfi;
        } catch {
            /* 回退章节起始 CFI */
        }
    }
    try {
        const section = current.ebook.spine?.get?.(clamp(Math.floor(Number(index) || 0), 0, current.total - 1));
        if (section?.cfiBase) return new EpubCFI(null, section.cfiBase).toString();
    } catch {
        /* 没有可用 CFI 时仅保存百分比 */
    }
    return null;
}

function speechProgressPatch(current, finished, now) {
    const book = current.book || {};
    if (!book.r2Key) return null;
    let progress;
    let readCfi = null;
    let readCfiVersion = null;
    if (current.type === 'pdf') {
        const total = Math.max(0, Number(current.total) || 0);
        const index = clamp(Math.floor(Number(current.playingIndex) || 0), 0, Math.max(0, total - 1));
        progress = total <= 1 ? 0 : Math.round((index / (total - 1)) * 100);
    } else {
        const loc = epubChapterLocation(current, current.playingIndex, current.fraction);
        progress = loc.percent;
        readCfi = epubCfiFor(current, loc.index, progress);
        readCfiVersion = readCfi ? (book.version || null) : null;
    }
    progress = clamp(Math.round(progress), 0, 100);
    const currentItem = getBookProgressFile()?.items?.[book.r2Key] || {};
    const patch = {
        bookId: book.id,
        progress,
        readCfi,
        readCfiVersion,
        readChapter: current.currentTitle || state.chapterTitle || null,
        lastReadAt: now,
    };
    if (finished) {
        patch.progress = 100;
        patch.status = 'read';
        patch.finishedAt = now;
    } else if (currentItem.status !== 'read') {
        patch.status = 'reading';
        patch.finishedAt = null;
    }
    return {key: book.r2Key, patch};
}

/** 将听书当前章节/页位置写回阅读进度（与阅读器共用同一份进度文件） */
function persistSpeechProgress({force = false, finished = false} = {}) {
    const current = session;
    if (!current?.progressReady) return;
    if (current.finished) finished = true;
    if (finished && current.finishedSaved) return;
    const now = Date.now();
    if (!force && !finished && now - lastProgressPersistAt < SPEECH_PROGRESS_SAVE_MS) return;
    const data = speechProgressPatch(current, finished, now);
    if (!data) return;
    lastProgressPersistAt = now;
    if (finished) current.finishedSaved = true;
    updateBookProgress(data.key, data.patch);
}

function handleSpeechChapter(meta) {
    if (!meta) return;
    const current = session;
    const nextChapterIndex = Number.isFinite(Number(meta.index)) ? Number(meta.index) : state.chapterIndex;
    if (current) {
        current.playingIndex = Number(meta.index);
        current.currentTitle = meta.title || current.currentTitle;
        current.fraction = 0;
        persistSpeechProgress({force: true});
    }
    const entry = current?.chapterCache?.get(nextChapterIndex);
    const chapterChunks = entry?.chunks || [];
    const chapterEnds = entry?.paragraphEnds || [];
    setState({
        chapterTitle: meta.title || state.chapterTitle,
        chapterIndex: nextChapterIndex,
        chunkIndex: -1,
        chunkCount: 0,
        prevText: '',
        nextText: '',
        lines: chapterChunks.map((text) => String(text || '')),
        paragraphEnds: chapterChunks.map((_, index) => (
            chapterEnds.length ? !!chapterEnds[index] : index === chapterChunks.length - 1
        )),
    });
    void preloadAhead(sessionToken);
}

function handleSpeechChunk(meta) {
    if (!meta || !session) return;
    const chapterIndex = Number(meta.index);
    if (!Number.isFinite(chapterIndex) || chapterIndex !== session.playingIndex) return;
    const total = Number(meta.chunkCount) || 0;
    const chunkIndex = Number(meta.chunkIndex) || 0;
    if (total > 0 && chunkIndex >= 0) {
        session.fraction = clamp((chunkIndex + 0.5) / total, 0, 1);
    }
    persistSpeechProgress({force: false});
    const entry = session.chapterCache?.get(chapterIndex);
    const chunks = entry?.chunks || [];
    const chapterEnds = entry?.paragraphEnds || [];
    let prevText = chunkIndex > 0 ? String(chunks[chunkIndex - 1] || '') : '';
    let nextText = chunkIndex + 1 < chunks.length ? String(chunks[chunkIndex + 1] || '') : '';
    if (!prevText && chunkIndex <= 0) {
        const prevChunks = session.chapterCache?.get(chapterIndex - 1)?.chunks;
        if (prevChunks?.length) prevText = String(prevChunks[prevChunks.length - 1] || '');
    }
    if (!nextText && chunkIndex >= chunks.length - 1) {
        const nextChunks = session.chapterCache?.get(chapterIndex + 1)?.chunks;
        if (nextChunks?.length) nextText = String(nextChunks[0] || '');
    }
    const lines = chunks.length ? chunks.map((text) => String(text || '')) : state.lines;
    const paragraphEnds = chunks.length
        ? chunks.map((_, index) => (chapterEnds.length ? !!chapterEnds[index] : index === chunks.length - 1))
        : state.paragraphEnds;
    setState({chunkIndex, chunkCount: total, prevText, nextText, lines, paragraphEnds});
}

async function loadBookCover(book, token) {
    if (!book?.id || !book?.version) return;
    try {
        const bytes = await api.bookGetCover(book.id, book.version);
        if (token !== sessionToken) return;
        const blob = new Blob([bytes], {type: 'image/jpeg'});
        const nextUrl = URL.createObjectURL(blob);
        if (token !== sessionToken) {
            URL.revokeObjectURL(nextUrl);
            return;
        }
        revokeCover();
        coverUrl = nextUrl;
        setState({coverUrl: nextUrl});
    } catch {
        /* 没有封面时使用书名首字 */
    }
}

function resolveStartIndexEpub(ebook, book, options) {
    const total = Number(ebook.spine?.length) || 0;
    if (total <= 0) return 0;
    const explicit = Number(options?.startIndex);
    if (Number.isFinite(explicit) && explicit >= 0) {
        return clamp(Math.floor(explicit), 0, total - 1);
    }
    const cfi = options?.readCfi
        || (book?.readCfiVersion && book.readCfiVersion !== book.version ? '' : book?.readCfi)
        || '';
    if (cfi) {
        try {
            const section = ebook.spine.get(cfi);
            if (section && Number.isFinite(Number(section.index))) {
                return clamp(Number(section.index), 0, total - 1);
            }
        } catch {
            /* CFI 解析失败时回退百分比 */
        }
    }
    const progress = safeProgress(book?.progress);
    if (progress > 0 && ebook.locations) {
        try {
            const raw = options?.cachedLocations;
            if (Array.isArray(raw) && raw.length) {
                ebook.locations.load(raw);
                const target = ebook.locations.cfiFromPercentage(clamp(progress / 100, 0, 1));
                const section = ebook.spine.get(target);
                if (section && Number.isFinite(Number(section.index))) {
                    return clamp(Number(section.index), 0, total - 1);
                }
            }
        } catch {
            /* 定位缓存不可用 */
        }
        return clamp(Math.floor((progress / 100) * total), 0, total - 1);
    }
    return 0;
}

async function loadEpubSession(book, options, token) {
    const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
    if (token !== sessionToken) return null;
    if (!bytes) throw new Error('读取书籍文件失败');
    const buffer = bytes instanceof ArrayBuffer
        ? bytes
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const ebook = ePub(buffer, {openAs: 'binary'});
    try {
        await ebook.ready;
    } catch (err) {
        try { ebook.destroy(); } catch { /* ignore */ }
        throw err;
    }
    if (token !== sessionToken) {
        try { ebook.destroy(); } catch { /* ignore */ }
        return null;
    }
    const navigation = await ebook.loaded.navigation.catch(() => null);
    const toc = flattenToc(navigation?.toc || []);
    let cachedLocations = null;
    try {
        const raw = await api.cacheGet(`book_locations_${book.id}_${book.version}`);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length) cachedLocations = parsed;
        }
    } catch {
        /* 没有定位缓存时按章节比例估算 */
    }
    const total = Number(ebook.spine?.length) || 0;
    if (total <= 0) {
        try { ebook.destroy(); } catch { /* ignore */ }
        throw new Error('书籍没有可朗读的章节');
    }
    let locationsReady = false;
    if (Array.isArray(cachedLocations) && cachedLocations.length) {
        try {
            ebook.locations.load(cachedLocations);
            locationsReady = true;
        } catch {
            locationsReady = false;
        }
    }
    const startIndex = resolveStartIndexEpub(ebook, book, {...options, cachedLocations});
    const chapterCache = new Map();

    const titleFor = (href, index) => {
        const normalized = normalizeHref(href);
        const match = toc.find((item) => normalizeHref(item.href) === normalized);
        return match?.label || `第 ${index + 1} 章`;
    };

    const getChapter = async (index) => {
        if (chapterCache.has(index)) return chapterCache.get(index);
        const section = ebook.spine?.get?.(index);
        if (!section) return null;
        const href = String(section.href || '');
        const title = titleFor(href, index);
        let node = null;
        try {
            await section.load(ebook.load.bind(ebook));
            if (token !== sessionToken) return null;
            const doc = section.document;
            let body = null;
            try {
                body = doc?.getElementsByTagName?.('body')?.[0] || doc?.body || null;
            } catch {
                body = null;
            }
            node = body || section.contents || doc?.documentElement;
        } catch {
            /* 单章加载失败时尝试直接解析文档 */
        }
        if (!node && section.url) {
            try {
                const xml = await ebook.load(section.url);
                if (token !== sessionToken) return null;
                node = xml?.querySelector?.('body') || xml?.documentElement || null;
            } catch {
                node = null;
            }
        }
        const chunks = [];
        const paragraphEnds = [];
        if (node) {
            const bodyText = domToText(node);
            if (title && !speechTitleInBody(title, bodyText)) {
                const titleChunks = splitSpeechTextDetailed(title);
                for (const item of titleChunks) {
                    chunks.push(item.text);
                    paragraphEnds.push(!!item.paragraphEnd);
                }
                if (paragraphEnds.length) paragraphEnds[paragraphEnds.length - 1] = true;
            }
            for (const item of splitSpeechTextDetailed(bodyText)) {
                chunks.push(item.text);
                paragraphEnds.push(!!item.paragraphEnd);
            }
        }
        const entry = {index, href, title, chunks, paragraphEnds};
        chapterCache.set(index, entry);
        return entry;
    };

    return {
        type: 'epub',
        book,
        ebook,
        total,
        locationsReady,
        startIndex,
        playingIndex: startIndex,
        queuedIndex: startIndex,
        fraction: 0,
        currentTitle: '',
        progressReady: false,
        finished: false,
        finishedSaved: false,
        preloadChain: Promise.resolve(),
        chapterCache,
        getChapter,
    };
}

async function loadPdfSession(book, options, token) {
    const bytes = await api.bookGetFile(book.id, book.path, book.version, book.format);
    if (token !== sessionToken) return null;
    if (!bytes) throw new Error('读取 PDF 文件失败');
    const buffer = bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const worker = new PdfWorker();
    pdfjsLib.GlobalWorkerOptions.workerPort = worker;
    const loadingTask = pdfjsLib.getDocument({data: buffer});
    let pdf;
    try {
        pdf = await loadingTask.promise;
    } catch (err) {
        try { loadingTask.destroy?.(); } catch { /* ignore */ }
        try { worker.terminate?.(); } catch { /* ignore */ }
        throw err;
    }
    if (token !== sessionToken) {
        try { loadingTask.destroy?.(); } catch { /* ignore */ }
        try { pdf.destroy?.(); } catch { /* ignore */ }
        try { worker.terminate?.(); } catch { /* ignore */ }
        return null;
    }
    const total = Number(pdf.numPages) || 0;
    if (total <= 0) {
        try { loadingTask.destroy?.(); } catch { /* ignore */ }
        try { pdf.destroy?.(); } catch { /* ignore */ }
        try { worker.terminate?.(); } catch { /* ignore */ }
        throw new Error('PDF 没有可朗读的页面');
    }
    const explicit = Number(options?.startIndex);
    const progress = safeProgress(book?.progress);
    const startIndex = Number.isFinite(explicit) && explicit >= 0
        ? clamp(Math.floor(explicit), 0, total - 1)
        : clamp(Math.round((progress / 100) * (total - 1)), 0, total - 1);
    const chapterCache = new Map();

    const getChapter = async (index) => {
        if (chapterCache.has(index)) return chapterCache.get(index);
        const page = await pdf.getPage(index + 1);
        if (token !== sessionToken) return null;
        const content = await page.getTextContent();
        let text = '';
        for (const item of content?.items || []) {
            const str = String(item?.str || '');
            if (str) text += str;
            if (item?.hasEOL) text += '\n';
        }
        const title = `第 ${index + 1} / ${total} 页`;
        const detailed = splitSpeechTextDetailed(text);
        const chunks = detailed.map((item) => item.text);
        const paragraphEnds = detailed.map((item) => !!item.paragraphEnd);
        const entry = {index, href: String(index), title, chunks, paragraphEnds};
        chapterCache.set(index, entry);
        return entry;
    };

    return {
        type: 'pdf',
        book,
        loadingTask,
        pdf,
        worker,
        total,
        startIndex,
        playingIndex: startIndex,
        queuedIndex: startIndex,
        fraction: 0,
        currentTitle: '',
        progressReady: false,
        finished: false,
        finishedSaved: false,
        preloadChain: Promise.resolve(),
        chapterCache,
        getChapter,
    };
}

function bookFilenameFromPath(path) {
    const rel = String(path || '').trim().replace(/\\/g, '/');
    const parts = rel.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
}

function buildCloudSentences(rawSentences, chunks, durationMs) {
    const list = Array.isArray(rawSentences) ? rawSentences : [];
    const count = chunks.length;
    if (!count) return [];
    const result = [];
    if (list.length === count) {
        for (let i = 0; i < count; i++) {
            const item = list[i] || {};
            const startMs = Math.max(0, Math.round(Number(item.startMs) || 0));
            const endMs = Math.max(startMs, Math.round(Number(item.endMs) || 0));
            result.push({text: String(chunks[i] || ''), startMs, endMs});
        }
        return result;
    }
    const weights = chunks.map((text) => Math.max(1, String(text || '').length));
    const totalWeight = weights.reduce((sum, value) => sum + value, 0) || count;
    let totalDuration = Math.max(0, Number(durationMs) || 0);
    if (!totalDuration) {
        totalDuration = list.reduce((max, item) => Math.max(max, Number(item?.endMs) || 0), 0);
    }
    if (!totalDuration) totalDuration = totalWeight * 220;
    let cursor = 0;
    for (let i = 0; i < count; i++) {
        const span = (weights[i] / totalWeight) * totalDuration;
        const startMs = Math.round(cursor);
        const endMs = Math.round(cursor + span);
        result.push({text: String(chunks[i] || ''), startMs, endMs});
        cursor += span;
    }
    return result;
}

async function loadCloudManifest(book, total) {
    if (!book?.path || !total) return null;
    let manifest = null;
    try {
        manifest = await api.bookAudioManifest(book.path, book.version);
    } catch {
        return null;
    }
    if (!manifest || Number(manifest.schema) !== 1) return null;
    const chapters = Array.isArray(manifest.chapters) ? manifest.chapters : [];
    const map = new Map();
    for (const chapter of chapters) {
        const index = Number(chapter?.index);
        if (Number.isFinite(index) && index >= 0) map.set(Math.trunc(index), chapter);
    }
    for (let i = 0; i < total; i++) {
        if (!map.has(i)) return null;
    }
    const filename = bookFilenameFromPath(book.path) || String(manifest.book?.filename || '');
    if (!filename) return null;
    return {manifest, map, filename};
}

async function prepareCloudChapter(current, info) {
    if (!current?.cloud || !info) return null;
    const entry = current.cloud.map.get(Number(info.index));
    if (!entry || !entry.audio) return null;
    const prepared = await api.bookAudioChapter(
        current.cloud.filename,
        String(entry.audio),
        String(entry.sha256 || ''),
    );
    if (!prepared?.localPath && !prepared?.cacheName) return null;
    const sentences = buildCloudSentences(entry.sentences, info.chunks || [], entry.durationMs);
    if (!sentences.length) return null;
    const src = prepared.cacheName ? (speechProtocolUrl(prepared.cacheName) || '') : '';
    return {
        localPath: String(prepared.localPath || ''),
        src,
        cacheName: String(prepared.cacheName || ''),
        durationMs: Math.max(0, Number(entry.durationMs) || 0),
        sentences,
    };
}

async function preloadAhead(token) {
    const current = session;
    if (!current || token !== sessionToken || !speech?.active) return;
    const run = async () => {
        const active = session;
        if (!active || token !== sessionToken || !speech?.active) return;
        const base = active.playingIndex >= 0 ? active.playingIndex : active.queuedIndex;
        const target = Math.min(active.total - 1, base + 3);
        try {
            while (active.queuedIndex < target) {
                if (token !== sessionToken || !speech?.active || session !== active) return;
                const nextIndex = active.queuedIndex + 1;
                const info = await active.getChapter(nextIndex);
                if (token !== sessionToken || !speech?.active || session !== active) return;
                if (info?.chunks?.length) {
                    let cloud = null;
                    if (active.cloud) {
                        try {
                            cloud = await prepareCloudChapter(active, info);
                        } catch (err) {
                            if (token === sessionToken && speech?.active) {
                                showNotice(`下载云端朗读音频失败：${errorText(err)}`);
                                speech.fail('云端朗读音频加载失败，请重试', 'cloud-error');
                            }
                            return;
                        }
                        if (!cloud) {
                            if (token === sessionToken && speech?.active) {
                                speech.fail('云端朗读音频与书籍章节不匹配，请重新生成。', 'cloud-error');
                            }
                            return;
                        }
                    }
                    const meta = {index: nextIndex, href: info.href, title: info.title, key: nextIndex};
                    speech.append(info.chunks, info.title, active.book.title, meta, info.paragraphEnds, cloud);
                }
                active.queuedIndex = Math.max(active.queuedIndex, nextIndex);
            }
        } catch {
            /* 预加载失败不影响当前章节播放 */
        }
    };
    const chain = current.preloadChain || Promise.resolve();
    const next = chain.then(run, run);
    current.preloadChain = next.catch(() => {});
    return next;
}

async function continueAfterDrain() {
    const current = session;
    if (!current || !speech?.active) return;
    const token = sessionToken;
    await preloadAhead(token);
    if (!speech?.active || session !== current || token !== sessionToken) return;
    if (speech.drained && current.queuedIndex >= current.total - 1) {
        current.finished = true;
        persistSpeechProgress({force: true, finished: true});
        showNotice('已朗读到最后一章');
        stopSpeech();
    }
}

async function beginBookSpeech(book, options = {}) {
    const player = ensureSpeechPlayer();
    if (!player) {
        showNotice('当前设备不支持听书');
        return false;
    }
    await ensureBookProgressLoaded();
    const token = ++sessionToken;
    disposeSession();
    revokeCover();
    const normalizedBook = {
        id: book.id,
        title: book.title || '未命名书籍',
        version: book.version,
        path: book.path,
        filename: book.filename || bookFilenameFromPath(book.path),
        format: book.format || 'epub',
        r2Key: book.r2Key,
        progress: safeProgress(book.progress),
    };
    setState({
        starting: true,
        status: 'idle',
        busy: '',
        text: '',
        prevText: '',
        nextText: '',
        lines: [],
        paragraphEnds: [],
        book: normalizedBook,
        coverUrl: '',
        chapterTitle: '',
        chapterIndex: -1,
        chunkIndex: -1,
        chunkCount: 0,
        chapterCount: 0,
        overlayOpen: !!options?.openPlayer,
        notice: '',
        reveal: null,
        cloudActive: false,
        cloudVoiceLabel: '',
        cloudModel: '',
    });
    void loadBookCover(book, token);
    let nextSession = null;
    try {
        const format = String(book.format || 'epub').toLowerCase();
        nextSession = format === 'pdf'
            ? await loadPdfSession(book, options, token)
            : await loadEpubSession(book, options, token);
        if (token !== sessionToken || !nextSession) {
            if (nextSession) {
                try { nextSession.ebook?.destroy?.(); } catch { /* ignore */ }
                try { nextSession.loadingTask?.destroy?.(); } catch { /* ignore */ }
                try { nextSession.pdf?.destroy?.(); } catch { /* ignore */ }
                try { nextSession.worker?.terminate?.(); } catch { /* ignore */ }
            }
            return false;
        }
        session = nextSession;
        const startIndex = nextSession.startIndex;
        const info = await nextSession.getChapter(startIndex);
        if (token !== sessionToken) return false;
        if (!info?.chunks?.length) {
            cleanupAfterStop();
            showNotice('当前章节没有可朗读的内容');
            return false;
        }
        let cloudReady = null;
        let cloudSession = null;
        if (!options?.forceLocal) {
            const cloud = await loadCloudManifest(book, nextSession.total);
            if (token !== sessionToken) return false;
            if (cloud) {
                nextSession.cloud = cloud;
                try {
                    cloudReady = await prepareCloudChapter(nextSession, info);
                } catch {
                    cloudReady = null;
                }
                if (token !== sessionToken) return false;
                if (cloudReady) {
                    cloudSession = cloud;
                } else {
                    nextSession.cloud = null;
                }
            }
        }
        if (!cloudReady) {
            const availability = await ensureSpeechVoices();
            if (token !== sessionToken) return false;
            if (!availability.available) {
                cleanupAfterStop();
                showNotice(availability.message || '当前设备不支持听书');
                return false;
            }
        } else {
            // 云端正播放时也异步加载系统语音列表，便于用户切回本地系统语音
            void ensureSpeechVoices();
        }
        stopMusicForSpeech();
        player.setRate(state.rate);
        player.setVolume(state.volume);
        player.setVoice(state.voice);
        nextSession.playingIndex = startIndex;
        nextSession.queuedIndex = startIndex;
        nextSession.currentTitle = info.title;
        nextSession.fraction = 0;
        nextSession.preloadChain = Promise.resolve();
        setState({
            starting: false,
            chapterTitle: info.title,
            chapterIndex: startIndex,
            chapterCount: nextSession.total,
            overlayOpen: !!options?.openPlayer,
            status: 'speaking',
            cloudActive: !!cloudReady,
            cloudVoiceLabel: cloudReady ? String(cloudSession?.manifest?.voice?.label || cloudSession?.manifest?.voice?.id || '') : '',
            cloudModel: cloudReady ? String(cloudSession?.manifest?.model || '') : '',
        });
        const meta = {index: startIndex, href: info.href, title: info.title, key: startIndex};
        if (!player.start(info.chunks, info.title, normalizedBook.title, meta, info.paragraphEnds, cloudReady)) {
            cleanupAfterStop();
            showNotice('无法启动语音朗读');
            return false;
        }
        nextSession.progressReady = true;
        lastProgressPersistAt = 0;
        persistSpeechProgress({force: true});
        void preloadAhead(token);
        return true;
    } catch (err) {
        if (token !== sessionToken) return false;
        cleanupAfterStop();
        showNotice(`打开书籍失败：${errorText(err)}`);
        return false;
    }
}

/** 从指定书籍的阅读进度开始听书；同时支持传 startIndex 从阅读器当前章节开始 */
export async function startBookSpeech(book, options = {}) {
    if (!book) {
        showNotice('没有可朗读的书籍');
        return false;
    }
    if (!speechSupported()) {
        showNotice('当前设备不支持听书');
        return false;
    }
    if (speech?.active || state.status !== 'idle' || state.starting) {
        stopSpeech();
    }
    setState({starting: true, notice: ''});
    return beginBookSpeech(book, options);
}

export function stopSpeech() {
    if (speech?.active) {
        try {
            speech.stop();
        } catch {
            /* ignore */
        }
    }
    cleanupAfterStop();
}

export function toggleSpeechPlayback() {
    if (!speech?.active) return false;
    speech.toggle();
    return true;
}

export function prevSpeechSentence() {
    try {
        speech?.prev();
    } catch {
        /* ignore */
    }
}

export function nextSpeechSentence() {
    try {
        speech?.next();
    } catch {
        /* ignore */
    }
}

export function openSpeechOverlay() {
    if (state.status === 'idle' && !state.starting) return;
    setState({overlayOpen: true});
}

export function closeSpeechOverlay() {
    setState({overlayOpen: false});
}

/** 查看原文：关闭播放器并通知阅读器打开正在朗读的书并跳到当前章节 */
export function revealSpeechText() {
    const book = state.book;
    const chapterIndex = state.chapterIndex;
    setState({
        overlayOpen: false,
        reveal: book
            ? {bookId: book.id, book: {...book}, chapterIndex, token: ++revealSeq}
            : null,
    });
}

export function setSpeechRate(rate) {
    const value = Number(rate);
    if (!Number.isFinite(value)) return;
    const next = Math.max(0.5, Math.min(2, value));
    setState({rate: next});
    saveSpeechRate(next);
    speech?.setRate(next);
}

export function setSpeechVolume(volume) {
    const value = Number(volume);
    if (!Number.isFinite(value)) return;
    setState({volume: value});
    saveSpeechVolume(value);
    speech?.setVolume(value);
}

export async function changeSpeechVoice(voice) {
    const value = String(voice ?? '');
    if (!value) return;
    const found = state.voices.find((item) => item.value === value);
    if (!found) return;
    if (value === state.voice && !state.cloudActive) return;
    if (state.cloudActive && state.book) {
        applySpeechVoice(value);
        showNotice(`已切换为系统语音：${found.label}`);
        const currentBook = {...state.book};
        await startBookSpeech(currentBook, {
            startIndex: state.chapterIndex,
            openPlayer: !!state.overlayOpen,
            forceLocal: true,
        });
        return;
    }
    applySpeechVoice(value);
}

export function setSpeechSleepTimer(minutes) {
    speech?.setSleepTimer(minutes);
}

export function clearSpeechNotice() {
    if (noticeTimer) {
        window.clearTimeout(noticeTimer);
        noticeTimer = 0;
    }
    if (state.notice) setState({notice: ''});
}

registerSpeechStopper(() => stopSpeech());
