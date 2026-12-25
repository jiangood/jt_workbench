/**
 * 听书（语音朗读）。
 *
 * <p>Android 客户端使用原生前台服务播放系统 TTS（同步到文件后走 MediaPlayer 队列）
 * 或云端已生成的章节音频；Windows 客户端使用 WebView2 的系统语音 speechSynthesis，
 * 有云端预生成音频时优先播放云端音频。长文本按句子切块，保证高亮与进度稳定。</p>
 */

import {api} from './api.js';

const MAX_CHUNK = 80
const RATE_KEY = 'reader:speech:rate'
const VOLUME_KEY = 'reader:speech:volume'
const VOICE_KEY = 'reader:speech:voice'
const WATCHDOG_MS = 5000
/** 原生引擎/网页语音正常会持续回调 progress；长时间没有任何进度视为卡死 */
const STALL_MS = 120000

/** 可选语速，和阅读设置抽屉保持一致 */
export const SPEECH_RATES = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0]

/** 可选音量档位：Android 原生用 LoudnessEnhancer 做软增益 */
export const SPEECH_VOLUMES = [
    {value: 1, label: '标准', hint: '1.0x'},
    {value: 1.5, label: '增强', hint: '1.5x'},
    {value: 2, label: '强力', hint: '2.0x'},
]

/** 定时关闭可选时长（分钟） */
export const SPEECH_SLEEP_OPTIONS = [
    {value: 0, label: '关闭'},
    {value: 5, label: '5分'},
    {value: 15, label: '15分'},
    {value: 30, label: '30分'},
    {value: 60, label: '60分'},
]

export function formatSleepRemaining(ms) {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000))
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

const BLOCK_TAGS = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/
const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

function isTauriClient() {
    return typeof window !== 'undefined' && !!(window.__TAURI_INTERNALS__ || window.__TAURI__)
}

export function isAndroidClient() {
    if (typeof navigator === 'undefined') return false
    return /Android/i.test(String(navigator.userAgent || '')) && isTauriClient()
}

/** 只有 Android 客户端（原生系统 TTS）和桌面客户端（WebView2 系统语音）支持听书 */
export function speechSupported() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
    if (!isTauriClient()) return false
    if (isAndroidClient()) return true
    return typeof window.speechSynthesis !== 'undefined'
        && typeof window.SpeechSynthesisUtterance === 'function'
}

export function formatSpeechVoice(voice, voices = []) {
    const value = String(voice ?? '')
    const found = (Array.isArray(voices) ? voices : []).find((item) => String(item.value) === value)
    return found?.label || value || '系统语音'
}

/** 查询可用系统语音（Android 原生系统 TTS / 桌面 WebView2 speechSynthesis） */
export async function listSpeechVoices() {
    if (!speechSupported()) {
        return {available: false, voices: [], message: '当前设备不支持听书朗读'}
    }
    if (isAndroidClient()) {
        let raw = null
        try {
            raw = await api.ttsListVoices()
        } catch (err) {
            const message = typeof err === 'string' ? err : (err?.message || String(err || ''))
            return {available: false, voices: [], message: `读取系统语音失败：${message || '未知错误'}`}
        }
        const engineAvailable = raw?.engineAvailable !== false
        const voices = (Array.isArray(raw?.voices) ? raw.voices : [])
            .map((item) => ({
                value: String(item?.id || item?.value || ''),
                label: String(item?.label || item?.name || item?.id || '系统语音'),
                hint: String(item?.hint || ''),
                lang: String(item?.lang || ''),
                local: item?.local !== false,
            }))
            .filter((item) => item.value)
        if (!engineAvailable) {
            return {
                available: false,
                voices: [],
                message: raw?.message || '当前设备系统语音引擎不可用，请在系统设置中开启文字转语音服务。',
            }
        }
        if (!voices.length) {
            return {
                available: false,
                voices: [],
                message: raw?.message || '未检测到中文系统语音，请在系统设置中安装中文语音包。',
            }
        }
        const hasOffline = raw?.hasOfflineChinese === true || voices.some((item) => item.local)
        return {
            available: true,
            voices,
            message: hasOffline ? '' : '未检测到中文离线语音，当前将使用系统在线语音，离线时可能无法朗读。',
        }
    }
    return listWebSpeechVoices()
}

let webVoicesCache = []

function listWebSpeechVoices() {
    const synth = window.speechSynthesis
    return new Promise((resolve) => {
        const finish = () => {
            let raw = []
            try {
                raw = synth.getVoices() || []
            } catch {
                raw = []
            }
            const mapped = raw.map((voice) => ({
                value: String(voice.voiceURI || voice.name || ''),
                label: String(voice.name || voice.voiceURI || '系统语音'),
                hint: `${voice.lang || ''}${voice.localService ? ' · 离线' : ''}`.replace(/^ · /, ''),
                lang: String(voice.lang || ''),
                local: !!voice.localService,
                raw: voice,
            })).filter((item) => item.value)
            const isZh = (item) => /^zh/i.test(item.lang) || /chinese|中文|普通话|xiaoxiao|huihui|kangkang|yaoyao/i.test(item.label)
            mapped.sort((a, b) => {
                const az = isZh(a) ? 0 : 1
                const bz = isZh(b) ? 0 : 1
                if (az !== bz) return az - bz
                if (a.local !== b.local) return a.local ? -1 : 1
                return a.label.localeCompare(b.label)
            })
            webVoicesCache = mapped
            if (!mapped.length) {
                resolve({available: false, voices: [], message: '未检测到系统语音，请检查系统语音设置。'})
                return
            }
            const hasZh = mapped.some(isZh)
            resolve({
                available: true,
                voices: mapped,
                message: hasZh ? '' : '未检测到中文系统语音，朗读效果可能不理想；请在系统设置中添加中文语音。',
            })
        }
        let done = false
        const settle = () => {
            if (done) return
            done = true
            finish()
        }
        try {
            if ((synth.getVoices() || []).length) {
                settle()
                return
            }
        } catch {
            /* ignore */
        }
        const timer = window.setTimeout(settle, 1500)
        try {
            synth.addEventListener?.('voiceschanged', () => {
                window.clearTimeout(timer)
                settle()
            }, {once: true})
        } catch {
            /* ignore */
        }
    })
}

