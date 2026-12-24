package com.jt.workbench

import android.content.Context
import android.os.Build
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream

/**
 * 端侧离线听书模型（MOSS-TTS-Nano，约 690MB）的共享信息。
 *
 * <p>模型与分词器随 APK 的 `assets/moss/` 一起打包，首次听书时复制到应用私有目录，
 * 之后完全离线可用，不做任何网络下载。</p>
 */
object TtsModel {
    const val MODEL_DIR = "tts/moss-nano"
    const val ASSET_ROOT = "moss"
    const val LEGACY_KOKORO_DIR = "tts/kokoro-multi-lang-v1_0"
    const val LEGACY_MELO_DIR = "tts/vits-melo-tts-zh_en"
    const val SIZE_LABEL = "约 690MB"
    const val DEFAULT_VOICE_INDEX = 2
    const val MIN_VOLUME = 1.0f
    const val MAX_VOLUME = 2.0f

    data class ModelFile(val path: String, val size: Long)

    /** 与 assets/moss/ 下的相对路径一一对应；tokenizer.json 由构建脚本从 tokenizer.model 生成。 */
    val FILES = listOf(
        ModelFile("MOSS-TTS-Nano-100M-ONNX/browser_poc_manifest.json", 503354L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/tokenizer.json", -1L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/tts_browser_onnx_meta.json", 4487L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx", 283305L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx", 291483L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx", 471262L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_global_shared.data", 440813568L),
        ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_local_shared.data", 229678080L),
        ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/codec_browser_onnx_meta.json", 17036L),
        ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx", 681902L),
        ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_shared.data", 44198912L),
    )

    private val VOICES = listOf(
        "Junhao",
        "Zhiming",
        "Weiguo",
        "Xiaoyu",
        "Yuewen",
        "Lingyu",
        "Trump",
        "Ava",
        "Bella",
        "Adam",
        "Nathan",
        "Soyo",
        "Saki",
        "Mortis",
        "Umiri",
        "Mei",
        "Anon",
        "Arisa",
    )

    class ModelAssetsMissingException(message: String) : Exception(message)

    fun abiSupported(): Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    fun modelDir(context: Context): File = File(context.filesDir, MODEL_DIR)

    fun ttsModelDir(context: Context): File = File(modelDir(context), "MOSS-TTS-Nano-100M-ONNX")

    fun tokenizerFile(context: Context): File = File(ttsModelDir(context), "tokenizer.json")

    fun voiceName(index: Int): String = VOICES.getOrElse(index) { VOICES[DEFAULT_VOICE_INDEX] }

    fun voiceIndex(name: String): Int {
        val found = VOICES.indexOfFirst { it.equals(name, ignoreCase = true) }
        return if (found >= 0) found else DEFAULT_VOICE_INDEX
    }

    private fun readyMarker(context: Context): File = File(modelDir(context), ".ready")

    fun installed(context: Context): Boolean {
        val dir = modelDir(context)
        if (!readyMarker(context).isFile) return false
        return FILES.all { entry ->
            val file = File(dir, entry.path)
            file.isFile && (entry.size <= 0L || file.length() == entry.size)
        }
    }

    /**
     * 确保模型已从 APK assets 复制到应用私有目录。
     * 通过 `.ready` 标记与逐文件大小校验，避免中断后留下残缺文件。
     */
    fun ensureInstalled(context: Context) {
        if (installed(context)) return
        val assets = context.assets
        // 先确认打包资源存在，缺资源时不要清掉旧数据
        for (entry in FILES) {
            val assetPath = "$ASSET_ROOT/${entry.path}"
            val exists = try {
                assets.open(assetPath).use { true }
            } catch (_: FileNotFoundException) {
                false
            }
            if (!exists) throw ModelAssetsMissingException("安装包缺少离线语音模型文件：$assetPath")
        }
        val dir = modelDir(context)
        try {
            if (dir.exists()) dir.deleteRecursively()
            if (!dir.exists() && !dir.mkdirs()) error("无法创建模型目录：${dir.absolutePath}")
            val buffer = ByteArray(1024 * 1024)
            for (entry in FILES) {
                val target = File(dir, entry.path)
                target.parentFile?.mkdirs()
                val temp = File(target.absolutePath + ".part")
                assets.open("$ASSET_ROOT/${entry.path}").use { input ->
                    FileOutputStream(temp).use { output ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                        }
                        output.flush()
                    }
                }
                if (entry.size > 0L && temp.length() != entry.size) {
                    temp.delete()
                    error("模型文件大小不符：${entry.path}")
                }
                if (target.exists()) target.delete()
                if (!temp.renameTo(target)) {
                    temp.copyTo(target, overwrite = true)
                    temp.delete()
                }
            }
            val marker = readyMarker(context)
            marker.parentFile?.mkdirs()
            if (!marker.isFile && !marker.createNewFile()) {
                error("无法写入模型标记")
            }
        } catch (t: Throwable) {
            try {
                dir.deleteRecursively()
            } catch (_: Exception) {
            }
            throw t
        }
    }

    /** 旧版听书模型（Kokoro / MeloTTS）已不再使用，启动时清理以释放空间。 */
    fun cleanupLegacy(context: Context) {
        try {
            File(context.filesDir, LEGACY_KOKORO_DIR).deleteRecursively()
            File(context.filesDir, LEGACY_MELO_DIR).deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
