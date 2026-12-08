/**
 * 语音朗读：书籍阅读与专栏阅读共用。
 *
 * <p>引擎优先级：Android 壳注入的原生 TTS（AndroidTTS，WebView 里没有 speechSynthesis）→
 * 浏览器内置的 SpeechSynthesis → 在线合成（百度语音接口，用 <audio> 播放）。</p>
 *
 * <p>Android 上不少浏览器（微信/夸克/UC/系统 WebView 等）没有语音合成接口，或接口存在却没有
 * 语音引擎，此时退回在线合成：把当前句子的文字片段发给百度语音接口，需要联网。</p>
 *
 * <p>长文本按句子切块交给引擎，规避 Chrome 对超长 utterance 的截断/静音，
 * 并定时唤醒避免长句被浏览器自动暂停。</p>
 */

const MAX_CHUNK = 160
/** 在线合成单次文本上限：接口对超长文本会截断或直接报错 */
const ONLINE_CHUNK = 110
const ONLINE_TTS_URL = 'https://fanyi.baidu.com/gettts'
const ONLINE_TTS_SPEED = 2
const ONLINE_FAIL_LIMIT = 3
/** 内置语音迟迟不启动（安卓没有语音引擎时的典型表现）就改走在线合成 */
const SYNTH_STALL_MS = 8000
/** 在线合成音频长时间拿不到数据视为失败 */
const ONLINE_STALL_MS = 20000
const WATCHDOG_MS = 5000

const BLOCK_TAGS = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/
const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/

/** 浏览器内置语音是否可用（接口存在不代表有语音引擎，播放失败时会再降级） */
export function synthSupported() {
    return typeof window !== 'undefined'
        && !!window.speechSynthesis
        && typeof window.speechSynthesis.speak === 'function'
        && typeof window.SpeechSynthesisUtterance === 'function'
}

/** 在线合成依赖 <audio>，几乎所有 Android 浏览器都支持 */
export function onlineSupported() {
    return typeof window !== 'undefined' && typeof window.Audio === 'function'
}

/** Android 壳（WebView）注入的原生语音合成接口 */
export function nativeTts() {
    return typeof window !== 'undefined'
        && window.AndroidTTS
        && typeof window.AndroidTTS.speak === 'function'
        ? window.AndroidTTS
        : null
}

/** 本次会话里某类引擎已经确认不可用（例如安卓没装语音引擎），不再反复尝试 */
let synthBroken = false
let nativeBroken = false

/** 朗读引擎：native（Android 原生 TTS）/ synth（浏览器内置）/ online（在线合成音频）/ null */
export function speechEngine() {
    if (!nativeBroken && nativeTts()) return 'native'
    if (synthSupported() && !synthBroken) return 'synth'
    if (onlineSupported()) return 'online'
    return null
}

export function speechSupported() {
    return speechEngine() !== null
}

/** 在线合成音频地址（百度翻译的朗读接口，返回 mp3） */
export function onlineTtsUrl(text) {
    const query = `lan=zh&spd=${ONLINE_TTS_SPEED}&source=web&text=${encodeURIComponent(String(text || ''))}`
    return `${ONLINE_TTS_URL}?${query}`
}

/** 优先中文语音；部分浏览器语音列表异步加载，取不到时下次再说 */
let cachedVoice = null

