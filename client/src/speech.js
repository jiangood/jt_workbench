/**
 * 听书（语音朗读）：仅支持 Android 客户端（Tauri 原生 TTS 服务）。
 *
 * <p>朗读队列与进度放在 Android 原生侧，锁屏/切后台后仍能继续播完当前章节，
 * 再由前端加载下一章追加；浏览器与其他桌面端不显示听书入口。</p>
 *
 * <p>长文本按句子切块，避免单次朗读过长被引擎截断。</p>
 */

import {api} from './api.js';

const MAX_CHUNK = 80
const RATE_KEY = 'reader:speech:rate'
const VOLUME_KEY = 'reader:speech:volume'
const VOICE_KEY = 'reader:speech:voice'
const WATCHDOG_MS = 5000
/** 原生引擎正常会持续回调 progress；长时间没有任何进度视为卡死 */
const STALL_MS = 120000

/** 可选语速，和阅读设置抽屉保持一致 */
export const SPEECH_RATES = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0]

/** 可选音色（value 对应端侧 TtsModelMeta.VOICES 索引；首项为 MeloTTS 轻量音色，其余共用 Kokoro 多音色模型） */
export const SPEECH_VOICES = [
    {value: 0, label: '女声 · 中英双语', hint: 'MeloTTS · 轻量快速 · 约 170MB'},
    {value: 1, label: '女声 · zf_001', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 2, label: '女声 · zf_002', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 3, label: '女声 · zf_003', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 4, label: '女声 · zf_004', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 5, label: '男声 · zm_009', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 6, label: '男声 · zm_010', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 7, label: '男声 · zm_011', hint: 'Kokoro 多音色包 · 约 370MB'},
    {value: 8, label: '男声 · zm_012', hint: 'Kokoro 多音色包 · 约 370MB'},
]
export const DEFAULT_SPEECH_VOICE = 0

/** 可选音量档位：原生用 LoudnessEnhancer 做软增益 */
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

/** 只有 Android 客户端支持听书 */
export function speechSupported() {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
    const ua = String(navigator.userAgent || '')
    if (!/Android/i.test(ua)) return false
    return !!(window.__TAURI_INTERNALS__ || window.__TAURI__)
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
    let handle = null
    const unregister = (target) => {
        try {
            const result = target?.unregister?.()
            if (result && typeof result.catch === 'function') result.catch(() => {})
        } catch {
            /* ignore */
        }
    }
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
            else handle = registered
        })
        .catch(() => {})
    return () => {
        disposed = true
        const registered = handle
        handle = null
        unregister(registered)
    }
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

