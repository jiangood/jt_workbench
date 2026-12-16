/**
 * 听书（语音朗读）：仅支持 Android 壳注入的原生 TTS（window.AndroidTTS）。
 *
 * <p>网页浏览器不显示听书入口；Android 壳里由系统语音引擎朗读，队列和进度放在原生侧，
 * 锁屏/切后台后仍能继续播完当前章节，再由网页加载下一章。</p>
 *
 * <p>长文本按句子切块，避免单次朗读过长被引擎截断。</p>
 */

const MAX_CHUNK = 160
const RATE_KEY = 'reader:speech:rate'
const VOLUME_KEY = 'reader:speech:volume'
const WATCHDOG_MS = 5000
/** 原生引擎正常会持续回调 progress；长时间没有任何进度视为卡死 */
const STALL_MS = 60000

/** 可选语速，和 BookReader 菜单保持一致 */
export const SPEECH_RATES = [0.8, 1.0, 1.2, 1.5, 1.8, 2.0]

/** 可选音量档位：原生用 LoudnessEnhancer 做软增益 */
export const SPEECH_VOLUMES = [
    {value: 1, label: '标准', hint: '1.0x'},
    {value: 1.5, label: '增强', hint: '1.5x'},
    {value: 2, label: '强力', hint: '2.0x'},
]

const BLOCK_TAGS = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/
const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

/** Android 壳（WebView）注入的原生语音合成接口 */
export function nativeTts() {
    return typeof window !== 'undefined'
        && window.AndroidTTS
        && typeof window.AndroidTTS.startQueue === 'function'
        ? window.AndroidTTS
        : null
}

/** 只有 Android 壳支持听书 */
export function speechSupported() {
    return nativeTts() !== null
}