export function pickVoice() {
    if (cachedVoice || !synthSupported()) return cachedVoice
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
 *
 * <p>当前引擎播放失败（安卓没装语音引擎等）会自动切到在线合成，并通过 onNotice 告知页面；
 * 在线合成失败时通过 onError 告知页面。</p>
 */
export class SpeechPlayer {
    constructor({onState, onDrained, onNotice, onError} = {}) {
        this.onState = onState
        this.onDrained = onDrained
        this.onNotice = onNotice
        this.onError = onError
        this.queue = []
        this.cursor = 0
        this.session = 0
        this.active = false
        this.paused = false
        this.drained = false
        this.engine = speechEngine()
        this.utterance = null
        this.audio = null
        this.prefetched = null
        this.onlineFails = 0
        this.synthStarted = false
        this.nativeText = ''
        this.nativeStarted = false
        this.nativeWait = 0
        this.spokenAt = 0
        this.watchdog = 0
    }

    get supported() {
        return speechEngine() !== null
    }

    /** 实际使用的朗读引擎：native / synth / online */
    get mode() {
        return this.engine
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

    /** 在线合成的接口对长文本不可靠，切块要更碎一些 */
    toChunks(chunks) {
        const list = (chunks || []).map(text => String(text || '').trim()).filter(Boolean)
        if (this.engine !== 'online') return list
        return list.flatMap(text => splitSpeechText(text, ONLINE_CHUNK))
    }

    start(chunks = []) {
        if (!this.supported) return false
        if (this.active) this.stop()
        this.engine = speechEngine()
        const list = this.toChunks(chunks)
        if (!list.length) return false
        this.session += 1
        this.queue = list
        this.cursor = 0
        this.active = true
        this.paused = false
        this.drained = false
        this.onlineFails = 0
        this.synthStarted = false
        this.nativeStarted = false
        this.nativeWait = 0
        this.bindNative()
        this.startWatchdog()
        this.emit()
        this.pump()
        return true
    }

    /** 原生 TTS 通过全局回调把 start/done/error 事件送回页面 */
    bindNative() {
        if (this.engine !== 'native' || typeof window === 'undefined') return
        window.__jtTtsEvent = event => this.handleNativeEvent(event)
    }

    /** 追加后续章节；当前队列已播完时会自动继续 */
    append(chunks = []) {
        if (!this.active) return false
        const list = this.toChunks(chunks)
        if (!list.length) return false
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
        if (this.engine === 'native') {
            try {
                nativeTts()?.stop?.()
            } catch {
                /* 忽略 */
            }
        } else if (this.engine === 'online') {
            try {
                this.audio?.pause()
            } catch {
                /* 忽略 */
            }
        } else {
            try {
                window.speechSynthesis.pause()
            } catch {
                /* 不支持时仅停在上一条末尾 */
            }
        }
        this.emit()
    }

    resume() {
        if (!this.active || !this.paused) return
        this.paused = false
        this.emit()
        if (this.engine === 'native') {
            // 原生 TTS 没有暂停：从头重读当前这句
            if (this.nativeText) this.playNative(this.nativeText)
            else this.pump()
            return
        }
        if (this.engine === 'online') {
            const audio = this.audio
            if (audio && !audio.ended) {
                this.spokenAt = Date.now()
                const playing = audio.play()
                if (playing && typeof playing.catch === 'function') {
                    playing.catch(() => this.handleOnlineError(this.session))
                }
                return
            }
            this.pump()
            return
        }
        try {
            window.speechSynthesis.resume()
        } catch {
            /* 忽略 */
        }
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
        this.onlineFails = 0
        this.synthStarted = false
        this.nativeStarted = false
        this.nativeWait = 0
        this.nativeText = ''
        this.spokenAt = 0
        this.stopWatchdog()
        this.dropAudio()
        this.dropPrefetched()
        if (this.engine === 'native') {
            try {
                nativeTts()?.stop?.()
            } catch {
                /* 忽略 */
            }
        }
        try {
            window.speechSynthesis?.cancel?.()
        } catch {
            /* 忽略 */
        }
        this.emit()
    }

    /* ---------------- 队列推进 ---------------- */

    pump() {
        if (!this.active || this.paused || this.drained) return
        if (this.cursor >= this.queue.length) {
            this.drained = true
            this.utterance = null
            this.audio = null
            this.emit()
            try {
                this.onDrained?.(this)
            } catch {
                /* 续读失败：保持停在队列末尾 */
            }
            return
        }
        const text = this.queue[this.cursor]
        if (this.engine === 'native') this.playNative(text)
        else if (this.engine === 'online') this.playOnline(text)
        else this.playSynth(text)
    }

    advance() {
        this.cursor += 1
        this.pump()
    }

    /* ---------------- Android 原生 TTS ---------------- */

    playNative(text) {
        const session = this.session
        const bridge = nativeTts()
        if (!bridge) {
            this.fallbackFromNative()
            return
        }
        // 语音引擎刚启动时可能还没就绪：稍等重试，超时再降级
        if (typeof bridge.isReady === 'function' && !bridge.isReady()) {
            this.nativeWait += 1
            if (this.nativeWait > 20) {
                this.nativeWait = 0
                this.fallbackFromNative()
                return
            }
            window.setTimeout(() => {
                if (session !== this.session || !this.active || this.paused) return
                this.pump()
            }, 300)
            return
        }
        this.nativeWait = 0
        this.nativeText = text
        this.nativeStarted = false
        this.spokenAt = Date.now()
        try {
            if (typeof bridge.setRate === 'function') bridge.setRate(1)
            bridge.speak(text)
        } catch {
            this.fallbackFromNative()
        }
    }

    handleNativeEvent(event) {
        if (this.engine !== 'native' || !this.active) return
        if (event === 'start') {
            this.nativeStarted = true
            this.spokenAt = Date.now()
            return
        }
        if (this.paused) return
        if (event === 'done') {
            this.nativeStarted = false
            this.advance()
            return
        }
        if (event === 'error' || event === 'unsupported') {
            this.nativeStarted = false
            this.fallbackFromNative()
        }
        // stop：页面主动停止/暂停时触发，忽略
    }

    fallbackFromNative() {
        if (this.degrade()) return
        this.stop()
        this.onError?.('手机没有可用的语音引擎，朗读不可用')
    }

    /* ---------------- 内置语音 ---------------- */

    playSynth(text) {
        const session = this.session
        const utterance = new window.SpeechSynthesisUtterance(text)
        const voice = pickVoice()
        if (voice) utterance.voice = voice
        utterance.lang = voice?.lang || 'zh-CN'
        utterance.rate = 1
        utterance.pitch = 1
        utterance.onstart = () => {
            if (session !== this.session) return
            this.synthStarted = true
            this.spokenAt = Date.now()
        }
        utterance.onend = () => {
            if (session !== this.session) return
            this.utterance = null
            this.advance()
        }
        utterance.onerror = event => {
            if (session !== this.session) return
            if (event?.error === 'canceled' || event?.error === 'interrupted') return
            // 语音引擎不可用（无语音包 / 被策略拦截）：改走在线合成
            this.utterance = null
            if (this.degrade()) return
            this.stop()
            this.onError?.('语音朗读失败，请重试或更换浏览器')
        }
        this.utterance = utterance
        this.synthStarted = false
        this.spokenAt = Date.now()
        try {
            window.speechSynthesis.speak(utterance)
        } catch {
            this.utterance = null
            if (this.degrade()) return
            this.stop()
            this.onError?.('语音朗读失败，请重试或更换浏览器')
        }
    }

    /**
     * 内置语音不可用：切到在线合成，从当前这句重新开始。
     * 只有确实存在在线合成能力时才切换，返回是否切换成功。
     */
    degrade() {
        if (this.engine === 'online' || !onlineSupported()) return false
        if (this.engine === 'native') {
            nativeBroken = true
            try {
                nativeTts()?.stop?.()
            } catch {
                /* 忽略 */
            }
        } else {
            synthBroken = true
        }
        this.engine = 'online'
        this.onlineFails = 0
        this.synthStarted = false
        this.utterance = null
        try {
            window.speechSynthesis.cancel()
        } catch {
            /* 忽略 */
        }
        const rest = this.queue.slice(this.cursor)
        this.queue = rest.flatMap(text => splitSpeechText(text, ONLINE_CHUNK))
        this.cursor = 0
        try {
            this.onNotice?.('当前浏览器没有系统语音引擎，已切换为在线合成朗读')
        } catch {
            /* 忽略 */
        }
        this.pump()
        return true
    }

    /* ---------------- 在线合成 ---------------- */

    playOnline(text) {
        const session = this.session
        let audio = null
        if (this.prefetched && this.prefetched.text === text) {
            audio = this.prefetched.audio
            this.prefetched = null
        }
        if (!audio) {
            audio = new Audio()
            audio.preload = 'auto'
            audio.src = onlineTtsUrl(text)
        }
        audio.onended = () => {
            if (session !== this.session || this.audio !== audio) return
            this.audio = null
            this.advance()
        }
        audio.onerror = () => {
            if (session !== this.session || this.audio !== audio) return
            this.handleOnlineError(session)
        }
        audio.onplaying = () => {
            if (session !== this.session) return
            this.onlineFails = 0
            this.spokenAt = Date.now()
        }
        this.audio = audio
        this.spokenAt = Date.now()
        const playing = audio.play()
        if (playing && typeof playing.catch === 'function') {
            playing.catch(err => {
                if (session !== this.session || this.audio !== audio) return
                if (err?.name === 'NotAllowedError') {
                    this.stop()
                    this.onError?.('浏览器拦截了自动播放，请再点一次「语音朗读」')
                    return
                }
                this.handleOnlineError(session)
            })
        }
        // 播当前句时预取下一句，减少句子之间的空档
        this.prefetch(this.queue[this.cursor + 1])
    }

    prefetch(text) {
        this.dropPrefetched()
        if (this.engine !== 'online' || !text) return
        try {
            const audio = new Audio()
            audio.preload = 'auto'
            audio.src = onlineTtsUrl(text)
            this.prefetched = {text, audio}
        } catch {
            this.prefetched = null
        }
    }

    handleOnlineError(session) {
        if (session !== this.session) return
        this.dropAudio()
        this.onlineFails += 1
        if (this.onlineFails > ONLINE_FAIL_LIMIT) {
            this.stop()
            this.onError?.('在线朗读失败，请检查网络后重试')
            return
        }
        window.setTimeout(() => {
            if (session !== this.session || !this.active || this.paused) return
            this.pump()
        }, 800 * this.onlineFails)
    }

    dropAudio() {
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
            /* 忽略 */
        }
    }

    dropPrefetched() {
        const item = this.prefetched
        this.prefetched = null
        if (!item) return
        try {
            item.audio.pause()
            item.audio.removeAttribute('src')
            item.audio.load()
        } catch {
            /* 忽略 */
        }
    }

    /* ---------------- 看门狗 ---------------- */

    /**
     * Chrome 在长句或后台标签下会自行暂停且不再触发 onend：
     * 定时 resume 唤醒；确实停住时主动推进队列。
     */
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
        if (this.engine === 'online') this.tickOnline()
        else if (this.engine === 'native') this.tickNative()
        else this.tickSynth()
    }

    tickNative() {
        if (!this.nativeText) return
        if (!this.nativeStarted && Date.now() - this.spokenAt > SYNTH_STALL_MS) {
            this.fallbackFromNative()
        }
    }

    tickSynth() {
        if (typeof document !== 'undefined' && document.hidden) return
        if (!this.utterance) return
        const idle = Date.now() - this.spokenAt
        // 有接口但一直没有声音（安卓缺语音引擎）：直接改走在线合成
        if (!this.synthStarted && idle > SYNTH_STALL_MS) {
            this.utterance = null
            this.degrade()
            return
        }
        try {
            const synth = window.speechSynthesis
            if (synth.speaking || synth.pending) {
                if (this.synthStarted) synth.resume()
                return
            }
            if (idle > 3000) {
                this.utterance = null
                this.advance()
            }
        } catch {
            /* 忽略 */
        }
    }

    tickOnline() {
        const audio = this.audio
        if (!audio) return
        if (audio.ended) {
            this.audio = null
            this.advance()
            return
        }
        if (Date.now() - this.spokenAt > ONLINE_STALL_MS && audio.readyState < 3) {
            this.handleOnlineError(this.session)
            return
        }
        if (audio.paused && audio.currentTime > 0) {
            const playing = audio.play()
            if (playing && typeof playing.catch === 'function') playing.catch(() => {})
        }
    }
}