export function formatSpeechRate(rate) {
    const value = Number(rate)
    if (!Number.isFinite(value)) return '1x'
    return `${String(value).replace(/\.0$/, '')}x`
}

export function loadSpeechRate() {
    try {
        const value = Number(localStorage.getItem(RATE_KEY))
        return SPEECH_RATES.includes(value) ? value : 1
    } catch {
        return 1
    }
}

export function saveSpeechRate(rate) {
    try {
        localStorage.setItem(RATE_KEY, String(rate))
    } catch {
        /* 隐私模式：只影响记忆 */
    }
}

function volumeOption(value) {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return SPEECH_VOLUMES[0]
    return SPEECH_VOLUMES.find(item => Math.abs(item.value - numeric) < 0.001) || SPEECH_VOLUMES[0]
}

export function formatSpeechVolume(value) {
    const item = volumeOption(value)
    return `${item.label} ${item.hint}`
}

export function loadSpeechVolume() {
    try {
        return volumeOption(localStorage.getItem(VOLUME_KEY)).value
    } catch {
        return SPEECH_VOLUMES[0].value
    }
}

export function saveSpeechVolume(volume) {
    try {
        localStorage.setItem(VOLUME_KEY, String(volumeOption(volume).value))
    } catch {
        /* 隐私模式：只影响记忆 */
    }
}

export function loadSpeechVoice() {
    try {
        return String(localStorage.getItem(VOICE_KEY) || '')
    } catch {
        return ''
    }
}

export function saveSpeechVoice(voice) {
    try {
        localStorage.setItem(VOICE_KEY, String(voice ?? ''))
    } catch {
        /* 隐私模式：只影响记忆 */
    }
}

/** 把元素 / 文档片段转成带段落分隔的纯文本（兼容脱离文档的克隆节点与 XHTML 文档） */
export function domToText(node) {
    if (!node) return ''
    let out = ''
    for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 3) {
            out += child.nodeValue
            continue
        }
        if (child.nodeType !== 1) continue
        const tag = String(child.tagName || child.nodeName || '').toUpperCase()
        if (SKIP_TAGS.test(tag)) continue
        if (tag === 'BR') {
            out += '\n'
            continue
        }
        const inner = domToText(child)
        out += BLOCK_TAGS.test(tag) ? `\n${inner}\n` : inner
    }
    return out
}