function voiceOption(value) {
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return SPEECH_VOICES.find(item => item.value === DEFAULT_SPEECH_VOICE) || SPEECH_VOICES[0]
    return SPEECH_VOICES.find(item => item.value === numeric) || SPEECH_VOICES.find(item => item.value === DEFAULT_SPEECH_VOICE) || SPEECH_VOICES[0]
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

function pushChunk(list, text, max) {
    let rest = text
    while (rest.length > max) {
        let cut = max
        // 尽量在标点 / 空白处断开，避免把词语切成两半
        for (let i = max; i > max * 0.6; i--) {
            if (/[。！？!?；;，,、：:\s]/.test(rest[i - 1])) {
                cut = i
                break
            }
        }
        list.push(rest.slice(0, cut).trim())
        rest = rest.slice(cut)
    }
    const tail = rest.trim()
    if (tail) list.push(tail)
}

/** 长文本切块：先按段落、再按句末标点，超长句继续按标点切 */
export function splitSpeechText(text, max = MAX_CHUNK) {
    const clean = String(text || '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t\u00a0]+/g, ' ')
    const chunks = []
    for (const para of clean.split(/\n+/)) {
        const line = para.trim()
        if (!line) continue
        const sentences = line.match(/[^。！？!?；;…]+[。！？!?；;…]*/g) || [line]
        for (const sentence of sentences) {
            const part = sentence.trim()
            if (part) pushChunk(chunks, part, max)
        }
    }
    return chunks.filter(Boolean)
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
        this.currentChapterKey = null
        this.lastProgressAt = 0
        this.watchdog = 0
        this.listener = null
        this.listenerPromise = null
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
        if (!speechSupported() || this.listenerPromise) return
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

    start(chunks = [], label = '', bookTitle = '', meta = null) {
        if (!speechSupported()) return false
        const list = this.toChunks(chunks)
        if (!list.length) return false
        this.active = true
        this.paused = false
        this.drained = false
        this.segmentMeta = list.map((_, index) => (
            meta ? {...meta, chunkIndex: index, chunkCount: list.length} : null
        ))
        this.currentChapterKey = meta?.key ?? null
        this.lastProgressAt = Date.now()
        this.setBusy('')
        this.notifyText('')
        this.startWatchdog()
        this.setupListener()
        this.emit()
        Promise.resolve(api.ttsStart(list, label || '', this.rate, this.volume, bookTitle || '', this.voice)).catch(() => {
            this.fail('无法启动语音朗读', 'error')
        })
        return true
    }

    /** 追加后续章节；提前追加时与原队列连续播放，当前章节播完后自动续读 */
    append(chunks = [], label = '', bookTitle = '', meta = null) {
        if (!this.active) return false
        const list = this.toChunks(chunks)
        if (!list.length) return false
        // 与原生保持一致：只有“队列已播完且未暂停”时，原生才会清空旧队列并从 0 开始
        const reset = this.drained && !this.paused
        const metas = list.map((_, index) => (
            meta ? {...meta, chunkIndex: index, chunkCount: list.length} : null
        ))
        if (reset) {
            this.segmentMeta = metas
        } else {
            this.segmentMeta.push(...metas)
        }
        this.drained = false
        this.lastProgressAt = Date.now()
        Promise.resolve(api.ttsAppend(list, label || '', bookTitle || '')).catch(() => {
            this.fail('语音朗读中断', 'error')
        })
        return true
    }

    pause() {
        if (!this.active || this.paused) return
        this.paused = true
        this.emit()
        Promise.resolve(api.ttsPause()).catch(() => {})
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        this.lastProgressAt = Date.now()
        this.emit()
        Promise.resolve(api.ttsResume()).catch(() => {})
    }

    toggle() {
        if (!this.active) return false
        if (this.paused) this.resume()
        else this.pause()
        return true
    }

    prev() {
        if (!this.active) return false
        Promise.resolve(api.ttsPrev()).catch(() => {})
        return true
    }

    next() {
        if (!this.active) return false
        Promise.resolve(api.ttsNext()).catch(() => {})
        return true
    }

    stop() {
        const wasActive = this.active
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentMeta = []
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        if (wasActive) this.emit()
        Promise.resolve(api.ttsStop()).catch(() => {})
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
        Promise.resolve(api.ttsSetSleepTimer(clamped)).catch(() => {
            if (this.sleepMinutes !== clamped) return
            this.resetSleepTimer()
            this.notifyNotice('设置定时关闭失败，请重试')
        })
    }

    clearSleepTimer(notifyNative = true) {
        const hadTimer = this.sleepMinutes > 0
        this.resetSleepTimer()
        if (notifyNative && hadTimer) {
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
                this.resetSleepTimer()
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
        Promise.resolve(api.ttsSetRate(this.rate)).catch(() => {})
    }

    setVolume(volume) {
        this.volume = volumeOption(volume).value
        saveSpeechVolume(this.volume)
        Promise.resolve(api.ttsSetVolume(this.volume)).catch(() => {})
    }

    setVoice(voice) {
        this.voice = voiceOption(voice).value
        saveSpeechVoice(this.voice)
        Promise.resolve(api.ttsSetVoice(this.voice)).catch(() => {})
    }

    toChunks(chunks) {
        return (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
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
                    this.currentChapterKey = null
                    this.emit()
                }
                this.stopWatchdog()
                break
            case 'sleep-timer-done':
                this.resetSleepTimer()
                this.notifyNotice('定时关闭已停止朗读')
                break
            case 'error':
                this.fail('语音朗读失败，请重试', 'error')
                break
            case 'neural-model-missing':
                this.fail('尚未下载离线语音模型，请先下载。', 'neural-model-missing')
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
            default:
                break
        }
    }

    fail(message, code) {
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentMeta = []
        this.currentChapterKey = null
        this.setBusy('')
        this.notifyText('')
        this.stopWatchdog()
        this.resetSleepTimer()
        this.emit()
        Promise.resolve(api.ttsStop()).catch(() => {})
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