/** 打开系统「文字转语音输出」设置，便于安装引擎或中文语音包 */
export function openSpeechSettings() {
    try {
        nativeTts()?.openSettings?.()
    } catch {
        /* 旧版本壳没有该接口 */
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

/** 把元素 / 文档片段转成带段落分隔的纯文本（兼容脱离文档的克隆节点） */
export function domToText(node) {
    if (!node) return ''
    let out = ''
    for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 3) {
            out += child.nodeValue
            continue
        }
        if (child.nodeType !== 1) continue
        const tag = String(child.tagName || '').toUpperCase()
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
    constructor({onState, onDrained, onNotice, onError, onChunk} = {}) {
        this.onState = onState
        this.onDrained = onDrained
        this.onNotice = onNotice
        this.onError = onError
        this.onChunk = onChunk
        this.rate = loadSpeechRate()
        this.volume = loadSpeechVolume()
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentChunks = []
        this.lastProgressAt = 0
        this.watchdog = 0
        this.bind()
    }

    get supported() {
        return speechSupported()
    }

    get mode() {
        return 'native'
    }

    get status() {
        if (!this.active) return 'idle'
        return this.paused ? 'paused' : 'speaking'
    }

    bind() {
        if (typeof window === 'undefined') return
        window.__jtTtsEvent = (event, index) => this.handleEvent(event, index)
    }

    emit() {
        try {
            this.onState?.(this.status)
        } catch {
            /* 调用方已卸载 */
        }
    }

    notifyChunk(text, index) {
        try {
            this.onChunk?.(text, index)
        } catch {
            /* 调用方已卸载 */
        }
    }

    start(chunks = [], label = '') {
        const bridge = nativeTts()
        if (!bridge) return false
        const list = this.toChunks(chunks)
        if (!list.length) return false
        this.active = true
        this.paused = false
        this.drained = false
        this.segmentChunks = list
        this.lastProgressAt = Date.now()
        this.startWatchdog()
        this.emit()
        try {
            if (typeof bridge.setRate === 'function') bridge.setRate(String(this.rate))
            if (typeof bridge.setVolume === 'function') bridge.setVolume(String(this.volume))
            bridge.startQueue(JSON.stringify(list), label || '')
        } catch {
            this.fail('无法启动语音朗读', 'error')
        }
        return true
    }

    /** 追加后续章节；当前章节已播完时会自动继续 */
    append(chunks = [], label = '') {
        if (!this.active) return false
        const bridge = nativeTts()
        const list = this.toChunks(chunks)
        if (!bridge || !list.length) return false
        // 与原生保持一致：只有“队列已播完且未暂停”时，原生才会清空旧队列并从 0 开始
        const reset = this.drained && !this.paused
        if (reset) this.segmentChunks = list
        else this.segmentChunks.push(...list)
        this.drained = false
        this.lastProgressAt = Date.now()
        try {
            bridge.appendQueue(JSON.stringify(list), label || '')
        } catch {
            this.fail('语音朗读中断', 'error')
        }
        return true
    }

    pause() {
        if (!this.active || this.paused) return
        this.paused = true
        this.emit()
        try {
            nativeTts()?.pause?.()
        } catch {
            /* 忽略 */
        }
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        this.lastProgressAt = Date.now()
        this.emit()
        try {
            nativeTts()?.resume?.()
        } catch {
            /* 忽略 */
        }
    }

    toggle() {
        if (!this.active) return false
        if (this.paused) this.resume()
        else this.pause()
        return true
    }

    stop() {
        const wasActive = this.active
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentChunks = []
        this.stopWatchdog()
        this.notifyChunk(null, -1)
        this.emit()
        try {
            nativeTts()?.stop?.()
        } catch {
            /* 忽略 */
        }
        return wasActive
    }

    setRate(rate) {
        const value = Number(rate)
        if (!Number.isFinite(value)) return
        this.rate = Math.max(0.5, Math.min(2, value))
        saveSpeechRate(this.rate)
        try {
            nativeTts()?.setRate?.(String(this.rate))
        } catch {
            /* 忽略 */
        }
    }

    setVolume(volume) {
        this.volume = volumeOption(volume).value
        saveSpeechVolume(this.volume)
        try {
            nativeTts()?.setVolume?.(String(this.volume))
        } catch {
            /* 旧版本壳没有该接口 */
        }
    }

    toChunks(chunks) {
        return (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
    }

    handleEvent(event, index) {
        if (!this.active && event !== 'stopped') return
        switch (event) {
            case 'start':
                this.paused = false
                this.lastProgressAt = Date.now()
                this.emit()
                break
            case 'chunk': {
                this.lastProgressAt = Date.now()
                const text = this.segmentChunks?.[index]
                if (text) this.notifyChunk(text, index)
                break
            }
            case 'progress':
                this.lastProgressAt = Date.now()
                break
            case 'done':
                this.lastProgressAt = Date.now()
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
                this.emit()
                break
            case 'resumed':
                this.paused = false
                this.lastProgressAt = Date.now()
                this.emit()
                break
            case 'stopped':
                if (this.active) {
                    this.active = false
                    this.paused = false
                    this.segmentChunks = []
                    this.notifyChunk(null, -1)
                    this.emit()
                }
                this.stopWatchdog()
                break
            case 'error':
                this.fail('语音朗读失败，请重试', 'error')
                break
            case 'no-engine':
                this.fail('系统未安装可用的语音引擎，请安装系统语音引擎（如「文字转语音」）后重试。', 'no-engine')
                break
            case 'no-voice':
                this.fail('系统中已有语音引擎，但缺少中文语音包，请在系统「文字转语音输出」里安装/下载中文语音。', 'no-voice')
                break
            case 'unsupported':
                this.fail('未找到可用的中文语音引擎，请先在系统设置中安装/启用文字转语音。', 'no-engine')
                break
            default:
                break
        }
    }

    fail(message, code) {
        this.active = false
        this.paused = false
        this.drained = false
        this.segmentChunks = []
        this.stopWatchdog()
        this.notifyChunk(null, -1)
        this.emit()
        try {
            nativeTts()?.stop?.()
        } catch {
            /* 忽略 */
        }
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