export function compactSpeechText(text) {
    return String(text || '')
        .replace(/[\s\u00a0]+/g, '')
        .replace(/[“”"'‘’《》〈〉【】\[\]（）()·•\-—–_:：,，.。!！?？;；、]/g, '')
}

/** 正文里已经出现章节标题（忽略空白、标点及「第X章」序号差异）时不再额外播报标题 */
export function speechTitleInBody(title, bodyText) {
    const key = compactSpeechText(title)
    if (!key) return true
    const bodyKey = compactSpeechText(bodyText)
    if (bodyKey.includes(key)) return true
    const tail = key.replace(/^第[0-9一二三四五六七八九十百千零〇两]+[章节回卷部篇集]/, '')
    return tail.length >= 2 && bodyKey.includes(tail)
}

function normalizeSpeechSource(text) {
    const raw = String(text || '')
    let out = ''
    const starts = []
    const ends = []
    for (let i = 0; i < raw.length;) {
        const code = raw.charCodeAt(i)
        if (code === 13) { // \r / \r\n -> \n
            let next = i + 1
            if (raw.charCodeAt(next) === 10) next += 1
            out += '\n'
            starts.push(i)
            ends.push(next)
            i = next
        } else if (code === 32 || code === 9 || code === 160) { // 空格 / tab / nbsp 连续折叠
            let next = i + 1
            while (next < raw.length) {
                const c = raw.charCodeAt(next)
                if (c === 32 || c === 9 || c === 160) next += 1
                else break
            }
            out += ' '
            starts.push(i)
            ends.push(next)
            i = next
        } else {
            out += raw[i]
            starts.push(i)
            ends.push(i + 1)
            i += 1
        }
    }
    return {text: out, starts, ends}
}

function trimSegment(text) {
    const value = String(text || '')
    const trimmed = value.trim()
    if (!trimmed) return {text: '', lead: 0, trail: 0}
    return {
        text: trimmed,
        lead: value.length - value.trimStart().length,
        trail: value.length - value.trimEnd().length,
    }
}

/**
 * 与 splitSpeechText 完全相同的切块结果，并附带每块在原始文本中的字符范围 [start, end)。
 * start/end 指向原始输入文本（domToText 输出或 PDF 文本拼接结果），用于阅读页高亮定位。
 */
export function splitSpeechTextDetailed(text, max = MAX_CHUNK) {
    const {text: clean, starts, ends} = normalizeSpeechSource(text)
    const chunks = []
    const pushChunk = (part, absStart) => {
        let rest = part
        let offset = absStart
        const pushPiece = (pieceText, pieceStart) => {
            const info = trimSegment(pieceText)
            if (!info.text) return
            const start = pieceStart + info.lead
            const end = pieceStart + pieceText.length - info.trail
            chunks.push({
                text: info.text,
                start: starts[start],
                end: ends[end - 1],
                paragraphEnd: false,
            })
        }
        while (rest.length > max) {
            let cut = max
            // 尽量在标点 / 空白处断开，避免把词语切成两半
            for (let i = max; i > max * 0.6; i--) {
                if (/[。！？!?；;，,、：:\s]/.test(rest[i - 1])) {
                    cut = i
                    break
                }
            }
            pushPiece(rest.slice(0, cut), offset)
            rest = rest.slice(cut)
            offset += cut
        }
        pushPiece(rest, offset)
    }
    const lineRegex = /[^\n]+/g
    let lineMatch
    while ((lineMatch = lineRegex.exec(clean))) {
        const rawLine = lineMatch[0]
        const lineInfo = trimSegment(rawLine)
        const line = lineInfo.text
        if (!line) continue
        const lineStart = lineMatch.index + lineInfo.lead
        const before = chunks.length
        const sentenceMatches = Array.from(line.matchAll(/[^。！？!?；;…]+[。！？!?；;…]*/g))
        if (!sentenceMatches.length) {
            pushChunk(line, lineStart)
        } else {
            for (const match of sentenceMatches) {
                const sentence = match[0]
                const info = trimSegment(sentence)
                if (!info.text) continue
                pushChunk(info.text, lineStart + match.index + info.lead)
            }
        }
        if (chunks.length > before && endsWithSentencePunctuation(line)) {
            chunks[chunks.length - 1].paragraphEnd = true
        }
    }
    if (chunks.length) chunks[chunks.length - 1].paragraphEnd = true
    return chunks
}

function endsWithSentencePunctuation(text) {
    return /[。.!！?？;；…][”’"'）)】》」』]*$/.test(String(text || '').trim())
}

/** 长文本切块：先按段落、再按句末标点，超长句继续按标点切 */
export function splitSpeechText(text, max = MAX_CHUNK) {
    return splitSpeechTextDetailed(text, max).map((item) => item.text)
}

/** 阅读页按章节构建与听书一致的切块；标题块没有正文范围（start/end 为 null） */
export function speechChunksForDom(root, title) {
    const bodyText = domToText(root)
    const chunks = []
    if (title && !speechTitleInBody(title, bodyText)) {
        const parts = splitSpeechText(title)
        parts.forEach((part, index) => {
            if (part) chunks.push({
                text: part,
                start: null,
                end: null,
                paragraphEnd: index === parts.length - 1,
            })
        })
    }
    for (const item of splitSpeechTextDetailed(bodyText)) {
        chunks.push(item)
    }
    return chunks
}

function collectDomTextSegments(root) {
    const segments = []
    let offset = 0
    const walk = (node) => {
        for (const child of Array.from(node?.childNodes || [])) {
            if (child.nodeType === 3) {
                const value = String(child.nodeValue || '')
                const len = value.length
                if (len > 0) segments.push({start: offset, end: offset + len, node: child})
                offset += len
                continue
            }
            if (child.nodeType !== 1) continue
            const tag = String(child.tagName || child.nodeName || '').toUpperCase()
            if (SKIP_TAGS.test(tag)) continue
            if (tag === 'BR') {
                offset += 1
                continue
            }
            const block = BLOCK_TAGS.test(tag)
            if (block) offset += 1
            walk(child)
            if (block) offset += 1
        }
    }
    walk(root)
    return {segments, total: offset}
}

function domTextPoint(segments, offset, isEnd) {
    if (!segments.length) return null
    if (!isEnd) {
        for (const seg of segments) {
            if (offset >= seg.start && offset < seg.end) {
                return {node: seg.node, offset: offset - seg.start}
            }
        }
        const next = segments.find((seg) => seg.start >= offset)
        if (next) return {node: next.node, offset: 0}
        return null
    }
    for (const seg of segments) {
        if (offset > seg.start && offset <= seg.end) {
            return {node: seg.node, offset: offset - seg.start}
        }
    }
    let prev = null
    for (const seg of segments) {
        if (seg.end <= offset) prev = seg
        else break
    }
    if (prev) return {node: prev.node, offset: String(prev.node.nodeValue || '').length}
    const next = segments.find((seg) => seg.start >= offset)
    if (next) return {node: next.node, offset: 0}
    return null
}

/** 用与 domToText 相同的遍历方式，把原始文本范围映射成 DOM Range */
export function domRangeForTextOffsets(root, start, end) {
    if (!root) return null
    const doc = root.ownerDocument || document
    const {segments} = collectDomTextSegments(root)
    const from = domTextPoint(segments, Number(start), false)
    const to = domTextPoint(segments, Number(end), true)
    if (!from || !to) return null
    try {
        const range = doc.createRange()
        range.setStart(from.node, from.offset)
        range.setEnd(to.node, to.offset)
        return range.collapsed ? null : range
    } catch {
        return null
    }
}

/** 本机缓存音频走 jtspeech 自定义协议供 WebView Audio 播放 */
export function speechProtocolUrl(cacheName) {
    const clean = String(cacheName || '').trim().replace(/^\/+/, '')
    if (!clean) return null
    try {
        const internals = window.__TAURI_INTERNALS__
        if (internals && typeof internals.convertFileSrc === 'function') {
            return internals.convertFileSrc(clean, 'jtspeech')
        }
    } catch {
        /* ignore */
    }
    return null
}

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n))
}

