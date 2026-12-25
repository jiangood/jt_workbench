package com.jt.workbench

import java.io.Closeable

/** 端侧离线语音引擎统一接口：按句合成 PCM，返回真实采样率。 */
internal data class TtsAudio(
    val samples: FloatArray,
    val sampleRate: Int,
)

internal interface TtsEngine : Closeable {
    fun synthesize(
        text: String,
        voiceName: String,
        isCancelled: () -> Boolean = { false },
    ): TtsAudio
}

internal class SynthesisCancelledException : RuntimeException("Synthesis cancelled")
