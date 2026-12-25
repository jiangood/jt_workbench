package com.jt.workbench

import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import java.io.Closeable
import java.io.File

/**
 * 端侧离线语音 Piper VITS（zh_CN-xiao_ya-medium INT8）推理。
 *
 * <p>使用 sherpa-onnx 运行 VITS 非自回归模型，单音色、22.05kHz 输出，
 * CPU 推理耗时远低于自回归大模型，适合手机长时间听书。</p>
 */
class VitsTtsEngine(
    modelDir: File,
    private val cpuThreads: Int = 2,
) : Closeable {
    private val tts: OfflineTts

    init {
        val config = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                vits = OfflineTtsVitsModelConfig(
                    model = File(modelDir, MODEL_FILE).absolutePath,
                    lexicon = File(modelDir, "lexicon.txt").absolutePath,
                    tokens = File(modelDir, "tokens.txt").absolutePath,
                ),
                numThreads = cpuThreads.coerceAtLeast(1),
                debug = false,
                provider = "cpu",
            ),
            ruleFsts = listOf("date.fst", "number.fst", "phone.fst")
                .joinToString(",") { File(modelDir, it).absolutePath },
            maxNumSentences = 1,
            silenceScale = 0.2f,
        )
        tts = OfflineTts(config = config)
    }

    /**
     * 合成一段文本，返回 22.05kHz 单声道 PCM。
     * 当前模型为单说话人，[voiceName] 参数保留用于接口兼容。
     *
     * <p>文本不含可发音内容（如纯英文/符号/表情）时，底层可能正常返回空数组，
     * 由调用方跳过该句，而不是当作引擎失败中断整段朗读。</p>
     */
    fun synthesize(
        text: String,
        voiceName: String,
        isCancelled: () -> Boolean = { false },
    ): FloatArray {
        checkCancelled(isCancelled)
        val audio = tts.generate(text, sid = 0, speed = 1.0f)
        checkCancelled(isCancelled)
        return audio.samples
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

    companion object {
        private const val MODEL_FILE = "zh_CN-xiao_ya-medium.onnx"
    }
}

internal class SynthesisCancelledException : RuntimeException("Synthesis cancelled")