function normalizedCloudSentences(cloud, texts, base) {
    const list = Array.isArray(cloud?.sentences) ? cloud.sentences : []
    const durationMs = Math.max(0, Number(cloud?.durationMs) || 0)
    const result = []
    const count = texts.length
    if (!count) return result
    if (list.length === count) {
        for (let i = 0; i < count; i++) {
            const item = list[i] || {}
            result.push({
                text: texts[i] || String(item.text || ''),
                startMs: Math.max(0, Number(item.startMs) || 0),
                endMs: Math.max(0, Number(item.endMs) || 0),
                index: base + i,
            })
        }
        return result
    }
    const weights = texts.map((text) => Math.max(1, String(text || '').length))
    const totalWeight = weights.reduce((sum, value) => sum + value, 0) || count
    const totalDuration = durationMs > 0
        ? durationMs
        : (list.reduce((max, item) => Math.max(max, Number(item?.endMs) || 0), 0) || totalWeight * 220)
    let cursor = 0
    for (let i = 0; i < count; i++) {
        const span = (weights[i] / totalWeight) * totalDuration
        result.push({
            text: texts[i],
            startMs: Math.round(cursor),
            endMs: Math.round(cursor + span),
            index: base + i,
        })
        cursor += span
    }
    return result
}

/**
 * 网页/Windows 端播放引擎：
 * - 云端音频：Audio 元素播放章节文件，按句子时间轴回传当前句；
 * - 本地系统语音：speechSynthesis 逐句朗读。
 */
class WebSpeechEngine {
    constructor({emit, getRate, getVolume, getVoice}) {
        this.emit = emit
        this.getRate = getRate
        this.getVolume = getVolume
        this.getVoice = getVoice
        this.gen = 0
        this.queue = []
        this.current = null
        this.currentTextIndex = 0
        this.currentSentenceIndex = -1
        this.playing = false
        this.drained = false
        this.paused = false
        this.audio = null
        this.utterance = null
        this.cloudTimer = 0
        this.progressTimer = 0
    }

    start(chapter) {
        this.stop()
        this.drained = false
        this.paused = false
        this.queue = [chapter]
        this._playNext()
    }

    append(chapter, reset) {
        if (this.drained && reset) {
            this.stop()
            this.drained = false
            this.paused = false
            this.queue = [chapter]
            this._playNext()
            return
        }
        this.queue.push(chapter)
        if (!this.current && !this.playing && !this.paused) {
            this._playNext()
        }
    }

    stop() {
        this.gen += 1
        this._clearTimers()
        this._destroyAudio()
        try {
            window.speechSynthesis?.cancel?.()
        } catch {
            /* ignore */
        }
        this.utterance = null
        this.current = null
        this.queue = []
        this.playing = false
        this.paused = false
        this.drained = false
        this.currentTextIndex = 0
        this.currentSentenceIndex = -1
    }

    pause() {
        if (!this.current || this.paused) return
        this.paused = true
        if (this.audio) {
            try { this.audio.pause() } catch { /* ignore */ }
        } else {
            try { window.speechSynthesis?.pause?.() } catch { /* ignore */ }
        }
        this.emit('paused', -1, '')
    }

    resume() {
        if (!this.paused) return
        this.paused = false
        if (this.audio) {
            try {
                const promise = this.audio.play()
                if (promise?.catch) promise.catch(() => {})
            } catch {
                this.emit('error', -1, '')
            }
        } else {
            try { window.speechSynthesis?.resume?.() } catch { /* ignore */ }
        }
        this.emit('resumed', -1, '')
    }

    setRate() {
        const rate = clamp(Number(this.getRate()) || 1, 0.5, 2)
        if (this.audio) {
            try { this.audio.playbackRate = rate } catch { /* ignore */ }
        } else if (this.current && this.playing && !this.paused) {
            this._restartLocal()
        }
    }

    setVolume() {
        if (this.audio) {
            try { this.audio.volume = clamp(Number(this.getVolume()) || 1, 0, 1) } catch { /* ignore */ }
        } else if (this.current && this.playing && !this.paused) {
            this._restartLocal()
        }
    }

    setVoice() {
        if (!this.audio && this.current && this.playing && !this.paused) {
            this._restartLocal()
        }
    }

    prev() {
        if (!this.current) return
        if (this.audio) {
            const idx = Math.max(0, this.currentSentenceIndex - 1)
            this._seekCloud(idx)
            return
        }
        if (this.currentTextIndex > 0) {
            this.currentTextIndex -= 1
            this._restartLocal()
        }
    }

    next() {
        if (!this.current) return
        if (this.audio) {
            const sentences = this.current.sentences || []
            const idx = Math.min(sentences.length - 1, this.currentSentenceIndex + 1)
            this._seekCloud(idx)
            return
        }
        this.currentTextIndex += 1
        if (this.currentTextIndex >= (this.current.texts?.length || 0)) {
            this._finishChapter()
            return
        }
        this._restartLocal()
    }

    _clearTimers() {
        if (this.cloudTimer) {
            window.clearInterval(this.cloudTimer)
            this.cloudTimer = 0
        }
        if (this.progressTimer) {
            window.clearInterval(this.progressTimer)
            this.progressTimer = 0
        }
    }

