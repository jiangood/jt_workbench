package com.jt.workbench

import com.k2fsa.sherpa.onnx.GeneratedAudio
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import java.io.Closeable
import java.io.File

/** 端侧离线语音引擎统一接口：按句合成 PCM，返回真实采样率。 */
internal interface TtsEngine : Closeable {
    fun synthesize(
        text: String,
        speakerId: Int,
        isCancelled: () -> Boolean = { false },
    ): GeneratedAudio
}

/**
 * 端侧离线语音 MeloTTS 中英双语 VITS（sherpa-onnx）推理。
 *
 * <p>使用 sherpa-onnx 运行 VITS 非自回归模型，44.1kHz 输出，中文与英文混合文本
 * （含英文单词/缩写）由模型自带词典与规则 FST 直接前端处理，适合手机长时间听书。</p>
 */
class VitsTtsEngine(
    modelDir: File,
    modelFile: String,
    private val cpuThreads: Int = 4,
) : TtsEngine {
    private val tts: OfflineTts

    init {
        val config = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                vits = OfflineTtsVitsModelConfig(
                    model = File(modelDir, modelFile).absolutePath,
                    lexicon = File(modelDir, "lexicon.txt").absolutePath,
                    tokens = File(modelDir, "tokens.txt").absolutePath,
                ),
                numThreads = cpuThreads.coerceAtLeast(1),
                debug = false,
                provider = "cpu",
            ),
            ruleFsts = listOf("date.fst", "number.fst", "phone.fst", "new_heteronym.fst")
                .joinToString(",") { File(modelDir, it).absolutePath },
            maxNumSentences = 1,
            silenceScale = 0.2f,
        )
        tts = OfflineTts(config = config)
    }

    /**
     * 合成一段文本，返回音频与真实采样率。
     *
     * <p>文本不含可发音内容（如纯符号/表情）时，底层可能正常返回空数组，
     * 由调用方跳过该句，而不是当作引擎失败中断整段朗读。</p>
     */
    override fun synthesize(
        text: String,
        speakerId: Int,
        isCancelled: () -> Boolean,
    ): GeneratedAudio {
        checkCancelled(isCancelled)
        // 当前 MeloTTS 模型为单说话人，忽略 speakerId
        val audio = tts.generate(text, sid = 0, speed = 1.0f)
        checkCancelled(isCancelled)
        return audio
    }

    override fun close() {
        try {
            tts.release()
        } catch (_: Exception) {
        }
    }

    private fun checkCancelled(isCancelled: () -> Boolean) {
        if (isCancelled()) throw SynthesisCancelledException()
    }
}

internal class SynthesisCancelledException : RuntimeException("Synthesis cancelled")
