package com.jt.workbench

import android.content.Context
import android.os.Build
import java.io.File

/**
 * 端侧离线听书模型（MeloTTS 轻量模型 + Kokoro 多音色模型，sherpa-onnx）的共享信息与下载任务描述。
 *
 * <p>模型不随 APK 打包，首次使用某音色时由独立模型下载界面从 GitHub Release（含镜像）
 * 下载并逐文件校验 SHA-256 到应用私有目录，之后完全离线可用。</p>
 */
object TtsModel {
    const val LEGACY_MOSS_DIR = "tts/moss-nano"
    const val LEGACY_KOKORO_DIR = "tts/kokoro-multi-lang-v1_0"
    const val LEGACY_PIPER_XIAOYA_DIR = "tts/vits-piper-zh_CN-xiao_ya-medium"
    const val LEGACY_PIPER_CHAOWEN_DIR = "tts/vits-piper-zh_CN-chaowen-medium"
    const val SAMPLE_RATE = 44100
    const val DEFAULT_VOICE_INDEX = 0
    const val MIN_VOLUME = 1.0f
    const val MAX_VOLUME = 2.0f

    data class ModelFile(
        val path: String,
        val size: Long,
        val sha256: String,
        val assetName: String,
    )

    /** 单个可选音色：引擎类型、说话人编号、模型清单与下载地址；由构建脚本生成并写入 TtsModelMeta。 */
    data class Voice(
        val id: String,
        val label: String,
        val taskId: String,
        val engine: String,
        val speakerId: Int,
        val modelDir: String,
        val modelFile: String,
        val sizeLabel: String,
        val urlBases: List<String>,
        val files: List<ModelFile>,
    ) {
        val totalSize: Long get() = files.sumOf { it.size }

        fun modelDir(context: Context): File = File(context.filesDir, modelDir)

        fun installed(context: Context): Boolean {
            val dir = modelDir(context)
            return files.all { entry ->
                val file = File(dir, entry.path)
                file.isFile && file.length() == entry.size
            }
        }

        /** 已落盘/可续传的模型字节数：完整文件按声明大小计，未完成文件按 .part 实际长度计。 */
        fun diskBytes(context: Context): Long {
            val dir = modelDir(context)
            return files.sumOf { entry ->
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
            (totalSize - diskBytes(context)).coerceAtLeast(0L)

        fun urlsFor(entry: ModelFile): List<String> =
            urlBases.map { base -> base + entry.assetName }.distinct()

        fun taskSpec(): DownloadTaskSpec = DownloadTaskSpec(
            id = taskId,
            title = "正在下载离线语音模型（$label）",
            destDir = modelDir,
            files = files.map { entry ->
                DownloadFileSpec(
                    name = entry.path,
                    urls = urlsFor(entry),
                    size = entry.size,
                    sha256 = entry.sha256,
                )
            },
            completionTitle = "离线语音模型已就绪",
            completionText = "「$label」下载完成，后续听书可完全离线使用",
            failureTitle = "离线语音模型下载失败",
            cleanDestination = true,
        )
    }

    /** 可选音色列表，顺序即端侧说话的 sid 索引 */
    val VOICES: List<Voice> get() = TtsModelMeta.VOICES

    fun abiSupported(): Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    fun normalizeVoice(index: Int): Int =
        if (index in VOICES.indices) index else DEFAULT_VOICE_INDEX

    fun voice(index: Int): Voice = VOICES[normalizeVoice(index)]

    fun voiceName(index: Int): String = voice(index).id

    fun cleanupLegacy(context: Context) {
        // 旧版听书模型（MOSS / Kokoro v1.0 / Piper 音色）已不再使用，启动时清理以释放空间；
        // 当前 MeloTTS 与 Kokoro v1.1 模型目录保留。
        try {
            File(context.filesDir, LEGACY_MOSS_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_KOKORO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_PIPER_XIAOYA_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_PIPER_CHAOWEN_DIR).deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