    _destroyAudio() {
        const audio = this.audio
        this.audio = null
        if (!audio) return
        try {
            audio.onended = null
            audio.onerror = null
            audio.onplaying = null
            audio.pause()
            audio.removeAttribute('src')
            audio.load()
        } catch {
            /* ignore */
        }
    }

    _playNext() {
        if (this.paused) return
        const chapter = this.queue.shift()
        if (!chapter) {
            this.current = null
            this.playing = false
            this.drained = true
            this._clearTimers()
            this.emit('done', -1, '')
            return
        }
        this.current = chapter
        this.currentTextIndex = 0
        this.currentSentenceIndex = -1
        this.gen += 1
        const gen = this.gen
        if (chapter.cloud?.src) {
            this._playCloudChapter(chapter, gen)
        } else {
            this._speakLocalSentence(chapter, 0, gen)
        }
    }

    _playCloudChapter(chapter, gen) {
        this._clearTimers()
        this._destroyAudio()
        const texts = chapter.texts || []
        const sentences = normalizedCloudSentences(chapter.cloud, texts, chapter.base || 0)
        chapter.sentences = sentences
        const audio = new Audio(chapter.cloud.src)
        this.audio = audio
        try {
            audio.preload = 'auto'
            audio.playbackRate = clamp(Number(this.getRate()) || 1, 0.5, 2)
            audio.volume = clamp(Number(this.getVolume()) || 1, 0, 1)
        } catch {
            /* ignore */
        }
        let started = false
        const emitSentence = (force = false) => {
            if (this.gen !== gen || this.audio !== audio) return
            const ms = (Number(audio.currentTime) || 0) * 1000
            let idx = 0
            for (let i = 0; i < sentences.length; i++) {
                if (sentences[i].startMs <= ms) idx = i
                else break
            }
            idx = clamp(idx, 0, Math.max(0, sentences.length - 1))
            if (force || idx !== this.currentSentenceIndex) {
                this.currentSentenceIndex = idx
                this.currentTextIndex = idx
                const item = sentences[idx]
                if (item) this.emit('chunk', item.index, item.text)
            }
        }
        audio.onplaying = () => {
            if (this.gen !== gen || this.audio !== audio) return
            this.playing = true
            this.drained = false
            if (!started) {
                started = true
                emitSentence(true)
            }
        }
        audio.onended = () => {
            if (this.gen !== gen || this.audio !== audio) return
            this._finishChapter()
        }
        audio.onerror = () => {
            if (this.gen !== gen || this.audio !== audio) return
            this.emit('error', -1, '')
        }
        this.cloudTimer = window.setInterval(() => {
            if (this.gen !== gen || this.audio !== audio || this.paused) return
            emitSentence(false)
            this.emit('progress', -1, '')
        }, 120)
        try {
            const promise = audio.play()
            if (promise?.catch) {
                promise.catch(() => {
                    if (this.gen === gen && !this.paused) this.emit('error', -1, '')
                })
            }
        } catch {
            this.emit('error', -1, '')
        }
    }

    _seekCloud(idx) {
        const audio = this.audio
        const sentences = this.current?.sentences || []
        const item = sentences[clamp(idx, 0, Math.max(0, sentences.length - 1))]
        if (!audio || !item) return
        try {
            audio.currentTime = Math.max(0, item.startMs / 1000)
        } catch {
            /* ignore */
        }
        this.currentSentenceIndex = idx
        this.currentTextIndex = idx
        this.emit('chunk', item.index, item.text)
    }

    _findWebVoice(voiceId) {
        const id = String(voiceId || '')
        if (!id) return null
        const list = webVoicesCache.length ? webVoicesCache : []
        const found = list.find((item) => item.value === id)
        return found?.raw || null
    }

    _speakLocalSentence(chapter, index, gen) {
        this._clearTimers()
        if (this.gen !== gen) return
        const texts = chapter.texts || []
        if (index >= texts.length) {
            this._finishChapter()
            return
        }
        const text = String(texts[index] || '').trim()
        if (!text) {
            this._speakLocalSentence(chapter, index + 1, gen)
            return
        }
        this.currentTextIndex = index
        const voice = this._findWebVoice(this.getVoice())
        const utterance = new SpeechSynthesisUtterance(text)
        this.utterance = utterance
        try {
            utterance.lang = voice?.lang || 'zh-CN'
            utterance.rate = clamp(Number(this.getRate()) || 1, 0.5, 2)
            utterance.volume = clamp(Number(this.getVolume()) || 1, 0, 1)
            if (voice) utterance.voice = voice
        } catch {
            /* ignore */
        }
        utterance.onstart = () => {
            if (this.gen !== gen || this.utterance !== utterance) return
            this.playing = true
            this.drained = false
            this.currentSentenceIndex = index
            this.emit('chunk', (chapter.base || 0) + index, text)
            this._startProgressTicker(gen)
        }
        utterance.onboundary = () => {
            if (this.gen === gen && this.utterance === utterance) this.emit('progress', -1, '')
        }
        utterance.onend = () => {
            if (this.gen !== gen || this.utterance !== utterance) return
            this._clearTimers()
            this.utterance = null
            this._speakLocalSentence(chapter, index + 1, gen)
        }
        utterance.onerror = (event) => {
            if (this.gen !== gen || this.utterance !== utterance) return
            const code = String(event?.error || '')
            if (code === 'interrupted' || code === 'canceled') return
            this.emit('error', -1, '')
        }
        try {
            window.speechSynthesis.speak(utterance)
        } catch {
            this.emit('error', -1, '')
        }
    }

