package com.jt.workbench

import android.content.Context
import android.os.Build
import java.io.File
import java.util.Locale

/**
 * 端侧离线听书模型（MOSS-TTS-Nano INT8）的共享信息与下载任务描述。
 *
 * <p>模型不随 APK 打包，首次听书时由独立的模型下载界面从 GitHub Release（含镜像）
 * 下载并逐文件校验 SHA-256 到应用私有目录，之后完全离线可用。模型包由所有音色共用，
 * 切换音色不需要重复下载。</p>
 */
object TtsModel {
    const val TASK_ID = "tts-moss-nano-model"
    const val MODEL_DIR = "tts/moss-nano"
    const val LEGACY_KOKORO_DIR = "tts/kokoro-multi-lang-v1_0"
    const val LEGACY_KOKORO_V1_1_DIR = "tts/kokoro-multi-lang-v1_1"
    const val LEGACY_MELO_DIR = "tts/vits-melo-tts-zh_en"
    const val LEGACY_PIPER_XIAOYA_DIR = "tts/vits-piper-zh_CN-xiao_ya-medium"
    const val LEGACY_PIPER_CHAOWEN_DIR = "tts/vits-piper-zh_CN-chaowen-medium"
    const val SAMPLE_RATE = 48000
    const val DEFAULT_VOICE_INDEX = 2
    const val MIN_VOLUME = 1.0f
    const val MAX_VOLUME = 2.0f

    data class ModelFile(
        val path: String,
        val size: Long,
        val sha256: String,
        val assetName: String,
    )

    /** 单个可选音色：共用 MOSS 模型包，speakerId 对应模型 manifest 的音色顺序。 */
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
            title = "正在下载离线语音模型",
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
            completionText = "下载完成，后续听书可完全离线使用",
            failureTitle = "离线语音模型下载失败",
            cleanDestination = true,
        )
    }

    /** 与模型目录下的相对路径一一对应；由构建脚本量化后生成并写入 TtsModelMeta。 */
    val FILES: List<ModelFile> = TtsModelMeta.FILES

    val TOTAL_SIZE: Long = FILES.sumOf { it.size }

    private val VOICE_LABELS = listOf(
        "中文男声 · 俊豪",
        "京味闲聊 · 志明",
        "说书 · 卫国",
        "女声 · 小雨",
        "女声 · 月雯",
        "深夜电台 · 灵语",
    )

    /** 前端展示的音色列表，顺序对应 TtsModelMeta.VOICES 中的索引；所有音色共用同一模型包。 */
    val VOICES: List<Voice> = VOICE_LABELS.mapIndexed { index, label ->
        Voice(
            id = TtsModelMeta.VOICES.getOrElse(index) { "voice$index" }.lowercase(Locale.ROOT),
            label = label,
            taskId = TASK_ID,
            engine = "moss",
            speakerId = index,
            modelDir = MODEL_DIR,
            modelFile = "MOSS-TTS-Nano-100M-ONNX",
            sizeLabel = TtsModelMeta.SIZE_LABEL,
            urlBases = TtsModelMeta.URL_BASES,
            files = FILES,
        )
    }

    fun abiSupported(): Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    fun normalizeVoice(index: Int): Int =
        if (index in VOICES.indices) index else DEFAULT_VOICE_INDEX

    fun voice(index: Int): Voice = VOICES[normalizeVoice(index)]

    fun voiceName(index: Int): String =
        TtsModelMeta.VOICES.getOrElse(index) { TtsModelMeta.VOICES[DEFAULT_VOICE_INDEX] }

    fun voiceIndex(name: String): Int {
        val found = TtsModelMeta.VOICES.indexOfFirst { it.equals(name, ignoreCase = true) }
        return if (found >= 0) found else DEFAULT_VOICE_INDEX
    }

    fun modelDir(context: Context): File = File(context.filesDir, MODEL_DIR)

    fun ttsModelDir(context: Context): File = File(modelDir(context), "MOSS-TTS-Nano-100M-ONNX")

    fun tokenizerFile(context: Context): File = File(ttsModelDir(context), "tokenizer.json")

    fun installed(context: Context): Boolean {
        val dir = modelDir(context)
        return FILES.all { entry ->
            val file = File(dir, entry.path)
            file.isFile && file.length() == entry.size
        }
    }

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

    /**
     * MOSS 自回归解码的 CPU 线程数：限制在 3 线程以内，避免 6/8 核全开导致手机持续发烫；
     * 降低并行核数以压低 CPU 峰值功耗，配合播放缓冲仍可连续朗读。
     */
    fun mossThreadCount(): Int =
        minOf(3, Runtime.getRuntime().availableProcessors().coerceAtLeast(2))

    /** 旧版听书模型（MeloTTS / Kokoro / Piper 音色）已不再使用，启动时清理以释放空间。 */
    fun cleanupLegacy(context: Context) {
        try {
            File(context.filesDir, LEGACY_KOKORO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_KOKORO_V1_1_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_MELO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_PIPER_XIAOYA_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_PIPER_CHAOWEN_DIR).deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
