package com.jt.workbench

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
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
        val voices = try {
            val all = target.voices?.toList().orEmpty()
            fullChineseVoices(all)
        } catch (_: Throwable) {
            emptyList()
        }
        val chosen = pickVoice(voices, preferredVoiceName)
        if (chosen == null) {
            errorCode = "no-voice"
            return
        }
        try {
            target.language = Locale.SIMPLIFIED_CHINESE
            target.voice = chosen
            target.setSpeechRate(1.0f)
            target.setPitch(1.0f)
        } catch (_: Throwable) {
            errorCode = "no-voice"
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
        fun fullChineseVoices(voices: Collection<Voice>): List<Voice> {
            return voices.filter { voice ->
                val language = try {
                    voice.locale?.language
                } catch (_: Throwable) {
                    null
                }
                !language.isNullOrBlank() && language.startsWith("zh", ignoreCase = true)
            }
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
                fun finish(available: Boolean, voices: List<SystemVoiceInfo>, message: String) {
                    if (!finished.compareAndSet(false, true)) return
                    try {
                        engine?.shutdown()
                    } catch (_: Throwable) {
                    }
                    onResult(available, voices, message)
                }
                try {
                    engine = TextToSpeech(context.applicationContext) { status ->
                        main.post {
                            if (finished.get()) return@post
                            if (status != TextToSpeech.SUCCESS) {
                                finish(false, emptyList(), "当前设备系统语音引擎不可用，请在系统设置中开启文字转语音服务。")
                                return@post
                            }
                            val all = try {
                                engine?.voices?.toList().orEmpty().let { fullChineseVoices(it) }
                            } catch (_: Throwable) {
                                emptyList()
                            }
                            val voices = all.mapNotNull { voice ->
                                val name = voice.name.orEmpty()
                                if (name.isBlank()) return@mapNotNull null
                                val locale = try {
                                    voice.locale
                                } catch (_: Throwable) {
                                    null
                                }
                                val local = !voice.isNetworkConnectionRequired
                                SystemVoiceInfo(
                                    id = name,
                                    label = labelOf(voice),
                                    hint = if (local) "中文语音 · 离线" else "中文语音 · 在线",
                                    lang = locale?.toLanguageTag().orEmpty(),
                                    local = local,
                                )
                            }.sortedWith(compareBy({ !it.local }, { it.label }))
                            if (voices.isEmpty()) {
                                finish(true, emptyList(), "未检测到中文系统语音，请在系统设置中下载中文语音包。")
                            } else {
                                finish(true, voices, "")
                            }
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