    _startProgressTicker(gen) {
        if (this.progressTimer) window.clearInterval(this.progressTimer)
        this.progressTimer = window.setInterval(() => {
            if (this.gen === gen && this.utterance && !this.paused) {
                if (window.speechSynthesis?.paused) return
                this.emit('progress', -1, '')
            }
        }, 1500)
    }

    _restartLocal() {
        const chapter = this.current
        const index = this.currentTextIndex
        if (!chapter) return
        this.gen += 1
        const gen = this.gen
        this.utterance = null
        this._clearTimers()
        try {
            window.speechSynthesis?.cancel?.()
        } catch {
            /* ignore */
        }
        if (this.paused) return
        window.setTimeout(() => {
            if (this.gen === gen && this.current === chapter && !this.paused) {
                this._speakLocalSentence(chapter, index, gen)
            }
        }, 40)
    }

    _finishChapter() {
        this._clearTimers()
        this._destroyAudio()
        this.utterance = null
        this.current = null
        this.playing = false
        this._playNext()
    }
}

export function cloudUnitPayload(cloud) {
    return {
        file: String(cloud?.localPath || ''),
        sentences: (Array.isArray(cloud?.sentences) ? cloud.sentences : []).map((item) => ({
            text: String(item?.text || ''),
            startMs: Math.max(0, Math.round(Number(item?.startMs) || 0)),
            endMs: Math.max(0, Math.round(Number(item?.endMs) || 0)),
        })),
    }
}

/**
 * 朗读队列：页面把正文切块后交给 start()/append()，整段播完调用 onDrained 让页面续读下一章。
 * 状态：idle / speaking / paused，通过 onState 回传。
 */
export class SpeechPlayer {
    constructor({onState, onDrained, onNotice, onError, onChapter, onChunk, onBusy, onText, onSleepTimer} = {}) {
        this.onState = onState
        this.onDrained = onDrained
        this.onNotice = onNotice
        this.onError = onError
        this.onChapter = onChapter
        this.onChunk = onChunk
        this.onBusy = onBusy
        this.onText = onText
        this.onSleepTimer = onSleepTimer
        this.rate = loadSpeechRate()
        this.volume = loadSpeechVolume()
        this.voice = loadSpeechVoice()
        this.active = false
        this.paused = false
        this.drained = false
        this.disposed = false
        this.busy = ''
        this.sleepMinutes = 0
        this.sleepDeadline = 0
        this.sleepTicker = 0
        this.segmentMeta = []
        this.totalChunks = 0
        this.currentChapterKey = null
        this.lastProgressAt = 0
        this.watchdog = 0
        this.listener = null
        this.listenerPromise = null
        this.cloudMode = false
        this.web = null
        this.android = isAndroidClient()
        this.setupListener()
    }

    get supported() {
        return speechSupported()
    }

    get status() {
        if (!this.active) return 'idle'
        return this.paused ? 'paused' : 'speaking'
    }

    setupListener() {
        if (!this.android || this.listenerPromise) return
        this.listenerPromise = import('@tauri-apps/api/core')
            .then(({addPluginListener}) => addPluginListener('tts-service', 'tts-event', (payload) => {
                if (this.disposed) return
                this.handleEvent(
                    String(payload?.event || ''),
                    Number(payload?.index ?? -1),
                    String(payload?.text || ''),
                )
            }))
            .then((handle) => {
                if (this.disposed) {
                    try {
                        const result = handle?.unregister?.()
                        if (result && typeof result.catch === 'function') result.catch(() => {})
                    } catch {
                        /* ignore */
                    }
                } else {
                    this.listener = handle
                }
                return handle
            })
            .catch(() => null)
    }

    dispose() {
        if (this.disposed) return
        this.disposed = true
        this.stop()
        this.stopWatchdog()
        this.resetSleepTimer()
        const handle = this.listener
        this.listener = null
        try {
            const result = handle?.unregister?.()
            if (result && typeof result.catch === 'function') result.catch(() => {})
        } catch {
            /* ignore */
        }
    }

    emit() {
        try {
            this.onState?.(this.status)
        } catch {
            /* 调用方已卸载 */
        }
    }

    notifyChapter(meta) {
        try {
            this.onChapter?.(meta)
        } catch {
            /* 调用方已卸载 */
        }
    }

    notifyChunk(meta) {
        try {
            this.onChunk?.(meta)
        } catch {
            /* 调用方已卸载 */
        }
    }

    setBusy(value) {
        const next = String(value || '')
        if (this.busy === next) return
        this.busy = next
        try {
            this.onBusy?.(next)
        } catch {
            /* 调用方已卸载 */
        }
    }

    notifyText(text) {
        try {
            this.onText?.(String(text || ''))
        } catch {
            /* 调用方已卸载 */
        }
    }

    ensureWebEngine() {
        if (!this.web) {
            this.web = new WebSpeechEngine({
                emit: (event, index, text) => this.handleEvent(event, index, text),
                getRate: () => this.rate,
                getVolume: () => this.volume,
                getVoice: () => this.voice,
            })
        }
        return this.web
    }

