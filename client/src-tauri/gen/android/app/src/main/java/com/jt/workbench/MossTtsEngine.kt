package com.jt.workbench

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OnnxTensorLike
import ai.onnxruntime.OnnxValue
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File
import java.nio.FloatBuffer
import java.nio.IntBuffer
import java.util.Random
import kotlin.math.min
import org.json.JSONArray
import org.json.JSONObject

/**
 * 端侧离线语音 MOSS-TTS-Nano（OpenMOSS，Apache-2.0）ONNX Runtime 推理。
 *
 * <p>移植自官方 `examples/android_onnx_runtime` 的最小推理示例，并按听书场景补齐：
 * 文本 SentencePiece 分词、按 token 预算切段、内置参考音频音色（prompt_audio_codes）、
 * 多段 PCM 拼接。模型与分词器由下载界面提前安装到应用私有目录，朗读时完全离线。</p>
 */
internal class MossTtsEngine(
    modelRoot: File,
    tokenizerFile: File,
    private val cpuThreads: Int = 4,
) : TtsEngine {
    private val env: OrtEnvironment = OrtEnvironment.getEnvironment()
    private val manifestDir: File = modelRoot
    private val manifestPath = File(manifestDir, "browser_poc_manifest.json")
    private val manifest = ModelManifest.fromJson(readJson(manifestPath))
    private val ttsMetaPath = resolveRelative(manifest.modelFiles.ttsMeta)
    private val codecMetaPath = resolveRelative(manifest.modelFiles.codecMeta)
    private val ttsMeta = TtsMeta.fromJson(readJson(ttsMetaPath))
    private val codecMeta = CodecMeta.fromJson(readJson(codecMetaPath))
    private val ttsDir = ttsMetaPath.parentFile ?: manifestDir
    private val codecDir = codecMetaPath.parentFile ?: manifestDir
    private val tokenizer = MossTokenizer.load(tokenizerFile)
    private val sessionOptions = OrtSession.SessionOptions().apply {
        setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
        setIntraOpNumThreads(cpuThreads.coerceAtLeast(1))
        setInterOpNumThreads(1)
    }
    private val prefillSession = createSession(File(ttsDir, ttsMeta.files.prefill))
    private val decodeSession = createSession(File(ttsDir, ttsMeta.files.decodeStep))
    private val localFixedFrameSession = createSession(File(ttsDir, ttsMeta.files.localFixedSampledFrame))
    private val codecDecodeSession = createSession(File(codecDir, codecMeta.files.decodeFull))

    /**
     * 合成一段（可含多句）文本，返回 48kHz 单声道 PCM。
     * 文本会按分词后的 token 数自动切段（每段 ≤ [MAX_TOKENS_PER_CHUNK]）并拼接。
     */
    override fun synthesize(
        text: String,
        voiceName: String,
        isCancelled: () -> Boolean,
    ): TtsAudio {
        checkCancelled(isCancelled)
        val sampleRate = codecMeta.codecConfig.sampleRate
        val prepared = prepareText(text)
        if (prepared.isBlank()) return TtsAudio(FloatArray(0), sampleRate)
        val voice = selectVoice(voiceName)
        val tokenChunks = splitTextByTokenBudget(prepared, MAX_TOKENS_PER_CHUNK)
        val allChunks = ArrayList<FloatArray>()
        var total = 0
        val pauseSamples = (sampleRate * INTER_CHUNK_PAUSE_SECONDS).toInt()
        val random = Random(SEED)
        for ((index, tokenIds) in tokenChunks.withIndex()) {
            checkCancelled(isCancelled)
            if (tokenIds.isEmpty()) continue
            val pcm = synthesizeTokens(tokenIds, voice, random, isCancelled)
            if (pcm.isEmpty()) continue
            allChunks.add(pcm)
            total += pcm.size
            if (index < tokenChunks.size - 1 && pauseSamples > 0) {
                allChunks.add(FloatArray(pauseSamples))
                total += pauseSamples
            }
        }
        checkCancelled(isCancelled)
        if (total <= 0) return TtsAudio(FloatArray(0), sampleRate)
        val merged = FloatArray(total)
        var offset = 0
        for (chunk in allChunks) {
            System.arraycopy(chunk, 0, merged, offset, chunk.size)
            offset += chunk.size
        }
        return TtsAudio(merged, sampleRate)
    }

    override fun close() {
        closeQuietly {
            codecDecodeSession.close()
            localFixedFrameSession.close()
            decodeSession.close()
            prefillSession.close()
            sessionOptions.close()
        }
    }

    private fun synthesizeTokens(
        textTokenIds: IntArray,
        voice: BuiltinVoice,
        random: Random,
        isCancelled: () -> Boolean,
    ): FloatArray {
        checkCancelled(isCancelled)
        val inputRows = buildInputRows(textTokenIds, voice)
        checkCancelled(isCancelled)
        val prefillResult = runPrefill(inputRows)
        val audioTokens = runDecode(prefillResult, manifest.generationDefaults.maxNewFrames, random, isCancelled)
        checkCancelled(isCancelled)
        val pcm = decodeAudioTokens(audioTokens)
        checkCancelled(isCancelled)
        return pcm
    }

    /** 合成中途放弃时抛出，调用方静默丢弃结果，避免旧音色继续占用单线程推理队列 */
    private fun checkCancelled(isCancelled: () -> Boolean) {
        if (isCancelled()) throw SynthesisCancelledException()
    }

    private fun resolveRelative(relativePath: String): File {
        val direct = File(manifestDir, relativePath).canonicalFile
        if (direct.exists()) return direct
        val alias = relativePath
            .replace("MOSS-TTS-Nano-ONNX-CPU", "MOSS-TTS-Nano-100M-ONNX")
            .replace("MOSS-Audio-Tokenizer-Nano-ONNX-CPU", "MOSS-Audio-Tokenizer-Nano-ONNX")
        return File(manifestDir, alias).canonicalFile
    }

    private fun createSession(modelFile: File): OrtSession {
        require(modelFile.isFile) { "Missing ONNX file: ${modelFile.absolutePath}" }
        return env.createSession(modelFile.absolutePath, sessionOptions)
    }

    private fun buildInputRows(textTokenIds: IntArray, voice: BuiltinVoice): InputRows {
        val cfg = manifest.ttsConfig
        val rowWidth = cfg.nVq + 1
        val prefixTokens = manifest.promptTemplates.userPromptPrefixTokenIds + cfg.audioStartTokenId
        val suffixTokens = intArrayOf(cfg.audioEndTokenId) +
            manifest.promptTemplates.userPromptAfterReferenceTokenIds +
            textTokenIds +
            manifest.promptTemplates.assistantPromptPrefixTokenIds +
            intArrayOf(cfg.audioStartTokenId)
        val rows = ArrayList<IntArray>()
        rows += buildTextRows(prefixTokens, cfg, rowWidth)
        rows += buildAudioRows(voice.promptAudioCodes, cfg, rowWidth)
        rows += buildTextRows(suffixTokens, cfg, rowWidth)
        return InputRows(rows.toTypedArray(), IntArray(rows.size) { 1 })
    }

    private fun buildTextRows(tokens: IntArray, cfg: TtsConfig, rowWidth: Int): List<IntArray> {
        return tokens.map { token ->
            IntArray(rowWidth) { index -> if (index == 0) token else cfg.audioPadTokenId }
        }
    }

    private fun buildAudioRows(audioCodes: List<IntArray>, cfg: TtsConfig, rowWidth: Int): List<IntArray> {
        return audioCodes.map { codeRow ->
            IntArray(rowWidth) { index ->
                when {
                    index == 0 -> cfg.audioUserSlotTokenId
                    index - 1 < min(codeRow.size, cfg.nVq) -> codeRow[index - 1]
                    else -> cfg.audioPadTokenId
                }
            }
        }
    }

    private fun selectVoice(voiceName: String): BuiltinVoice {
        return manifest.builtinVoices.firstOrNull {
            it.voice.equals(voiceName, ignoreCase = true) && it.promptAudioCodes.isNotEmpty()
        } ?: manifest.builtinVoices.firstOrNull { it.promptAudioCodes.isNotEmpty() }
        ?: error("Model manifest has no builtin voices")
    }

    private fun runPrefill(inputRows: InputRows): PrefillResult {
        val seqLen = inputRows.inputIds.size
        val rowWidth = inputRows.inputIds[0].size
        val inputIdsFlat = IntArray(seqLen * rowWidth)
        var offset = 0
        for (row in inputRows.inputIds) {
            for (value in row) inputIdsFlat[offset++] = value
        }
        OnnxTensor.createTensor(
            env,
            IntBuffer.wrap(inputIdsFlat),
            longArrayOf(1, seqLen.toLong(), rowWidth.toLong()),
        ).use { inputIdsTensor ->
            OnnxTensor.createTensor(
                env,
                IntBuffer.wrap(inputRows.attentionMask),
                longArrayOf(1, seqLen.toLong()),
            ).use { maskTensor ->
                val outputs = prefillSession.run(
                    mapOf(
                        "input_ids" to inputIdsTensor,
                        "attention_mask" to maskTensor,
                    ),
                )
                return PrefillResult(
                    globalHidden = extractLastHiddenTensor(outputs.requiredTensor("global_hidden")),
                    pastValidLengths = seqLen,
                    pastResult = outputs,
                )
            }
        }
    }

    private fun runDecode(
        prefillResult: PrefillResult,
        maxFrames: Int,
        random: Random,
        isCancelled: () -> Boolean,
    ): List<IntArray> {
        val cfg = manifest.ttsConfig
        val audioTokens = ArrayList<IntArray>()
        val rowWidth = cfg.nVq + 1
        val cappedMaxFrames = maxFrames.coerceAtMost(manifest.generationDefaults.maxNewFrames)
        val previousTokenSets = Array(cfg.nVq) { HashSet<Int>() }
        val decodePastInputNames = ttsMeta.onnx.decodeInputNames.drop(2)
        val decodePresentOutputNames = ttsMeta.onnx.decodeOutputNames.drop(1)
        var pastValidLengths = prefillResult.pastValidLengths
        var globalHidden = prefillResult.globalHidden
        var pastResult: OrtSession.Result? = prefillResult.pastResult

        try {
            for (step in 0 until cappedMaxFrames) {
                // 每个音频帧之间检查取消标记：切音色/跳句后能立刻中断旧推理
                checkCancelled(isCancelled)
                val frameResult = runLocalFixedSampledFrame(globalHidden, previousTokenSets, random)
                if (!frameResult.shouldContinue) break
                val audioRow = IntArray(rowWidth) { index ->
                    if (index == 0) cfg.audioAssistantSlotTokenId else cfg.audioPadTokenId
                }
                for (quantizer in 0 until cfg.nVq) {
                    val token = frameResult.frame[quantizer]
                    audioRow[quantizer + 1] = token
                    previousTokenSets[quantizer].add(token)
                }
                audioTokens += frameResult.frame
                OnnxTensor.createTensor(
                    env,
                    IntBuffer.wrap(audioRow),
                    longArrayOf(1, 1, rowWidth.toLong()),
                ).use { inputTensor ->
                    OnnxTensor.createTensor(
                        env,
                        IntBuffer.wrap(intArrayOf(pastValidLengths)),
                        longArrayOf(1),
                    ).use { pastTensor ->
                        val feeds = linkedMapOf<String, OnnxTensorLike>(
                            "input_ids" to inputTensor,
                            "past_valid_lengths" to pastTensor,
                        )
                        val previousPastResult = pastResult ?: error("Missing decode KV cache")
                        for (index in decodePastInputNames.indices) {
                            feeds[decodePastInputNames[index]] =
                                previousPastResult.requiredTensor(decodePresentOutputNames[index])
                        }
                        val outputs = decodeSession.run(feeds)
                        val nextGlobalHidden = extractLastHiddenTensor(outputs.requiredTensor("global_hidden"))
                        globalHidden.close()
                        previousPastResult.close()
                        pastResult = outputs
                        globalHidden = nextGlobalHidden
                        pastValidLengths += 1
                    }
                }
            }
        } finally {
            globalHidden.close()
            pastResult?.close()
        }
        return audioTokens
    }

    private fun runLocalFixedSampledFrame(
        globalHidden: OnnxTensor,
        previousTokenSets: Array<HashSet<Int>>,
        random: Random,
    ): LocalFrameResult {
        val cfg = manifest.ttsConfig
        val audioCodebookSize = cfg.audioCodebookSizes.firstOrNull() ?: 1024
        val seenMask = IntArray(cfg.nVq * audioCodebookSize)
        for (channelIndex in previousTokenSets.indices) {
            val channelOffset = channelIndex * audioCodebookSize
            for (tokenId in previousTokenSets[channelIndex]) {
                if (tokenId in 0 until audioCodebookSize) {
                    seenMask[channelOffset + tokenId] = 1
                }
            }
        }
        val assistantRandom = floatArrayOf(random.nextDouble().coerceIn(1e-6, 1.0 - 1e-6).toFloat())
        val audioRandom = FloatArray(cfg.nVq) {
            random.nextDouble().coerceIn(1e-6, 1.0 - 1e-6).toFloat()
        }
        OnnxTensor.createTensor(
            env,
            IntBuffer.wrap(seenMask),
            longArrayOf(1, cfg.nVq.toLong(), audioCodebookSize.toLong()),
        ).use { seenTensor ->
            OnnxTensor.createTensor(env, FloatBuffer.wrap(assistantRandom), longArrayOf(1)).use { assistantTensor ->
                OnnxTensor.createTensor(
                    env,
                    FloatBuffer.wrap(audioRandom),
                    longArrayOf(1, cfg.nVq.toLong()),
                ).use { audioTensor ->
                    val outputs = localFixedFrameSession.run(
                        mapOf(
                            "global_hidden" to globalHidden,
                            "repetition_seen_mask" to seenTensor,
                            "assistant_random_u" to assistantTensor,
                            "audio_random_u" to audioTensor,
                        ),
                    )
                    outputs.use {
                        return LocalFrameResult(
                            shouldContinue = it.requiredTensor("should_continue").scalarInt() > 0,
                            frame = it.requiredTensor("frame_token_ids").intArrayValue(),
                        )
                    }
                }
            }
        }
    }

    private fun decodeAudioTokens(audioTokens: List<IntArray>): FloatArray {
        require(audioTokens.isNotEmpty()) { "No audio tokens generated" }
        val numFrames = audioTokens.size
        val numQuantizers = manifest.ttsConfig.nVq
        val audioCodesFlat = IntArray(numFrames * numQuantizers)
        var offset = 0
        for (frame in audioTokens) {
            for (quantizer in 0 until numQuantizers) {
                audioCodesFlat[offset++] = frame[quantizer]
            }
        }
        OnnxTensor.createTensor(
            env,
            IntBuffer.wrap(audioCodesFlat),
            longArrayOf(1, numFrames.toLong(), numQuantizers.toLong()),
        ).use { codesTensor ->
            OnnxTensor.createTensor(
                env,
                IntBuffer.wrap(intArrayOf(numFrames)),
                longArrayOf(1),
            ).use { lengthsTensor ->
                val outputs = codecDecodeSession.run(
                    mapOf(
                        "audio_codes" to codesTensor,
                        "audio_code_lengths" to lengthsTensor,
                    ),
                )
                outputs.use {
                    val audio = it.requiredTensor("audio").value as Array<*>
                    val batch = audio[0] as Array<*>
                    val channels = batch.map { channel -> channel as FloatArray }
                    val reportedLength = it.requiredTensor("audio_lengths").scalarInt()
                    val length = min(reportedLength, channels.minOfOrNull { channel -> channel.size } ?: 0)
                    return FloatArray(length) { sampleIndex ->
                        var sum = 0.0
                        for (channel in channels) sum += channel[sampleIndex]
                        (sum / channels.size).toFloat()
                    }
                }
            }
        }
    }

    private fun prepareText(text: String): String {
        var normalized = text.replace("\r\n", "\n").replace('\r', '\n')
        normalized = normalized.replace(Regex("[\\u200B-\\u200F\\uFEFF\\u00AD]"), "")
        normalized = normalized.replace(Regex("\\s+"), " ").trim()
        if (normalized.isEmpty()) return ""
        val last = normalized.last()
        if (containsCjk(normalized)) {
            if (last !in ".!?。！？；;") normalized += "。"
        } else {
            if (last.isLetterOrDigit()) normalized += "."
        }
        return normalized
    }

    private fun containsCjk(text: String): Boolean {
        for (ch in text) {
            if (ch in '\u4e00'..'\u9fff' || ch in '\u3400'..'\u4dbf' || ch in '\u3040'..'\u30ff') return true
        }
        return false
    }

    private fun splitTextByTokenBudget(text: String, maxTokens: Int): List<IntArray> {
        val result = ArrayList<IntArray>()
        var current = IntArray(0)
        fun flush() {
            if (current.isNotEmpty()) {
                result.add(current)
                current = IntArray(0)
            }
        }
        fun appendIds(ids: IntArray, allowHardSplit: Boolean) {
            if (ids.isEmpty()) return
            val merged = if (current.isEmpty()) ids else current + ids
            if (merged.size <= maxTokens) {
                current = merged
                return
            }
            flush()
            if (ids.size <= maxTokens) {
                current = ids
                return
            }
            if (allowHardSplit) {
                var offset = 0
                while (offset < ids.size) {
                    val end = min(offset + maxTokens, ids.size)
                    result.add(ids.copyOfRange(offset, end))
                    offset = end
                }
            } else {
                current = ids
            }
        }
        val sentences = splitByPunctuation(text, SENTENCE_ENDINGS)
        for (sentence in sentences) {
            val trimmed = sentence.trim()
            if (trimmed.isEmpty()) continue
            val ids = tokenizer.encode(trimmed)
            if (ids.size <= maxTokens) {
                appendIds(ids, true)
                continue
            }
            val clauses = splitByPunctuation(trimmed, CLAUSE_ENDINGS)
            for (clause in clauses) {
                val clauseText = clause.trim()
                if (clauseText.isEmpty()) continue
                appendIds(tokenizer.encode(clauseText), true)
            }
        }
        flush()
        return result
    }

    private fun splitByPunctuation(text: String, punctuation: Set<Char>): List<String> {
        val out = ArrayList<String>()
        val current = StringBuilder()
        var index = 0
        while (index < text.length) {
            val ch = text[index]
            current.append(ch)
            if (ch in punctuation) {
                var lookahead = index + 1
                while (lookahead < text.length && text[lookahead] in CLOSING_PUNCTUATION) {
                    current.append(text[lookahead])
                    lookahead++
                }
                val sentence = current.toString().trim()
                if (sentence.isNotEmpty()) out.add(sentence)
                current.setLength(0)
                while (lookahead < text.length && text[lookahead].isWhitespace()) lookahead++
                index = lookahead
                continue
            }
            index++
        }
        val tail = current.toString().trim()
        if (tail.isNotEmpty()) out.add(tail)
        return out
    }

    private fun extractLastHiddenTensor(tensor: OnnxTensor): OnnxTensor {
        val shape = tensor.info.shape
        val hidden = when (shape.size) {
            2 -> {
                val value = tensor.value as Array<*>
                value[0] as FloatArray
            }
            3 -> {
                val value = tensor.value as Array<*>
                val batch = value[0] as Array<*>
                batch[batch.size - 1] as FloatArray
            }
            else -> error("Unexpected global_hidden rank: ${shape.size}")
        }
        return OnnxTensor.createTensor(
            OrtEnvironment.getEnvironment(),
            FloatBuffer.wrap(hidden.copyOf()),
            longArrayOf(1, hidden.size.toLong()),
        )
    }

    private fun OrtSession.Result.requiredTensor(name: String): OnnxTensor {
        val value: OnnxValue = get(name).orElseThrow { IllegalStateException("Missing ONNX output: $name") }
        return value as OnnxTensor
    }

    private fun OnnxTensor.scalarInt(): Int {
        return flattenIntTensorValue(value).firstOrNull() ?: error("Scalar int tensor is empty")
    }

    private fun OnnxTensor.intArrayValue(): IntArray = flattenIntTensorValue(value)

    private fun flattenIntTensorValue(raw: Any?): IntArray {
        val values = ArrayList<Int>()
        fun append(value: Any?) {
            when (value) {
                is Int -> values += value
                is Long -> values += value.toInt()
                is Short -> values += value.toInt()
                is Byte -> values += value.toInt()
                is IntArray -> values += value.toList()
                is LongArray -> value.forEach { values += it.toInt() }
                is ShortArray -> value.forEach { values += it.toInt() }
                is ByteArray -> value.forEach { values += it.toInt() }
                is Array<*> -> value.forEach { append(it) }
                null -> Unit
                else -> error("Unsupported int tensor value: ${value.javaClass}")
            }
        }
        append(raw)
        return values.toIntArray()
    }

    private fun closeQuietly(block: () -> Unit) {
        try {
            block()
        } catch (_: Exception) {
        }
    }

    private data class InputRows(val inputIds: Array<IntArray>, val attentionMask: IntArray)
    private data class PrefillResult(
        val globalHidden: OnnxTensor,
        val pastValidLengths: Int,
        val pastResult: OrtSession.Result,
    )
    private data class LocalFrameResult(val shouldContinue: Boolean, val frame: IntArray)

    private data class ModelManifest(
        val modelFiles: ModelFiles,
        val ttsConfig: TtsConfig,
        val promptTemplates: PromptTemplates,
        val generationDefaults: GenerationDefaults,
        val builtinVoices: List<BuiltinVoice>,
    ) {
        companion object {
            fun fromJson(json: JSONObject): ModelManifest {
                return ModelManifest(
                    modelFiles = ModelFiles.fromJson(json.getJSONObject("model_files")),
                    ttsConfig = TtsConfig.fromJson(json.getJSONObject("tts_config")),
                    promptTemplates = PromptTemplates.fromJson(json.getJSONObject("prompt_templates")),
                    generationDefaults = GenerationDefaults.fromJson(json.optJSONObject("generation_defaults")),
                    builtinVoices = json.optJSONArray("builtin_voices")?.let { voices ->
                        List(voices.length()) { index -> BuiltinVoice.fromJson(voices.getJSONObject(index)) }
                    } ?: emptyList(),
                )
            }
        }
    }

    private data class ModelFiles(val ttsMeta: String, val codecMeta: String) {
        companion object {
            fun fromJson(json: JSONObject): ModelFiles = ModelFiles(
                ttsMeta = json.getString("tts_meta"),
                codecMeta = json.getString("codec_meta"),
            )
        }
    }

    private data class TtsConfig(
        val nVq: Int,
        val audioPadTokenId: Int,
        val audioStartTokenId: Int,
        val audioEndTokenId: Int,
        val audioUserSlotTokenId: Int,
        val audioAssistantSlotTokenId: Int,
        val audioCodebookSizes: IntArray,
    ) {
        companion object {
            fun fromJson(json: JSONObject): TtsConfig = TtsConfig(
                nVq = json.getInt("n_vq"),
                audioPadTokenId = json.getInt("audio_pad_token_id"),
                audioStartTokenId = json.getInt("audio_start_token_id"),
                audioEndTokenId = json.getInt("audio_end_token_id"),
                audioUserSlotTokenId = json.optInt("audio_user_slot_token_id", 8),
                audioAssistantSlotTokenId = json.getInt("audio_assistant_slot_token_id"),
                audioCodebookSizes = json.getJSONArray("audio_codebook_sizes").toIntArrayCompat(),
            )
        }
    }

    private data class PromptTemplates(
        val userPromptPrefixTokenIds: IntArray,
        val userPromptAfterReferenceTokenIds: IntArray,
        val assistantPromptPrefixTokenIds: IntArray,
    ) {
        companion object {
            fun fromJson(json: JSONObject): PromptTemplates = PromptTemplates(
                userPromptPrefixTokenIds = json.getJSONArray("user_prompt_prefix_token_ids").toIntArrayCompat(),
                userPromptAfterReferenceTokenIds =
                    json.getJSONArray("user_prompt_after_reference_token_ids").toIntArrayCompat(),
                assistantPromptPrefixTokenIds =
                    json.getJSONArray("assistant_prompt_prefix_token_ids").toIntArrayCompat(),
            )
        }
    }

    private data class GenerationDefaults(val maxNewFrames: Int = 375) {
        companion object {
            fun fromJson(json: JSONObject?): GenerationDefaults =
                GenerationDefaults(maxNewFrames = json?.optInt("max_new_frames", 375) ?: 375)
        }
    }

    private data class BuiltinVoice(val voice: String, val promptAudioCodes: List<IntArray>) {
        companion object {
            fun fromJson(json: JSONObject): BuiltinVoice = BuiltinVoice(
                voice = json.optString("voice", ""),
                promptAudioCodes = json.optJSONArray("prompt_audio_codes")?.let { outer ->
                    List(outer.length()) { index ->
                        val row = outer.getJSONArray(index)
                        IntArray(row.length()) { itemIndex -> row.getInt(itemIndex) }
                    }
                } ?: emptyList(),
            )
        }
    }

    private data class TtsMeta(val files: TtsFiles, val onnx: TtsOnnxNames) {
        companion object {
            fun fromJson(json: JSONObject): TtsMeta = TtsMeta(
                files = TtsFiles.fromJson(json.getJSONObject("files")),
                onnx = TtsOnnxNames.fromJson(json.getJSONObject("onnx")),
            )
        }
    }

    private data class TtsFiles(val prefill: String, val decodeStep: String, val localFixedSampledFrame: String) {
        companion object {
            fun fromJson(json: JSONObject): TtsFiles = TtsFiles(
                prefill = json.getString("prefill"),
                decodeStep = json.getString("decode_step"),
                localFixedSampledFrame = json.getString("local_fixed_sampled_frame"),
            )
        }
    }

    private data class TtsOnnxNames(val decodeInputNames: List<String>, val decodeOutputNames: List<String>) {
        companion object {
            fun fromJson(json: JSONObject): TtsOnnxNames = TtsOnnxNames(
                decodeInputNames = json.getJSONArray("decode_input_names").toStringList(),
                decodeOutputNames = json.getJSONArray("decode_output_names").toStringList(),
            )
        }
    }

    private data class CodecMeta(val files: CodecFiles, val codecConfig: CodecConfig) {
        companion object {
            fun fromJson(json: JSONObject): CodecMeta = CodecMeta(
                files = CodecFiles.fromJson(json.getJSONObject("files")),
                codecConfig = CodecConfig.fromJson(json.getJSONObject("codec_config")),
            )
        }
    }

    private data class CodecFiles(val decodeFull: String) {
        companion object {
            fun fromJson(json: JSONObject): CodecFiles = CodecFiles(decodeFull = json.getString("decode_full"))
        }
    }

    private data class CodecConfig(val sampleRate: Int) {
        companion object {
            fun fromJson(json: JSONObject): CodecConfig = CodecConfig(sampleRate = json.getInt("sample_rate"))
        }
    }

    companion object {
        private const val MAX_TOKENS_PER_CHUNK = 75
        private const val INTER_CHUNK_PAUSE_SECONDS = 0.24
        private const val SEED = 1234L
        private val SENTENCE_ENDINGS = setOf('.', '!', '?', '。', '！', '？', '；', ';')
        private val CLAUSE_ENDINGS = setOf(',', '，', '、', '；', ';', '：', ':')
        private val CLOSING_PUNCTUATION = setOf('"', '\'', '”', '’', ')', ']', '}', '）', '】', '》', '」', '』')
    }
}

private fun readJson(file: File): JSONObject {
    require(file.isFile) { "Missing JSON file: ${file.absolutePath}" }
    return JSONObject(file.readText(Charsets.UTF_8))
}

private fun JSONArray.toIntArrayCompat(): IntArray = IntArray(length()) { index -> getInt(index) }
private fun JSONArray.toStringList(): List<String> = List(length()) { index -> getString(index) }
