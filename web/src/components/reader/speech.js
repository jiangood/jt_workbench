/**
 * 语音朗读：浏览器 SpeechSynthesis 封装，书籍阅读与专栏阅读共用。
 *
 * <p>朗读全部在浏览器完成（不上传正文）；长文本按句子切块交给引擎，
 * 规避 Chrome 对超长 utterance 的截断/静音，并定时唤醒避免长句被浏览器自动暂停。</p>
 */

const MAX_CHUNK = 160

const BLOCK_TAGS = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/
const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

export function speechSupported() {
    return typeof window !== 'undefined'
        && typeof window.speechSynthesis !== 'undefined'
        && typeof window.SpeechSynthesisUtterance !== 'undefined'
}

/** 优先中文语音；部分浏览器语音列表异步加载，取不到时下次再说 */
let cachedVoice = null

export function pickVoice() {
    if (cachedVoice || !speechSupported()) return cachedVoice
    try {
        const voices = window.speechSynthesis.getVoices() || []
        cachedVoice = voices.find(v => /^zh[-_]?cn/i.test(v.lang || ''))
            || voices.find(v => /^zh/i.test(v.lang || ''))
            || voices.find(v => /chinese|中文|普通话|国语/i.test(v.name || ''))
            || null
    } catch {
        cachedVoice = null
    }
    return cachedVoice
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
 * 朗读队列：页面把正文切块后交给 start()/append()，播完调用 onDrained 让页面续读下一章。
 * 状态：idle / speaking / paused，通过 onState 回传。
 */
export class SpeechPlayer {
    constructor({onState, onDrained} = {}) {
        this.onState = onState
        this.onDrained = onDrained
        this.queue = []
        this.cursor = 0
        this.session = 0
        this.active = false
        this.paused = false
        this.drained = false
        this.utterance = null
        this.spokenAt = 0
        this.watchdog = 0
    }

    get supported() {
        return speechSupported()
    }

    get status() {
        if (!this.active) return 'idle'
        return this.paused ? 'paused' : 'speaking'
    }

    emit() {
        try {
            this.onState?.(this.status)
        } catch {
            /* 调用方已卸载 */
        }
    }

    start(chunks = []) {
        if (!this.supported) return false
        if (this.active) this.stop()
        const list = (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
        if (!list.length) return false
        this.session += 1
        this.queue = list
        this.cursor = 0
        this.active = true
        this.paused = false
        this.drained = false
        this.startWatchdog()
        this.emit()
        this.pump()
        return true
    }

    /** 追加后续章节；当前队列已播完时会自动继续 */
    append(chunks = []) {
        const list = (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
        if (!list.length) return false
        if (!this.active) return false
        this.queue.push(...list)
        if (this.drained) {
            this.drained = false
            this.pump()
        }
        return true
    }

    pause() {
        if (!this.active || this.paused) return
        this.paused = true
        try {
            window.speechSynthesis.pause()
        } catch {
            /* 不支持时仅停在上一条末尾 */
        }
        this.emit()
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        try {
            window.speechSynthesis.resume()
        } catch {
            /* 忽略 */
        }
        this.emit()
        this.pump()
    }

    toggle() {
        if (!this.active) return false
        if (this.paused) this.resume()
        else this.pause()
        return true
    }

    stop() {
        this.session += 1
        this.utterance = null
        this.queue = []
        this.cursor = 0
        this.drained = false
        this.active = false
        this.paused = false
        this.spokenAt = 0
        this.stopWatchdog()
        try {
            window.speechSynthesis.cancel()
        } catch {
            /* 忽略 */
        }
        this.emit()
    }

    /**
     * Chrome 在长句或后台标签下会自行暂停且不再触发 onend：
     * 定时 resume 唤醒；确实停住时主动推进队列。
     */
    startWatchdog() {
        this.stopWatchdog()
        this.watchdog = window.setInterval(() => {
            if (!this.active || this.paused || document.hidden) return
            try {
                const synth = window.speechSynthesis
                if (!synth.speaking && !synth.pending) {
                    if (this.utterance && Date.now() - this.spokenAt > 3000) {
                        this.utterance = null
                        this.pump()
                    }
                    return
                }
                synth.resume()
            } catch {
                /* 忽略 */
            }
        }, 10000)
    }

    stopWatchdog() {
        if (this.watchdog) {
            window.clearInterval(this.watchdog)
            this.watchdog = 0
        }
    }

    pump() {
        if (!this.active || this.paused || this.drained) return
        if (this.cursor >= this.queue.length) {
            this.drained = true
            this.utterance = null
            this.emit()
            try {
                this.onDrained?.(this)
            } catch {
                /* 续读失败：保持停在队列末尾 */
            }
            return
        }

        const session = this.session
        const text = this.queue[this.cursor++]
        const utterance = new window.SpeechSynthesisUtterance(text)
        const voice = pickVoice()
        if (voice) utterance.voice = voice
        utterance.lang = voice?.lang || 'zh-CN'
        utterance.rate = 1
        utterance.pitch = 1
        utterance.onend = () => {
            if (session !== this.session) return
            this.utterance = null
            this.pump()
        }
        utterance.onerror = event => {
            if (session !== this.session) return
            if (event?.error === 'canceled' || event?.error === 'interrupted') return
            // 语音引擎不可用（无语音包 / 被策略拦截）时直接结束，避免空转吞掉队列
            this.utterance = null
            this.stop()
        }
        this.utterance = utterance
        this.spokenAt = Date.now()
        try {
            window.speechSynthesis.speak(utterance)
        } catch {
            this.utterance = null
            this.stop()
        }
    }
}
