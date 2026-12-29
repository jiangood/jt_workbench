/**
 * 听书（系统语音朗读）。
 *
 * <p>Android 客户端由原生前台服务调用系统 TextToSpeech 引擎朗读；
 * Windows 客户端使用 WebView2 的系统 speechSynthesis 语音引擎按句朗读。
 * 长文本按句子切块，保证高亮与进度稳定。</p>
 */

import {api} from './api.js';

/**
 * 单块朗读上限：正常句子按句末标点整句朗读，不从逗号处截断；
 * 仅当一整句超过该长度（多为缺少句末标点的长段）时才退化为按分句标点切块。
 * 系统 TTS（Android TextToSpeech / WebView2 speechSynthesis）可安全朗读千字以内文本。
 */
const MAX_CHUNK = 1000
const VOICE_KEY = 'reader:speech:voice'
const WATCHDOG_MS = 5000
/** 原生/网页引擎正常会持续回调 progress；长时间没有任何进度视为卡死 */
const STALL_MS = 120000

export const DEFAULT_SPEECH_VOICE = ''
export const DEFAULT_SPEECH_VOICE_OPTION = {value: '', label: '系统默认', hint: '跟随系统语音设置'}

/** 开始听书时默认开启的定时关闭时长（分钟） */
export const DEFAULT_SPEECH_SLEEP_MINUTES = 30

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
    return typeof window.speechSynthesis !== 'undefined'
        && typeof window.SpeechSynthesisUtterance !== 'undefined'
}

/** Android 原生系统 TextToSpeech 与 Windows WebView2 系统 speechSynthesis 均支持听书 */
export function speechSupported() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
    if (!isTauriClient()) return false
    return isAndroidClient() || isWindowsClient()
}

function normalizeSpeechVoices(raw) {
    const source = Array.isArray(raw)
        ? raw
        : (Array.isArray(raw?.voices) ? raw.voices : [])
    const result = [DEFAULT_SPEECH_VOICE_OPTION]
    const seen = new Set([''])
    for (const item of source) {
        const value = String(item?.value ?? item?.id ?? item?.voiceURI ?? '').trim()
        if (!value || seen.has(value)) continue
        seen.add(value)
        const label = String(item?.label ?? item?.name ?? value).trim() || value
        const hint = String(item?.hint ?? item?.lang ?? '').trim()
        result.push({value, label, hint})
    }
    return result
}

export function formatSpeechVoice(voice, voices = []) {
    const value = String(voice ?? '')
    if (!value) return DEFAULT_SPEECH_VOICE_OPTION.label
    const found = (Array.isArray(voices) ? voices : []).find((item) => item.value === value)
    return found?.label || value
}

function waitForWebSpeechVoices(timeoutMs = 1500) {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
    if (!synth) return Promise.resolve([])
    const current = synth.getVoices?.() || []
    if (current.length) return Promise.resolve(current)
    return new Promise((resolve) => {
        let done = false
        const finish = () => {
            if (done) return
            done = true
            try {
                synth.removeEventListener?.('voiceschanged', finish)
            } catch {
                /* ignore */
            }
            resolve(synth.getVoices?.() || [])
        }
        try {
            synth.addEventListener?.('voiceschanged', finish)
        } catch {
            /* 旧实现可能只支持 onvoiceschanged */
            try {
                const previous = synth.onvoiceschanged
                synth.onvoiceschanged = (...args) => {
                    try {
                        previous?.(...args)
                    } catch {
                        /* ignore */
                    }
                    finish()
                }
            } catch {
                /* ignore */
            }
        }
        window.setTimeout(finish, timeoutMs)
    })
}

function mapWebSpeechVoices(raw) {
    const list = Array.isArray(raw) ? raw : []
    return list
        .map((voice) => ({
            value: String(voice?.voiceURI || voice?.name || '').trim(),
            label: String(voice?.name || voice?.voiceURI || '').trim(),
            hint: [
                String(voice?.lang || '').trim(),
                voice?.default ? '默认' : '',
                voice?.localService === false ? '在线' : '本地',
            ].filter(Boolean).join(' · '),
            isChinese: /^zh/i.test(String(voice?.lang || '')),
            isDefault: !!voice?.default,
        }))
        .filter((voice) => voice.value)
        .sort((a, b) => {
            if (a.isChinese !== b.isChinese) return a.isChinese ? -1 : 1
            if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
            return a.label.localeCompare(b.label)
        })
        .map(({isChinese, isDefault, ...voice}) => voice)
}

