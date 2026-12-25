package com.jt.workbench

import android.content.Context
import android.os.Build
import java.io.File

/**
 * 端侧离线听书模型（Piper VITS zh_CN-xiao_ya-medium INT8（中文女声））的共享信息与下载任务描述。
 *
 * <p>模型不随 APK 打包，首次听书时由独立的模型下载界面从 GitHub Release（含镜像）
 * 下载并逐文件校验 SHA-256 到应用私有目录，之后完全离线可用。</p>
 */
object TtsModel {
    const val TASK_ID = "tts-vits-xiaoya-model"
    const val MODEL_DIR = "tts/vits-piper-zh_CN-xiao_ya-medium"
    const val LEGACY_CHAOWEN_DIR = "tts/vits-piper-zh_CN-chaowen-medium"
    const val LEGACY_MOSS_DIR = "tts/moss-nano"
    const val LEGACY_KOKORO_DIR = "tts/kokoro-multi-lang-v1_0"
    const val LEGACY_MELO_DIR = "tts/vits-melo-tts-zh_en"
    const val SIZE_LABEL = TtsModelMeta.SIZE_LABEL
    const val SAMPLE_RATE = 22050
    const val DEFAULT_VOICE_INDEX = 0
    const val MIN_VOLUME = 1.0f
    const val MAX_VOLUME = 2.0f

    data class ModelFile(
        val path: String,
        val size: Long,
        val sha256: String,
        val assetName: String,
    )

    /** 与模型目录下的相对路径一一对应；由构建脚本生成并写入 TtsModelMeta。 */
    val FILES: List<ModelFile> = TtsModelMeta.FILES

    val TOTAL_SIZE: Long = FILES.sumOf { it.size }

    fun abiSupported(): Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    fun modelDir(context: Context): File = File(context.filesDir, MODEL_DIR)

    fun ttsModelDir(context: Context): File = modelDir(context)

    fun voiceName(index: Int): String = TtsModelMeta.VOICES.getOrElse(index) { TtsModelMeta.VOICES[DEFAULT_VOICE_INDEX] }

    fun voiceIndex(name: String): Int {
        val found = TtsModelMeta.VOICES.indexOfFirst { it.equals(name, ignoreCase = true) }
        return if (found >= 0) found else DEFAULT_VOICE_INDEX
    }

    fun installed(context: Context): Boolean {
        val dir = modelDir(context)
        return FILES.all { entry ->
            val file = File(dir, entry.path)
            file.isFile && file.length() == entry.size
        }
    }

    /** 已落盘/可续传的模型字节数：完整文件按声明大小计，未完成文件按 .part 实际长度计。 */
    fun diskBytes(context: Context): Long {
        val dir = modelDir(context)
        return FILES.sumOf { entry ->
            val target = File(dir, entry.path)
            val part = File(target.path + ".part")
            when {
                target.isFile && target.length() == entry.size -> entry.size
                part.isFile -> part.length().coerceIn(0L, entry.size)
                else -> 0L
            }
        }
    }

    fun remainingBytes(context: Context): Long =
        (TOTAL_SIZE - diskBytes(context)).coerceAtLeast(0L)

    fun urlsFor(entry: ModelFile): List<String> =
        TtsModelMeta.URL_BASES.map { base -> base + entry.assetName }.distinct()

    fun taskSpec(): DownloadTaskSpec = DownloadTaskSpec(
        id = TASK_ID,
        title = "正在下载离线语音模型",
        destDir = MODEL_DIR,
        files = FILES.map { entry ->
            DownloadFileSpec(
                name = entry.path,
                urls = urlsFor(entry),
                size = entry.size,
                sha256 = entry.sha256,
            )
        },
        completionTitle = "离线语音模型已就绪",
        completionText = "下载完成，后续听书可完全离线使用",
        failureTitle = "离线语音模型下载失败",
        cleanDestination = true,
    )

    /** 旧版听书模型（MOSS / Kokoro / MeloTTS / 男声超文）已不再使用，启动时清理以释放空间。 */
    fun cleanupLegacy(context: Context) {
        try {
            File(context.filesDir, LEGACY_MOSS_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_KOKORO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_MELO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_CHAOWEN_DIR).deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