    start(chunks = [], label = '', bookTitle = '', meta = null, paragraphEnds = [], cloud = null) {
        if (!speechSupported()) return false
        const {list, ends} = this.toChunkEntries(chunks, paragraphEnds)
        if (!list.length) return false
        this.active = true
        this.paused = false
        this.drained = false
        this.cloudMode = !!cloud
        this.segmentMeta = list.map((_, index) => (
            meta ? {...meta, chunkIndex: index, chunkCount: list.length} : null
        ))
        this.totalChunks = list.length
        this.currentChapterKey = meta?.key ?? null
        this.lastProgressAt = Date.now()
        this.setBusy('')
        this.notifyText('')
        this.startWatchdog()
        this.setupListener()
        this.emit()
        if (this.android) {
            const request = this.cloudMode
                ? api.ttsCloudStart({
                    title: label || '',
                    bookTitle: bookTitle || '',
                    rate: this.rate,
                    volume: this.volume,
                    units: [cloudUnitPayload(cloud)],
                })
                : api.ttsStart(list, label || '', this.rate, this.volume, bookTitle || '', this.voice || '', ends)
            Promise.resolve(request).catch(() => {
                this.fail('无法启动语音朗读', 'error')
            })
        } else {
            this.ensureWebEngine().start({
                texts: list,
                ends,
                cloud: cloud || null,
                base: 0,
            })
        }
        return true
    }

    /** 追加后续章节；提前追加时与原队列连续播放，当前章节播完后自动续读 */
    append(chunks = [], label = '', bookTitle = '', meta = null, paragraphEnds = [], cloud = null) {
        if (!this.active) return false
        const {list, ends} = this.toChunkEntries(chunks, paragraphEnds)
        if (!list.length) return false
        // 与原生保持一致：只有“队列已播完且未暂停”时才会清空旧队列并从 0 开始
        const reset = this.drained && !this.paused
        const base = reset ? 0 : this.totalChunks
        const metas = list.map((_, index) => (
            meta ? {...meta, chunkIndex: index, chunkCount: list.length} : null
        ))
        if (reset) {
            this.segmentMeta = metas
            this.totalChunks = list.length
        } else {
            this.segmentMeta.push(...metas)
            this.totalChunks += list.length
        }
        this.drained = false
        this.lastProgressAt = Date.now()
        if (this.android) {
            const request = this.cloudMode
                ? api.ttsCloudAppend({
                    title: label || '',
                    bookTitle: bookTitle || '',
                    units: [cloudUnitPayload(cloud)],
                })
                : api.ttsAppend(list, label || '', bookTitle || '', ends)
            Promise.resolve(request).catch(() => {
                this.fail('语音朗读中断', 'error')
            })
        } else {
            this.ensureWebEngine().append({
                texts: list,
                ends,
                cloud: cloud || null,
                base,
            }, reset)
        }
        return true
    }

    pause() {
        if (!this.active || this.paused) return
        this.paused = true
        this.emit()
        if (this.android) Promise.resolve(api.ttsPause()).catch(() => {})
        else this.web?.pause()
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        this.lastProgressAt = Date.now()
        this.emit()
        if (this.android) Promise.resolve(api.ttsResume()).catch(() => {})
        else this.web?.resume()
    }

    toggle() {
        if (!this.active) return false
        if (this.paused) this.resume()
        else this.pause()
        return true
    }

    prev() {
        if (!this.active) return false
        if (this.android) Promise.resolve(api.ttsPrev()).catch(() => {})
        else this.web?.prev()
        return true
    }

    next() {
        if (!this.active) return false
        if (this.android) Promise.resolve(api.ttsNext()).catch(() => {})
        else this.web?.next()
        return true
    }

    stop() {
        const wasActive = this.active
        this.active = false
        this.paused = false
        this.drained = false
        this.cloudMode = false
        this.segmentMeta = []
        this.totalChunks = 0
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        if (wasActive) this.emit()
        if (this.android) Promise.resolve(api.ttsStop()).catch(() => {})
        else this.web?.stop()
        return wasActive
    }

    emitSleepTimer() {
        const remainingMs = this.sleepMinutes > 0
            ? Math.max(0, this.sleepDeadline - Date.now())
            : 0
        try {
            this.onSleepTimer?.({
                minutes: this.sleepMinutes,
                deadline: this.sleepDeadline,
                remainingMs,
            })
        } catch {
            /* 调用方已卸载 */
        }
    }

    setSleepTimer(minutes) {
        const value = Math.round(Number(minutes))
        if (!Number.isFinite(value) || value <= 0) {
            this.clearSleepTimer(true)
            return
        }
        const clamped = Math.min(720, value)
        this.sleepMinutes = clamped
        this.sleepDeadline = Date.now() + clamped * 60000
        this.startSleepTicker()
        this.emitSleepTimer()
        if (this.android) {
            Promise.resolve(api.ttsSetSleepTimer(clamped)).catch(() => {
                if (this.sleepMinutes !== clamped) return
                this.resetSleepTimer()
                this.notifyNotice('设置定时关闭失败，请重试')
            })
        }
    }

    clearSleepTimer(notifyNative = true) {
        const hadTimer = this.sleepMinutes > 0
        this.resetSleepTimer()
        if (notifyNative && hadTimer && this.android) {
            Promise.resolve(api.ttsSetSleepTimer(0)).catch(() => {})
        }
    }

    resetSleepTimer() {
        this.stopSleepTicker()
        const changed = this.sleepMinutes > 0 || this.sleepDeadline > 0
        this.sleepMinutes = 0
        this.sleepDeadline = 0
        if (changed) this.emitSleepTimer()
    }

