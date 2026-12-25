package com.jt.workbench

import com.k2fsa.sherpa.onnx.GeneratedAudio
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import java.io.File
import java.util.Locale

/**
 * 端侧离线语音 Kokoro 多语言多音色模型（sherpa-onnx，中文+英文）。
 *
 * <p>模型为 24kHz，多说话人；每个音色对应一个说话人编号（sid）。当前调用方式不依赖
 * espeak-ng 数据目录，因此启动时读取自带中英词典，对词典未收录的英文词/缩写按字母展开，
 * 避免被模型前端静默跳过。</p>
 */
class KokoroTtsEngine(
    modelDir: File,
    modelFile: String,
    private val cpuThreads: Int = 4,
) : TtsEngine {
    private val tts: OfflineTts
    private val lexiconWords: Set<String>

    init {
        lexiconWords = loadLexicon(modelDir)
        val lexicons = listOf("lexicon-us-en.txt", "lexicon-zh.txt")
            .joinToString(",") { File(modelDir, it).absolutePath }
        val config = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                kokoro = OfflineTtsKokoroModelConfig(
                    model = File(modelDir, modelFile).absolutePath,
                    voices = File(modelDir, "voices.bin").absolutePath,
                    tokens = File(modelDir, "tokens.txt").absolutePath,
                    lexicon = lexicons,
                ),
                numThreads = cpuThreads.coerceAtLeast(1),
                debug = false,
                provider = "cpu",
            ),
            ruleFsts = listOf("date-zh.fst", "number-zh.fst", "phone-zh.fst")
                .joinToString(",") { File(modelDir, it).absolutePath },
            maxNumSentences = 1,
            silenceScale = 0.2f,
        )
        tts = OfflineTts(config = config)
    }

    override fun synthesize(
        text: String,
        speakerId: Int,
        isCancelled: () -> Boolean,
    ): GeneratedAudio {
        if (isCancelled()) throw SynthesisCancelledException()
        val prepared = KokoroTextNormalizer.normalize(text, lexiconWords)
        val audio = tts.generate(prepared, sid = speakerId.coerceAtLeast(0), speed = 1.0f)
        if (isCancelled()) throw SynthesisCancelledException()
        return audio
    }

    override fun close() {
        try {
            tts.release()
        } catch (_: Exception) {
        }
    }

    private fun loadLexicon(modelDir: File): Set<String> {
        val words = HashSet<String>()
        for (name in listOf("lexicon-us-en.txt", "lexicon-zh.txt")) {
            val file = File(modelDir, name)
            if (!file.isFile) continue
            try {
                file.forEachLine { line ->
                    val word = line.substringBefore(' ').trim()
                    if (word.isNotEmpty()) words.add(word.lowercase(Locale.ROOT))
                }
            } catch (_: Exception) {
            }
        }
        return words
    }
}

/**
 * Kokoro 词典前端的兜底清理：中文与已知英文直接交给模型；全大写缩写或词典未收录的
 * 英文词按字母展开（如 VCD -> v c d），由模型按英文音名读出，避免整词被丢弃。
 */
internal object KokoroTextNormalizer {
    private val LATIN_TOKEN = Regex("[A-Za-z]+(?:['’-][A-Za-z]+)*")

    fun normalize(text: String, lexicon: Set<String>): String {
        if (text.none { it in 'A'..'Z' || it in 'a'..'z' }) return text
        return LATIN_TOKEN.replace(text) { match ->
            val token = match.value
            val key = token.lowercase(Locale.ROOT).replace('’', '\'')
            val acronym = token.length >= 2 && token.all { it in 'A'..'Z' }
            if (!acronym && key in lexicon) token else spellToken(token)
        }
    }

    private fun spellToken(token: String): String =
        token.split('-').joinToString("-") { part ->
            part.split('\'').joinToString("'") { segment ->
                segment.map { it.lowercaseChar() }.joinToString(" ")
            }
        }
}
