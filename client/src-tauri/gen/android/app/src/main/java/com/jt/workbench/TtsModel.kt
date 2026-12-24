package com.jt.workbench

import android.content.Context
import android.os.Build
import java.io.File

/**
 * 离线听书模型（Kokoro 中英双语，约 360MB）的共享信息。
 *
 * <p>TtsService 用这些信息校验/加载模型；TtsServicePlugin 用它向独立的模型下载界面
 * 汇报状态并提交下载任务。</p>
 */
object TtsModel {
    const val TASK_ID = "tts-kokoro-model"
    const val MODEL_DIR = "tts/kokoro-multi-lang-v1_0"
    const val LEGACY_MODEL_DIR = "tts/vits-melo-tts-zh_en"
    const val MODEL_REVISION = "f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b"
    const val SIZE_LABEL = "约 360MB"
    const val DEFAULT_VOICE_ID = 47
    const val MIN_VOLUME = 1.0f
    const val MAX_VOLUME = 2.0f

    data class ModelFile(val name: String, val size: Long, val sha256: String)

    val FILES = listOf(
        ModelFile("model.onnx", 325560556L, "b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11"),
        ModelFile("voices.bin", 28200960L, "1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29"),
        ModelFile("tokens.txt", 687L, "6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425"),
        ModelFile("lexicon-us-en.txt", 5956885L, "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14"),
        ModelFile("lexicon-zh.txt", 2365182L, "902bc2d20ac7c449c5ecbbbb23c89d12119c03ed5b8ed27f114f0260c9e35229"),
        ModelFile("date-zh.fst", 59154L, "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"),
        ModelFile("number-zh.fst", 64482L, "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"),
        ModelFile("phone-zh.fst", 88630L, "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"),
    )

    val BASES = listOf(
        "https://hf-mirror.com/csukuangfj/kokoro-multi-lang-v1_0/resolve/$MODEL_REVISION/",
        "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0/resolve/$MODEL_REVISION/",
    )

    val TOTAL_SIZE: Long = FILES.sumOf { it.size }

    fun abiSupported(): Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    fun modelDir(context: Context): File = File(context.filesDir, MODEL_DIR)

    fun installed(context: Context): Boolean = installed(modelDir(context))

    fun installed(dir: File): Boolean = FILES.all { entry ->
        val file = File(dir, entry.name)
        file.isFile && file.length() == entry.size
    }

    /** 已落盘/可续传的模型字节数：完整文件按声明大小计，未完成文件按 .part 实际长度计。 */
    fun diskBytes(context: Context): Long {
        val dir = modelDir(context)
        return FILES.sumOf { entry ->
            val target = File(dir, entry.name)
            val part = File(dir, entry.name + ".part")
            when {
                target.isFile && target.length() == entry.size -> entry.size
                part.isFile -> part.length().coerceIn(0L, entry.size)
                else -> 0L
            }
        }
    }

    fun remainingBytes(context: Context): Long =
        (TOTAL_SIZE - diskBytes(context)).coerceAtLeast(0L)

    fun taskSpec(): DownloadTaskSpec = DownloadTaskSpec(
        id = TASK_ID,
        title = "正在下载离线语音模型",
        destDir = MODEL_DIR,
        files = FILES.map { entry ->
            DownloadFileSpec(
                name = entry.name,
                urls = BASES.map { base -> base + entry.name },
                size = entry.size,
                sha256 = entry.sha256,
            )
        },
        completionTitle = "离线语音模型已就绪",
        completionText = "下次听书将使用离线语音，无须重新下载",
        failureTitle = "离线语音模型下载失败",
        cleanDestination = true,
    )

    fun cleanupLegacy(context: Context) {
        try {
            File(context.filesDir, LEGACY_MODEL_DIR).deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
