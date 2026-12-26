/**
 * 听书（Kokoro 端侧实时语音朗读）。
 *
 * <p>Android 客户端由原生前台服务调用 Kokoro v1.1（sherpa-onnx）合成并播放；
 * Windows 客户端由 Rust 端 sherpa-onnx 按句实时合成 WAV，前端使用 Web Audio 播放。
 * 长文本按句子切块，保证高亮与进度稳定。</p>
 */

import {api} from './api.js';

const MAX_CHUNK = 80
const VOLUME_KEY = 'reader:speech:volume'
const VOICE_KEY = 'reader:speech:voice'
const WATCHDOG_MS = 5000
/** 原生/网页引擎正常会持续回调 progress；长时间没有任何进度视为卡死 */
const STALL_MS = 120000

/** Kokoro v1.1 内置中文参考音色（value 对应端侧 TtsModelMeta.VOICES 索引，所有音色共用同一模型包） */
export const SPEECH_VOICES = [
    {value: 0, label: '女声 · zf_001', hint: 'Kokoro 内置音色 · 清晰自然'},
    {value: 1, label: '女声 · zf_002', hint: 'Kokoro 内置音色 · 温柔舒缓'},
    {value: 2, label: '女声 · zf_003', hint: 'Kokoro 内置音色 · 明亮轻快'},
    {value: 3, label: '女声 · zf_004', hint: 'Kokoro 内置音色 · 沉稳亲切'},
    {value: 4, label: '男声 · zm_009', hint: 'Kokoro 内置音色 · 自然沉稳'},
    {value: 5, label: '男声 · zm_010', hint: 'Kokoro 内置音色 · 轻松随意'},
    {value: 6, label: '男声 · zm_011', hint: 'Kokoro 内置音色 · 浑厚有力'},
    {value: 7, label: '男声 · zm_012', hint: 'Kokoro 内置音色 · 低缓陪伴'},
]
export const DEFAULT_SPEECH_VOICE = 0

/** 可选音量档位：原生用 LoudnessEnhancer / 前端用 Web Audio 增益 */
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

function isWindowsClient() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
    if (!isTauriClient() || isAndroidClient()) return false
    if (!/Windows/i.test(String(navigator.userAgent || ''))) return false
    return typeof window.AudioContext !== 'undefined' || typeof window.webkitAudioContext !== 'undefined'
}

/** Android 原生 Kokoro 服务与 Windows 端 sherpa-onnx Kokoro 实时合成均支持听书 */
export function speechSupported() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
    if (!isTauriClient()) return false
    return isAndroidClient() || isWindowsClient()
}

function voiceOption(value) {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) {
        return SPEECH_VOICES.find(item => item.value === DEFAULT_SPEECH_VOICE) || SPEECH_VOICES[0]
    }
    return SPEECH_VOICES.find(item => item.value === numeric)
        || SPEECH_VOICES.find(item => item.value === DEFAULT_SPEECH_VOICE)
        || SPEECH_VOICES[0]
}

export function formatSpeechVoice(voice) {
    return voiceOption(voice).label
}

/** 在线/已下载的离线语音模型状态统一成前端可用的字段 */
export function normalizeSpeechModelStatus(raw) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const status = String(data.status || 'missing');
    const total = Math.max(0, Number(data.total) || 0);
    const received = Math.max(0, Number(data.received) || 0);
    let percent = Number(data.percent);
    if (!Number.isFinite(percent)) {
        percent = total > 0 ? Math.round((received * 100) / total) : 0;
    }
    const rawIndex = Number(data.fileIndex);
    const rawSid = Number(data.sid);
    return {
        sid: Number.isFinite(rawSid) ? Math.trunc(rawSid) : -1,
        voiceId: String(data.voiceId || ''),
        status,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        received,
        total,
        fileIndex: Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : -1,
        fileCount: Math.max(0, Number(data.fileCount) || 0),
        fileName: String(data.fileName || ''),
        error: String(data.error || ''),
        sizeLabel: String(data.sizeLabel || ''),
        abiSupported: data.abiSupported !== false,
    }
}