/** 读取系统语音引擎可用音色；Android 读取原生 TextToSpeech，Windows 读取 WebView2 speechSynthesis */
export async function loadSpeechVoices() {
    if (!speechSupported()) return [DEFAULT_SPEECH_VOICE_OPTION]
    try {
        if (isAndroidClient()) {
            const raw = await api.ttsListVoices()
            return normalizeSpeechVoices(raw)
        }
        if (isWindowsClient()) {
            const raw = await waitForWebSpeechVoices()
            return normalizeSpeechVoices(mapWebSpeechVoices(raw))
        }
    } catch {
        /* 读取系统音色失败时保持已有列表，不覆盖用户已选音色 */
        return null
    }
    return [DEFAULT_SPEECH_VOICE_OPTION]
}

export function loadSpeechVoice() {
    try {
        const raw = String(localStorage.getItem(VOICE_KEY) || '').trim()
        // 旧版本保存的是 Kokoro 音色数字索引，系统 TTS 下回退默认音色
        if (!raw || /^\d+$/.test(raw)) return DEFAULT_SPEECH_VOICE
        return raw
    } catch {
        return DEFAULT_SPEECH_VOICE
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
            // 超长句尽量在分句标点 / 空白处断开，避免把词语或数字（如 5 190、1,000）切成两半
            for (let i = max; i > 0; i--) {
                const ch = rest[i - 1]
                const prevCh = rest[i - 2] || ''
                const nextCh = rest[i] || ''
                if (ch === ' ' || ch === '\t') {
                    if (/\d/.test(prevCh) && /\d/.test(nextCh)) continue
                    cut = i
                    break
                }
                if (ch === ',' && /\d/.test(prevCh) && /\d/.test(nextCh)) continue
                if (/[。！？!?；;，,、：:]/.test(ch)) {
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

function findWebSpeechVoice(voiceId) {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
    if (!synth) return null
    const id = String(voiceId || '')
    if (!id) return null
    const voices = synth.getVoices?.() || []
    return voices.find((voice) => String(voice.voiceURI || '') === id)
        || voices.find((voice) => String(voice.name || '') === id)
        || null
}

/**
 * Windows 端播放引擎：使用 WebView2 自带的系统 speechSynthesis 按句朗读。
 */
class SystemWebEngine {
    constructor({emit, getVoice}) {
        this.emit = emit
        this.getVoice = getVoice
        this.gen = 0
        this.playToken = 0
        this.items = []
        this.cursor = -1
        this.playing = false
        this.paused = false
        this.drained = false
        this.currentUtterance = null
        this.progressTimer = 0
        this.tokenTimer = 0
    }

    start(chapter) {
        this.stop()
        this.paused = false
        this.drained = false
        this.items = this._itemsFromChapter(chapter)
        this.cursor = -1
        this._playItem(0)
    }

    append(chapter, reset) {
        const items = this._itemsFromChapter(chapter)
        if (reset) {
            const wasPaused = this.paused
            this.stop()
            this.paused = wasPaused
            this.items = items
            this.cursor = -1
            if (!this.paused) this._playItem(0)
            return
        }
        if (!items.length) return
        this.items.push(...items)
    }

    stop() {
        this.gen += 1
        this._cancelSpeech()
        this.items = []
        this.cursor = -1
        this.playing = false
        this.paused = false
        this.drained = false
    }

    pause() {
        if (this.paused) return
        this.paused = true
        this._cancelSpeech()
        this.playing = false
        this.emit('paused', -1, '')
    }

    resume() {
        if (!this.paused) return
        this.paused = false
        this.emit('resumed', -1, '')
        if (this.cursor < 0) this._playItem(0)
        else this._playItem(this.cursor)
    }

    prev() {
        if (!this.items.length) return
        if (this.cursor > 0) this._playItem(this.cursor - 1)
        else if (this.cursor >= 0) this._playItem(this.cursor)
    }

    next() {
        if (!this.items.length) return
        const nextIndex = this.cursor + 1
        if (nextIndex >= this.items.length) this._finish()
        else this._playItem(nextIndex)
    }

    setVoice() {
        if (!this.items.length || this.cursor < 0) return
        if (this.paused) return
        this.emit('voice-switching', -1, '')
        this._playItem(this.cursor)
    }

    _itemsFromChapter(chapter) {
        const texts = Array.isArray(chapter?.texts) ? chapter.texts : []
        const base = Number(chapter?.base) || 0
        return texts.map((text, index) => ({
            text: String(text || ''),
            index: base + index,
        }))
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

    _cancelSpeech() {
        this.playToken += 1
        this._stopProgress()
        if (this.tokenTimer) {
            window.clearTimeout(this.tokenTimer)
            this.tokenTimer = 0
        }
        const utterance = this.currentUtterance
        this.currentUtterance = null
        if (utterance) {
            try {
                utterance.onstart = null
                utterance.onend = null
                utterance.onerror = null
            } catch {
                /* ignore */
            }
        }
        try {
            window.speechSynthesis?.cancel?.()
        } catch {
            /* ignore */
        }
    }

    _playItem(index) {
        if (!this.items.length) return
        if (index < 0) index = 0
        if (index >= this.items.length) {
            this._finish()
            return
        }
        if (this.paused) {
            this.cursor = index
            return
        }
        const synth = window.speechSynthesis
        const Utterance = window.SpeechSynthesisUtterance
        if (!synth || !Utterance) {
            this.emit('error', -1, '')
            return
        }
        this.playToken += 1
        const token = this.playToken
        const gen = this.gen
        this._stopProgress()
        if (this.tokenTimer) {
            window.clearTimeout(this.tokenTimer)
            this.tokenTimer = 0
        }
        const previous = this.currentUtterance
        this.currentUtterance = null
        if (previous) {
            try {
                previous.onstart = null
                previous.onend = null
                previous.onerror = null
            } catch {
                /* ignore */
            }
        }
        try {
            synth.cancel()
        } catch {
            /* ignore */
        }
        this.cursor = index
        const item = this.items[index]
        if (!item) return
        const utterance = new Utterance(item.text)
        utterance.lang = 'zh-CN'
        utterance.volume = 1
        const voice = findWebSpeechVoice(this.getVoice())
        if (voice) {
            utterance.voice = voice
            if (voice.lang) utterance.lang = voice.lang
        }
        this.currentUtterance = utterance
        this.playing = true
        this.drained = false
        utterance.onstart = () => {
            if (token !== this.playToken || gen !== this.gen) return
            this.emit('chunk', item.index, item.text)
            this._startProgress(gen)
        }
        utterance.onend = () => {
            if (token !== this.playToken || gen !== this.gen || this.currentUtterance !== utterance) return
            this.currentUtterance = null
            this.playing = false
            this._stopProgress()
            const nextIndex = index + 1
            if (nextIndex < this.items.length) this._playItem(nextIndex)
            else this._finish()
        }
        utterance.onerror = (event) => {
            if (token !== this.playToken || gen !== this.gen) return
            const code = String(event?.error || '')
            if (code === 'canceled' || code === 'interrupted') return
            this.currentUtterance = null
            this.playing = false
            this._stopProgress()
            this.emit('error', -1, '')
        }
        // 部分 WebView2 版本在 cancel 后立刻 speak 会被忽略，稍作延迟再朗读
        this.tokenTimer = window.setTimeout(() => {
            this.tokenTimer = 0
            if (token !== this.playToken || gen !== this.gen) return
            try {
                if (synth.paused) synth.resume()
                synth.speak(utterance)
            } catch {
                if (token === this.playToken && gen === this.gen) this.emit('error', -1, '')
            }
        }, 30)
    }

    _finish() {
        this._cancelSpeech()
        this.playing = false
        this.paused = false
        this.drained = true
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
        this.web = null
        this.keepAwake = false
        this.keepAwakeSeq = 0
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

    syncKeepAwake() {
        if (this.android || !isTauriClient()) return
        const enabled = this.active && !this.paused
        if (enabled === this.keepAwake) return
        const seq = this.keepAwakeSeq + 1
        this.keepAwakeSeq = seq
        this.keepAwake = enabled
        Promise.resolve(api.ttsSetKeepAwake(enabled)).catch(() => {
            // 调用失败时恢复标记，下次状态变化后重试
            if (this.keepAwakeSeq === seq && this.keepAwake === enabled) {
                this.keepAwake = !enabled
            }
        })
    }

    emit() {
        this.syncKeepAwake()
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
            this.web = new SystemWebEngine({
                emit: (event, index, text) => this.handleEvent(event, index, text),
                getVoice: () => this.voice,
            })
        }
        return this.web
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
                bookTitle || '',
                this.voice,
            )
            Promise.resolve(request).catch(() => {
                this.fail('无法启动语音朗读', 'error')
            })
        } else {
            this.ensureWebEngine().start({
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
            this.ensureWebEngine().append({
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
            case 'language-unsupported':
                this.fail('系统语音引擎不支持中文朗读，请安装中文语音后重试。', 'language-unsupported')
                break
            case 'tts-init-failed':
                this.fail('系统语音引擎初始化失败，请检查系统 TTS 设置。', 'tts-init-failed')
                break
            case 'unsupported':
                this.fail('当前设备不支持系统语音朗读。', 'unsupported')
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
        // 后台/锁屏时 WebView 定时器与事件可能被暂停，恢复可见后再重新计时，避免误判卡死
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (Date.now() - this.lastProgressAt > STALL_MS) {
            this.fail('语音朗读长时间没有响应，请重试', 'error')
        }
    }
}
