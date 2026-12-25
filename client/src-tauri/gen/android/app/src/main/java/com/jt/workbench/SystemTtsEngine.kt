package com.jt.workbench

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** 系统 TTS 不可用（无引擎/无中文语音） */
internal class TtsUnavailableException(
    val code: String,
    message: String,
) : RuntimeException(message)

internal data class SystemVoiceInfo(
    val id: String,
    val label: String,
    val hint: String,
    val lang: String,
    val local: Boolean,
)

/**
 * 基于 Android 系统 TextToSpeech 的朗读引擎：逐段调用 synthesizeToFile 生成 WAV，
 * 再交给 TtsService 统一做响度归一与 MediaPlayer 队列播放（保留暂停/继续与后台播放）。
 */
internal class SystemTtsEngine(
    context: Context,
    private val preferredVoiceName: String,
) : TtsEngine {
    private val appContext = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val tempDir = File(appContext.cacheDir, "tts-system")

    @Volatile
    private var tts: TextToSpeech? = null

    @Volatile
    private var errorCode: String? = null

    @Volatile
    private var closed = false

    init {
        val latch = CountDownLatch(1)
        main.post {
            try {
                val engine = TextToSpeech(appContext) { status ->
                    main.post {
                        try {
                            if (status != TextToSpeech.SUCCESS) {
                                errorCode = "tts-unavailable"
                            } else {
                                configure(engine = tts)
                            }
                        } finally {
                            latch.countDown()
                        }
                    }
                }
                tts = engine
            } catch (_: Throwable) {
                errorCode = "tts-unavailable"
                latch.countDown()
            }
        }
        val ready = try {
            latch.await(8, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        if (!ready) errorCode = "tts-unavailable"
        if (closed) throw TtsUnavailableException("cancelled", "系统语音已关闭")
        val code = errorCode
        if (code != null) {
            close()
            throw TtsUnavailableException(
                code,
                if (code == "no-voice") "未检测到中文系统语音" else "系统语音引擎不可用",
            )
        }
    }

    private fun configure(engine: TextToSpeech?) {
        val target = engine ?: tts ?: run {
            errorCode = "tts-unavailable"
            return
        }
        val voices = readChineseVoices(target)
        val chosen = pickVoice(voices, preferredVoiceName)
        var configured = false
        if (chosen != null) {
            try {
                val locale = try {
                    chosen.locale
                } catch (_: Throwable) {
                    null
                } ?: Locale.SIMPLIFIED_CHINESE
                try {
                    target.setLanguage(locale)
                } catch (_: Throwable) {
                }
                try {
                    target.voice = chosen
                    configured = true
                } catch (_: Throwable) {
                }
            } catch (_: Throwable) {
            }
        }
        // 部分国产系统语音引擎不会返回 voices 列表（或列表中没有中文），
        // 但 setLanguage / 默认语音仍可正常合成中文，需要按语言可用性兜底。
        if (!configured) {
            configured = trySetChineseLanguage(target) != null
        }
        if (!configured) {
            val defaultVoice = try {
                target.defaultVoice
            } catch (_: Throwable) {
                null
            }
            if (defaultVoice != null && isChineseVoice(defaultVoice)) {
                try {
                    target.voice = defaultVoice
                    configured = true
                } catch (_: Throwable) {
                }
            }
        }
        if (!configured) {
            errorCode = "no-voice"
            return
        }
        try {
            target.setSpeechRate(1.0f)
            target.setPitch(1.0f)
        } catch (_: Throwable) {
        }
    }

    override fun synthesize(
        text: String,
        voiceName: String,
        isCancelled: () -> Boolean,
    ): TtsAudio {
        if (closed || isCancelled()) throw SynthesisCancelledException()
        val code = errorCode
        if (code != null) throw TtsUnavailableException(code, "系统语音不可用")
        val engine = tts ?: throw TtsUnavailableException("tts-unavailable", "系统语音引擎未就绪")
        if (!tempDir.exists()) tempDir.mkdirs()
        val file = File(tempDir, "sys-${System.nanoTime()}-${UUID.randomUUID()}.wav")
        val done = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        val failure = AtomicReference<String?>(null)
        val utteranceId = "jt-${System.nanoTime()}"

        main.post {
            try {
                engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String?) {}

                    override fun onDone(id: String?) {
                        if (id != utteranceId) return
                        ok.set(true)
                        done.countDown()
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(id: String?) {
                        if (id != utteranceId) return
                        failure.set("synth-failed")
                        done.countDown()
                    }

                    override fun onError(id: String?, errorCode: Int) {
                        if (id != utteranceId) return
                        failure.set("synth-failed")
                        done.countDown()
                    }

                    override fun onStop(id: String?, interrupted: Boolean) {
                        if (id != utteranceId) return
                        failure.set("cancelled")
                        done.countDown()
                    }
                })
                val result = engine.synthesizeToFile(text, android.os.Bundle(), file, utteranceId)
                if (result != TextToSpeech.SUCCESS) {
                    failure.set("synth-failed")
                    done.countDown()
                }
            } catch (_: Throwable) {
                failure.set("synth-failed")
                done.countDown()
            }
        }

        val startedAt = System.currentTimeMillis()
        try {
            while (true) {
                if (done.await(100, TimeUnit.MILLISECONDS)) break
                if (closed || isCancelled()) {
                    try {
                        main.post { engine.stop() }
                    } catch (_: Throwable) {
                    }
                    file.delete()
                    throw SynthesisCancelledException()
                }
                if (System.currentTimeMillis() - startedAt > 120_000L) {
                    try {
                        main.post { engine.stop() }
                    } catch (_: Throwable) {
                    }
                    file.delete()
                    throw RuntimeException("synth-failed")
                }
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            file.delete()
            throw SynthesisCancelledException()
        }

        if (!ok.get() || !file.isFile || file.length() == 0L) {
            file.delete()
            if (failure.get() == "cancelled" || isCancelled()) throw SynthesisCancelledException()
            throw RuntimeException(failure.get() ?: "synth-failed")
        }
        return try {
            parseWav(file)
        } catch (e: Exception) {
            throw RuntimeException("synth-failed", e)
        } finally {
            file.delete()
        }
    }

    override fun close() {
        if (closed) return
        closed = true
        val engine = tts
        tts = null
        if (engine != null) {
            main.post {
                try {
                    engine.stop()
                } catch (_: Throwable) {
                }
                try {
                    engine.shutdown()
                } catch (_: Throwable) {
                }
            }
        }
        try {
            tempDir.listFiles()?.forEach { it.delete() }
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val TAG = "JtTts"

        /** 兜底语音标识：引擎未暴露 voices 列表但支持中文语言时使用 */
        const val DEFAULT_CHINESE_VOICE_ID = "__system_default_zh__"

        private val CHINESE_LOCALES = listOf(
            Locale.SIMPLIFIED_CHINESE,
            Locale.CHINESE,
            Locale.TRADITIONAL_CHINESE,
            Locale.forLanguageTag("zh-HK"),
        )

        fun isChineseLocale(locale: Locale?): Boolean {
            if (locale == null) return false
            val language = try {
                locale.language.orEmpty().lowercase(Locale.ROOT)
            } catch (_: Throwable) {
                ""
            }
            if (language.startsWith("zh") ||
                language == "cmn" ||
                language == "yue" ||
                language == "zho" ||
                language == "chi"
            ) {
                return true
            }
            val tag = try {
                locale.toLanguageTag().lowercase(Locale.ROOT)
            } catch (_: Throwable) {
                ""
            }
            return tag.startsWith("zh-") ||
                tag.startsWith("zh_") ||
                tag.startsWith("cmn-") ||
                tag.startsWith("yue-")
        }

        fun isChineseVoice(voice: Voice): Boolean {
            val locale = try {
                voice.locale
            } catch (_: Throwable) {
                null
            }
            return isChineseLocale(locale)
        }

        fun fullChineseVoices(voices: Collection<Voice>): List<Voice> =
            voices.filter { isChineseVoice(it) }

        private fun readChineseVoices(engine: TextToSpeech): List<Voice> =
            try {
                fullChineseVoices(engine.voices?.toList().orEmpty())
            } catch (_: Throwable) {
                emptyList()
            }

        /** 引擎不支持 voices 列表时，通过切换语言探测中文支持（返回值 >= 0 表示可用/数据已安装） */
        private fun trySetChineseLanguage(engine: TextToSpeech): Locale? {
            for (locale in CHINESE_LOCALES) {
                try {
                    val result = engine.setLanguage(locale)
                    if (result >= TextToSpeech.LANG_AVAILABLE) return locale
                } catch (_: Throwable) {
                }
            }
            return null
        }

        private fun defaultChineseVoice(engine: TextToSpeech): Voice? =
            try {
                engine.defaultVoice?.takeIf { isChineseVoice(it) }
            } catch (_: Throwable) {
                null
            }

        private fun mapVoiceInfos(voices: Collection<Voice>): List<SystemVoiceInfo> =
            voices.mapNotNull { voice ->
                val name = voice.name.orEmpty()
                if (name.isBlank()) return@mapNotNull null
                val locale = try {
                    voice.locale
                } catch (_: Throwable) {
                    null
                }
                val local = try {
                    !voice.isNetworkConnectionRequired
                } catch (_: Throwable) {
                    true
                }
                SystemVoiceInfo(
                    id = name,
                    label = labelOf(voice),
                    hint = if (local) "中文语音 · 离线" else "中文语音 · 在线",
                    lang = locale?.toLanguageTag().orEmpty(),
                    local = local,
                )
            }.sortedWith(compareBy({ !it.local }, { it.label }))

        private fun defaultChineseVoiceInfo(locale: Locale): SystemVoiceInfo {
            val langName = try {
                locale.getDisplayName(Locale.SIMPLIFIED_CHINESE).takeIf { it.isNotBlank() }
            } catch (_: Throwable) {
                null
            } ?: "中文"
            val tag = try {
                locale.toLanguageTag()
            } catch (_: Throwable) {
                ""
            }.ifBlank { "zh-CN" }
            return SystemVoiceInfo(
                id = DEFAULT_CHINESE_VOICE_ID,
                label = "$langName · 系统默认",
                hint = "中文语音 · 离线",
                lang = tag,
                local = true,
            )
        }

        fun pickVoice(voices: List<Voice>, preferredName: String): Voice? {
            if (voices.isEmpty()) return null
            if (preferredName.isNotBlank()) {
                voices.firstOrNull { it.name == preferredName }?.let { return it }
            }
            return voices.sortedWith(
                compareBy(
                    { it.isNetworkConnectionRequired },
                    { it.name.orEmpty() },
                )
            ).firstOrNull()
        }

        fun labelOf(voice: Voice): String {
            val locale = try {
                voice.locale
            } catch (_: Throwable) {
                null
            }
            val langName = locale?.getDisplayName(Locale.SIMPLIFIED_CHINESE)
                ?.takeIf { it.isNotBlank() }
                ?: locale?.toLanguageTag()
                ?: "中文"
            val name = voice.name.orEmpty()
            return if (name.isBlank()) langName else "$langName · $name"
        }

        /** 查询系统中文语音列表（供前端音色选择与可用性检测） */
        fun queryVoices(
            context: Context,
            onResult: (engineAvailable: Boolean, voices: List<SystemVoiceInfo>, message: String) -> Unit,
        ) {
            val main = Handler(Looper.getMainLooper())
            main.post {
                val finished = AtomicBoolean(false)
                var engine: TextToSpeech? = null
                var attempts = 0
                fun finish(available: Boolean, voices: List<SystemVoiceInfo>, message: String) {
                    if (!finished.compareAndSet(false, true)) return
                    try {
                        engine?.shutdown()
                    } catch (_: Throwable) {
                    }
                    onResult(available, voices, message)
                }
                fun inspect() {
                    if (finished.get()) return
                    val target = engine
                    if (target == null) {
                        finish(false, emptyList(), "当前设备系统语音引擎不可用，请在系统设置中开启文字转语音服务。")
                        return
                    }
                    val direct = mapVoiceInfos(readChineseVoices(target))
                    if (direct.isNotEmpty()) {
                        val engineName = try {
                            target.defaultEngine
                        } catch (_: Throwable) {
                            ""
                        }
                        Log.i(TAG, "检测到中文系统语音 ${direct.size} 个（引擎 $engineName）")
                        finish(true, direct, "")
                        return
                    }
                    // 部分引擎 getVoices() 返回 null/空列表，或需要先设置语言才暴露语音。
                    val fallbackLocale = trySetChineseLanguage(target)
                    Log.i(
                        TAG,
                        "引擎 ${try { target.defaultEngine } catch (_: Throwable) { "" }} 未列出中文语音，语言探测=$fallbackLocale",
                    )
                    if (fallbackLocale != null) {
                        val refreshed = mapVoiceInfos(readChineseVoices(target))
                        finish(
                            true,
                            refreshed.ifEmpty { listOf(defaultChineseVoiceInfo(fallbackLocale)) },
                            "",
                        )
                        return
                    }
                    val defaultLocale = try {
                        defaultChineseVoice(target)?.locale
                    } catch (_: Throwable) {
                        null
                    }
                    if (defaultLocale != null) {
                        finish(true, listOf(defaultChineseVoiceInfo(defaultLocale)), "")
                        return
                    }
                    if (attempts < 2) {
                        attempts += 1
                        main.postDelayed({ inspect() }, 300)
                        return
                    }
                    finish(true, emptyList(), "未检测到中文系统语音，请在系统设置中下载中文语音包。")
                }
                try {
                    engine = TextToSpeech(context.applicationContext) { status ->
                        main.post {
                            if (finished.get()) return@post
                            if (status != TextToSpeech.SUCCESS) {
                                finish(false, emptyList(), "当前设备系统语音引擎不可用，请在系统设置中开启文字转语音服务。")
                                return@post
                            }
                            inspect()
                        }
                    }
                    main.postDelayed({
                        if (!finished.get()) {
                            finish(false, emptyList(), "系统语音引擎响应超时，请稍后重试。")
                        }
                    }, 6000)
                } catch (_: Throwable) {
                    finish(false, emptyList(), "系统语音引擎初始化失败。")
                }
            }
        }

        private fun parseWav(file: File): TtsAudio {
            val bytes = file.readBytes()
            if (bytes.size < 44 || String(bytes, 0, 4) != "RIFF" || String(bytes, 8, 4) != "WAVE") {
                throw IllegalArgumentException("不是有效的 WAV 文件")
            }
            var offset = 12
            var channels = 1
            var sampleRate = 24000
            var bits = 16
            var dataStart = -1
            var dataSize = 0
            while (offset + 8 <= bytes.size) {
                val id = String(bytes, offset, 4)
                val size = leInt(bytes, offset + 4)
                val body = offset + 8
                if (id == "fmt " && body + 16 <= bytes.size) {
                    val audioFormat = leShort(bytes, body)
                    channels = leShort(bytes, body + 2).coerceAtLeast(1)
                    sampleRate = leInt(bytes, body + 4).coerceAtLeast(8000)
                    bits = leShort(bytes, body + 14).coerceAtLeast(8)
                    if (audioFormat != 1) throw IllegalArgumentException("不支持的 WAV 编码")
                } else if (id == "data") {
                    dataStart = body
                    dataSize = size.coerceAtMost(bytes.size - body)
                    break
                }
                offset = body + size + (size and 1)
            }
            if (dataStart < 0 || dataSize <= 0) throw IllegalArgumentException("WAV 缺少音频数据")
            val bytesPerSample = bits / 8
            if (bytesPerSample <= 0) throw IllegalArgumentException("不支持的采样位宽")
            val frameSize = bytesPerSample * channels
            val frames = dataSize / frameSize
            val samples = FloatArray(frames)
            var pos = dataStart
            for (i in 0 until frames) {
                var sum = 0f
                for (c in 0 until channels) {
                    val value = when (bits) {
                        16 -> leShort(bytes, pos).toShort().toFloat() / 32768f
                        8 -> ((bytes[pos].toInt() and 0xff) - 128) / 128f
                        32 -> leInt(bytes, pos).toFloat() / 2147483648f
                        else -> 0f
                    }
                    sum += value
                    pos += bytesPerSample
                }
                samples[i] = sum / channels
            }
            return TtsAudio(samples, sampleRate)
        }

        private fun leShort(bytes: ByteArray, offset: Int): Int =
            (bytes[offset].toInt() and 0xff) or ((bytes[offset + 1].toInt() and 0xff) shl 8)

        private fun leInt(bytes: ByteArray, offset: Int): Int =
            (bytes[offset].toInt() and 0xff) or
                ((bytes[offset + 1].toInt() and 0xff) shl 8) or
                ((bytes[offset + 2].toInt() and 0xff) shl 16) or
                ((bytes[offset + 3].toInt() and 0xff) shl 24)
    }
}