/** 订阅离线语音模型下载进度事件，返回取消订阅函数 */
export function listenSpeechModelEvent(handler) {
    if (!speechSupported()) return () => {}
    let disposed = false
    let cleanup = null
    const unregister = (target) => {
        try {
            const result = target?.unregister?.()
            if (result && typeof result.catch === 'function') result.catch(() => {})
        } catch {
            /* ignore */
        }
    }
    if (isAndroidClient()) {
        import('@tauri-apps/api/core')
            .then(({addPluginListener}) => addPluginListener('tts-service', 'tts-model-event', (payload) => {
                if (disposed) return
                try {
                    handler?.(payload)
                } catch {
                    /* 调用方已卸载 */
                }
            }))
            .then((registered) => {
                if (disposed) unregister(registered)
                else cleanup = () => unregister(registered)
            })
            .catch(() => {})
    } else {
        import('@tauri-apps/api/event')
            .then(({listen}) => listen('tts-model-event', (event) => {
                if (disposed) return
                try {
                    handler?.(event?.payload)
                } catch {
                    /* 调用方已卸载 */
                }
            }))
            .then((unlisten) => {
                if (disposed) {
                    try { unlisten?.() } catch { /* ignore */ }
                } else {
                    cleanup = unlisten
                }
            })
            .catch(() => {})
    }
    return () => {
        disposed = true
        try {
            cleanup?.()
        } catch {
            /* ignore */
        }
    }
}

export function loadSpeechVoice() {
    try {
        return voiceOption(localStorage.getItem(VOICE_KEY)).value
    } catch {
        return DEFAULT_SPEECH_VOICE
    }
}