    startSleepTicker() {
        this.stopSleepTicker()
        this.sleepTicker = window.setInterval(() => {
            if (this.sleepMinutes <= 0) return
            if (this.sleepDeadline - Date.now() <= 0) {
                if (this.android) {
                    // Android 由原生服务计时停止并回传 sleep-timer-done
                    return
                }
                this.resetSleepTimer()
                this.notifyNotice('定时关闭已停止朗读')
                this.stop()
                return
            }
            this.emitSleepTimer()
        }, 1000)
    }

    stopSleepTicker() {
        if (this.sleepTicker) {
            window.clearInterval(this.sleepTicker)
            this.sleepTicker = 0
        }
    }

    setRate(rate) {
        const value = Number(rate)
        if (!Number.isFinite(value)) return
        this.rate = Math.max(0.5, Math.min(2, value))
        saveSpeechRate(this.rate)
        if (this.android) Promise.resolve(api.ttsSetRate(this.rate)).catch(() => {})
        else this.web?.setRate()
    }

    setVolume(volume) {
        this.volume = volumeOption(volume).value
        saveSpeechVolume(this.volume)
        if (this.android) Promise.resolve(api.ttsSetVolume(this.volume)).catch(() => {})
        else this.web?.setVolume()
    }

    setVoice(voice) {
        this.voice = String(voice ?? '')
        saveSpeechVoice(this.voice)
        if (this.android) Promise.resolve(api.ttsSetVoice(this.voice)).catch(() => {})
        else this.web?.setVoice()
    }

    toChunks(chunks) {
        return (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
    }

    toChunkEntries(chunks, paragraphEnds) {
        const raw = Array.isArray(chunks) ? chunks : []
        const ends = Array.isArray(paragraphEnds) ? paragraphEnds : []
        const list = []
        const normalizedEnds = []
        raw.forEach((value, index) => {
            const text = String(value || '').trim()
            if (!text) return
            list.push(text)
            normalizedEnds.push(!!ends[index])
        })
        return {list, ends: normalizedEnds}
    }

    notifyNotice(message) {
        try {
            this.onNotice?.(message)
        } catch {
            /* 调用方已卸载 */
        }
    }

    handleEvent(event, index, text = '') {
        if (!this.active && event !== 'stopped' && event !== 'sleep-timer-done') return
        switch (event) {
            case 'start':
                this.paused = false
                this.lastProgressAt = Date.now()
                this.emit()
                break
            case 'loading':
                this.lastProgressAt = Date.now()
                this.setBusy('loading')
                break
            case 'buffering':
                this.lastProgressAt = Date.now()
                this.setBusy('buffering')
                break
            case 'voice-switching':
                this.lastProgressAt = Date.now()
                this.setBusy('voice')
                break
            case 'rate-switching':
                this.lastProgressAt = Date.now()
                this.setBusy('rate')
                break
            case 'chunk': {
                this.lastProgressAt = Date.now()
                this.setBusy('')
                if (text) this.notifyText(text)
                const meta = this.segmentMeta?.[index]
                if (meta) {
                    const key = meta.key ?? String(meta.index)
                    if (key !== this.currentChapterKey) {
                        this.currentChapterKey = key
                        this.notifyChapter(meta)
                    }
                    this.notifyChunk(meta)
                }
                break
            }
            case 'progress':
                this.lastProgressAt = Date.now()
                break
            case 'done':
                this.lastProgressAt = Date.now()
                this.setBusy('')
                this.notifyText('')
                this.drained = true
                this.emit()
                try {
                    this.onDrained?.(this)
                } catch {
                    /* 续读失败：停在队列末尾 */
                }
                break
            case 'paused':
                this.paused = true
                this.setBusy('')
                this.emit()
                break
            case 'resumed':
                this.paused = false
                this.lastProgressAt = Date.now()
                this.emit()
                break
            case 'stopped':
                this.setBusy('')
                this.notifyText('')
                this.resetSleepTimer()
                if (this.active) {
                    this.active = false
                    this.paused = false
                    this.segmentMeta = []
                    this.totalChunks = 0
                    this.currentChapterKey = null
                    this.emit()
                }
                this.stopWatchdog()
                break
            case 'sleep-timer-done':
                this.resetSleepTimer()
                this.notifyNotice('定时关闭已停止朗读')
                break
            case 'no-voice':
                this.fail('未检测到可用的中文系统语音，请在系统设置中安装语音包。', 'no-voice')
                break
            case 'tts-unavailable':
                this.fail('当前设备系统语音引擎不可用，请在系统设置中检查文字转语音服务。', 'tts-unavailable')
                break
            case 'synth-failed':
                this.fail('系统语音合成失败，请重试。', 'synth-failed')
                break
            case 'error':
                this.fail('语音朗读失败，请重试', 'error')
                break
            default:
                break
        }
    }

    fail(message, code) {
        this.active = false
        this.paused = false
        this.drained = false
        this.cloudMode = false
        this.segmentMeta = []
        this.totalChunks = 0
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        this.emit()
        if (this.android) Promise.resolve(api.ttsStop()).catch(() => {})
        else this.web?.stop()
        try {
            this.onError?.(message, code || 'error')
        } catch {
            /* 调用方已卸载 */
        }
    }

    startWatchdog() {
        this.stopWatchdog()
        this.watchdog = window.setInterval(() => this.tick(), WATCHDOG_MS)
    }

    stopWatchdog() {
        if (this.watchdog) {
            window.clearInterval(this.watchdog)
            this.watchdog = 0
        }
    }

    tick() {
        if (!this.active || this.paused || this.drained) return
        if (Date.now() - this.lastProgressAt > STALL_MS) {
            this.fail('语音朗读长时间没有响应，请重试', 'error')
        }
    }
}