export function saveSpeechVoice(voice) {
    try {
        localStorage.setItem(VOICE_KEY, String(voiceOption(voice).value))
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
            if (!/[\p{L}\p{N}]/u.test(info.text)) {
                const prev = chunks[chunks.length - 1]
                if (!prev) return
                prev.text += info.text
                prev.end = Math.max(prev.end, ends[end - 1])
                return
            }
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
        const sentenceMatches = Array.from(line.matchAll(/[^。！？!?；;…]+[。！？!?；;…]*[”’"'）)】》」』]*/g))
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

function clampVolume(value) {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return 1
    return Math.max(0, Math.min(2, numeric))
}

function base64ToArrayBuffer(base64) {
    const binary = atob(String(base64 || ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes.buffer
}

/**
 * Windows 端播放引擎：调用 Rust 端 sherpa-onnx Kokoro 推理按句合成 WAV，再用 Web Audio 播放。
 */
class KokoroWebEngine {
    constructor({emit, getVolume, getVoice}) {
        this.emit = emit
        this.getVolume = getVolume
        this.getVoice = getVoice
        this.gen = 0
        this.playToken = 0
        this.items = []
        this.cursor = -1
        this.playing = false
        this.paused = false
        this.drained = false
        this.currentSource = null
        this.currentBuffer = null
        this.currentStartedAt = 0
        this.currentOffset = 0
        this.progressTimer = 0
        this.audioCtx = null
        this.gainNode = null
        this.synthCache = new Map()
        this.synthChain = Promise.resolve()
    }

    start(chapter) {
        this.stop()
        this.paused = false
        this.drained = false
        this.items = this._itemsFromChapter(chapter)
        this.cursor = -1
        void this._playIndex(0)
    }

    append(chapter, reset) {
        const items = this._itemsFromChapter(chapter)
        if (reset) {
            const wasPaused = this.paused
            this.stop()
            this.paused = wasPaused
            this.items = items
            this.cursor = -1
            if (!this.paused) void this._playIndex(0)
            return
        }
        if (!items.length) return
        this.items.push(...items)
    }

    stop() {
        this.gen += 1
        this.playToken += 1
        this._detachSource()
        this._stopProgress()
        this.currentBuffer = null
        this.items = []
        this.cursor = -1
        this.playing = false
        this.paused = false
        this.drained = false
        this.currentStartedAt = 0
        this.currentOffset = 0
        this.synthCache.clear()
        this.synthChain = Promise.resolve()
    }

    pause() {
        if (this.paused) return
        this.paused = true
        this.playToken += 1
        if (this.currentSource && this.audioCtx) {
            const duration = Number(this.currentBuffer?.duration) || 0
            const elapsed = Math.max(0, this.audioCtx.currentTime - this.currentStartedAt)
            this.currentOffset = Math.max(0, Math.min(duration, elapsed))
        }
        this._detachSource()
        this._stopProgress()
        this.playing = false
        this.emit('paused', -1, '')
    }

    resume() {
        if (!this.paused) return
        this.paused = false
        this.emit('resumed', -1, '')
        if (this.cursor < 0) {
            void this._playIndex(0)
        } else {
            void this._playIndex(this.cursor, {fromOffset: this.currentOffset || 0})
        }
    }

    prev() {
        if (!this.items.length) return
        if (this.cursor > 0) {
            void this._playIndex(this.cursor - 1)
        } else if (this.cursor >= 0) {
            void this._playIndex(this.cursor, {fromOffset: 0})
        }
    }

    next() {
        if (!this.items.length) return
        const nextIndex = this.cursor + 1
        if (nextIndex >= this.items.length) {
            this._finish()
        } else {
            void this._playIndex(nextIndex)
        }
    }

    setVolume() {
        this._applyVolume()
    }

    setVoice() {
        if (!this.items.length || this.cursor < 0) return
        if (this.paused) {
            this.currentBuffer = null
            return
        }
        this.emit('voice-switching', -1, '')
        void this._playIndex(this.cursor, {fromOffset: 0})
    }

    _itemsFromChapter(chapter) {
        const texts = Array.isArray(chapter?.texts) ? chapter.texts : []
        const base = Number(chapter?.base) || 0
        return texts.map((text, index) => ({
            text: String(text || ''),
            index: base + index,
        }))
    }

    _ensureAudio() {
        if (this.audioCtx) return this.audioCtx
        const Ctx = window.AudioContext || window.webkitAudioContext
        if (!Ctx) return null
        this.audioCtx = new Ctx()
        this.gainNode = this.audioCtx.createGain()
        this.gainNode.gain.value = clampVolume(this.getVolume())
        this.gainNode.connect(this.audioCtx.destination)
        return this.audioCtx
    }

    _applyVolume() {
        if (this.gainNode) this.gainNode.gain.value = clampVolume(this.getVolume())
    }

    _detachSource() {
        const source = this.currentSource
        this.currentSource = null
        if (!source) return
        try {
            source.onended = null
            source.stop()
        } catch {
            /* ignore */
        }
        try {
            source.disconnect()
        } catch {
            /* ignore */
        }
    }

    _stopProgress() {
        if (this.progressTimer) {
            window.clearInterval(this.progressTimer)
            this.progressTimer = 0
        }
    }

    _startProgress(gen) {
        this._stopProgress()
        this.progressTimer = window.setInterval(() => {
            if (this.gen === gen && this.playing && !this.paused) {
                this.emit('progress', -1, '')
            }
        }, 1500)
    }

    _fetchBuffer(text, sid) {
        const key = `${sid}|${text}`
        if (this.synthCache.has(key)) return this.synthCache.get(key)
        const ctx = this._ensureAudio()
        const task = this.synthChain.then(async () => {
            const res = await api.ttsKokoroSynth(text, sid)
            const wav = String(res?.wav || '')
            if (!wav || !ctx) return null
            const arrayBuffer = base64ToArrayBuffer(wav)
            return await new Promise((resolve, reject) => {
                try {
                    const maybe = ctx.decodeAudioData(arrayBuffer.slice(0), resolve, reject)
                    if (maybe && typeof maybe.then === 'function') maybe.then(resolve, reject)
                } catch (err) {
                    reject(err)
                }
            })
        })
        this.synthChain = task.catch(() => null)
        const cached = task.catch((err) => {
            this.synthCache.delete(key)
            throw err
        })
        this.synthCache.set(key, cached)
        if (this.synthCache.size > 12) {
            const firstKey = this.synthCache.keys().next().value
            if (firstKey !== key) this.synthCache.delete(firstKey)
        }
        return cached
    }

    _prefetchNext(index, gen) {
        const next = this.items[index + 1]
        if (!next) return
        const sid = this.getVoice()
        const key = `${sid}|${next.text}`
        if (this.synthCache.has(key)) return
        void this._fetchBuffer(next.text, sid).catch(() => {
            if (this.gen !== gen) return
        })
    }

    async _playIndex(index, {fromOffset = 0} = {}) {
        if (!this.items.length) return
        if (index < 0) index = 0
        if (index >= this.items.length) {
            this._finish()
            return
        }
        this.playToken += 1
        const token = this.playToken
        const gen = this.gen
        this._detachSource()
        this._stopProgress()
        this.playing = false
        this.cursor = index
        this.currentBuffer = null
        this.currentStartedAt = 0
        this.currentOffset = fromOffset
        const item = this.items[index]
        if (!item) return
        if (this.paused) {
            this.emit('chunk', item.index, item.text)
            void this._fetchBuffer(item.text, this.getVoice()).then((buffer) => {
                if (token === this.playToken && gen === this.gen) this.currentBuffer = buffer
            }).catch(() => {})
            return
        }
        this.emit('buffering', -1, '')
        let buffer = null
        try {
            buffer = await this._fetchBuffer(item.text, this.getVoice())
        } catch (err) {
            if (token !== this.playToken || gen !== this.gen) return
            const message = typeof err === 'string' ? err : (err?.message || String(err || ''))
            let lower = message.toLowerCase()
            if (message.includes('neural-model')
                || message.includes('缺少模型')
                || message.includes('模型清单')
                || message.includes('模型文件')) {
                this.emit('neural-model-missing', -1, '')
            } else if (lower.includes('onnx') || message.includes('运行库') || message.includes('neural-load')) {
                this.emit('neural-load-failed', -1, '')
            } else {
                this.emit('neural-synth-failed', -1, '')
            }
            return
        }
        if (token !== this.playToken || gen !== this.gen) return
        if (!buffer) {
            void this._playIndex(index + 1)
            return
        }
        this.currentBuffer = buffer
        this.currentOffset = fromOffset
        this._prefetchNext(index, gen)
        await this._startBuffer(buffer, fromOffset, token, gen, item)
    }

    async _startBuffer(buffer, offset, token, gen, item) {
        const ctx = this._ensureAudio()
        if (!ctx) {
            this.emit('error', -1, '')
            return
        }
        try {
            if (ctx.state === 'suspended') await ctx.resume()
        } catch {
            /* ignore */
        }
        if (token !== this.playToken || gen !== this.gen || this.paused) return
        const duration = Number(buffer.duration) || 0
        const startOffset = Math.max(0, Math.min(offset, Math.max(0, duration - 0.01)))
        const source = ctx.createBufferSource()
        source.buffer = buffer
        source.connect(this.gainNode)
        this._applyVolume()
        this.currentSource = source
        this.playing = true
        this.drained = false
        this.currentStartedAt = ctx.currentTime - startOffset
        this.currentOffset = startOffset
        source.onended = () => {
            if (token !== this.playToken || gen !== this.gen || this.currentSource !== source) return
            this.currentSource = null
            this.playing = false
            this._stopProgress()
            this.currentOffset = 0
            const nextIndex = this.cursor + 1
            if (nextIndex < this.items.length) {
                void this._playIndex(nextIndex)
            } else {
                this._finish()
            }
        }
        try {
            source.start(0, startOffset)
        } catch {
            this.currentSource = null
            this.playing = false
            this.emit('error', -1, '')
            return
        }
        this.emit('chunk', item.index, item.text)
        this._startProgress(gen)
    }

    _finish() {
        this.playToken += 1
        this._detachSource()
        this._stopProgress()
        this.playing = false
        this.paused = false
        this.drained = true
        this.currentBuffer = null
        this.currentOffset = 0
        this.emit('done', -1, '')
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
        this.kokoro = null
        this.android = isAndroidClient()
        this.onVisibilityChange = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                this.lastProgressAt = Date.now()
            }
        }
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', this.onVisibilityChange)
        }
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
        if (typeof document !== 'undefined' && this.onVisibilityChange) {
            document.removeEventListener('visibilitychange', this.onVisibilityChange)
            this.onVisibilityChange = null
        }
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

    ensureKokoroEngine() {
        if (!this.kokoro) {
            this.kokoro = new KokoroWebEngine({
                emit: (event, index, text) => this.handleEvent(event, index, text),
                getVolume: () => this.volume,
                getVoice: () => this.voice,
            })
        }
        return this.kokoro
    }

    start(chunks = [], label = '', bookTitle = '', meta = null, paragraphEnds = []) {
        if (!speechSupported()) return false
        const {list} = this.toChunkEntries(chunks, paragraphEnds)
        if (!list.length) return false
        this.active = true
        this.paused = false
        this.drained = false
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
            const request = api.ttsStart(
                list,
                label || '',
                this.volume,
                bookTitle || '',
                this.voice,
            )
            Promise.resolve(request).catch(() => {
                this.fail('无法启动语音朗读', 'error')
            })
        } else {
            this.ensureKokoroEngine().start({
                texts: list,
                base: 0,
            })
        }
        return true
    }

    /** 追加后续章节；提前追加时与原队列连续播放，当前章节播完后自动续读 */
    append(chunks = [], label = '', bookTitle = '', meta = null, paragraphEnds = []) {
        if (!this.active) return false
        const {list} = this.toChunkEntries(chunks, paragraphEnds)
        if (!list.length) return false
        // 只有“队列已播完且未暂停”时才会清空旧队列并从 0 开始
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
            const request = api.ttsAppend(list, label || '', bookTitle || '')
            Promise.resolve(request).catch(() => {
                this.fail('语音朗读中断', 'error')
            })
        } else {
            this.ensureKokoroEngine().append({
                texts: list,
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
        else this.kokoro?.pause()
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        this.lastProgressAt = Date.now()
        this.emit()
        if (this.android) Promise.resolve(api.ttsResume()).catch(() => {})
        else this.kokoro?.resume()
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
        else this.kokoro?.prev()
        return true
    }

    next() {
        if (!this.active) return false
        if (this.android) Promise.resolve(api.ttsNext()).catch(() => {})
        else this.kokoro?.next()
        return true
    }

    stop() {
        const wasActive = this.active
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentMeta = []
        this.totalChunks = 0
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        if (wasActive) this.emit()
        if (this.android) Promise.resolve(api.ttsStop()).catch(() => {})
        else this.kokoro?.stop()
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

    setVolume(volume) {
        this.volume = volumeOption(volume).value
        saveSpeechVolume(this.volume)
        if (this.android) Promise.resolve(api.ttsSetVolume(this.volume)).catch(() => {})
        else this.kokoro?.setVolume()
    }

    setVoice(voice) {
        this.voice = voiceOption(voice).value
        saveSpeechVoice(this.voice)
        if (this.android) Promise.resolve(api.ttsSetVoice(this.voice)).catch(() => {})
        else this.kokoro?.setVoice()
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
            case 'neural-model-missing':
                this.fail('离线语音模型尚未下载，请先下载。', 'neural-model-missing')
                break
            case 'neural-model-corrupt':
                this.fail('离线语音模型文件校验失败，请重新下载。', 'neural-model-corrupt')
                break
            case 'neural-load-failed':
                this.fail('离线语音模型加载失败，请重试。', 'neural-load-failed')
                break
            case 'neural-synth-failed':
                this.fail('离线语音合成失败，请重试。', 'neural-synth-failed')
                break
            case 'unsupported':
                this.fail('当前设备不支持离线语音朗读（需要 arm64 设备）。', 'unsupported')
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
        this.segmentMeta = []
        this.totalChunks = 0
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        this.emit()
        if (this.android) Promise.resolve(api.ttsStop()).catch(() => {})
        else this.kokoro?.stop()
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
        // 后台/锁屏时 WebView 定时器与事件可能被暂停，恢复可见后再重新计时，避免误判卡死
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (Date.now() - this.lastProgressAt > STALL_MS) {
            this.fail('语音朗读长时间没有响应，请重试', 'error')
        }
    }
}
