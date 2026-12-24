package com.jt.workbench

// 由 client/scripts/build-moss-model.mjs 生成，请勿手工修改。
object TtsModelMeta {
    const val SIZE_LABEL = "约 176MB"
    val VOICES = listOf("Junhao", "Zhiming", "Weiguo", "Xiaoyu", "Yuewen", "Lingyu", "Trump", "Ava", "Bella", "Adam", "Nathan", "Soyo", "Saki", "Mortis", "Umiri", "Mei", "Anon", "Arisa")
    val URL_BASES = listOf(
        "https://github.com/jiangood/jt_workbench/releases/download/v2.37.0/",
        "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/v2.37.0/",
        "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/v2.37.0/",
        "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/v2.37.0/",
        "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/v2.37.0/",
        "https://github.com/jiangood/jt_workbench/releases/latest/download/",
    )
    val FILES = listOf(
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/browser_poc_manifest.json", 503354L, "097d80e993dc29f0bae427590b4f77084a161cb578b50d82c29f455d5faa9eee", "moss-int8-browser_poc_manifest.json"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/tokenizer.json", 301672L, "8c77b34272e2ddbce47aa3d20b1a78476b05794df14cdc4ec5310201e6566c8c", "moss-int8-tokenizer.json"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/tts_browser_onnx_meta.json", 4487L, "3edf25232dcd0af3d061c837e9a968a39e2f8592e06777d740503c4f2244f95c", "moss-int8-tts_browser_onnx_meta.json"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx", 497195L, "1e7df9c9aa058b2dcc189ee781c30f585a6707e9568918217eec050955265fb5", "moss-int8-moss_tts_prefill.onnx"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx", 509053L, "145fd1616ce1f153d4048bdd30d08581c06d7afa7e093c537495c90cdfc503ee", "moss-int8-moss_tts_decode_step.onnx"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx", 794990L, "397d3aac59ed5b20c6ddefae07dc3ab1c4d9144eab40f96a556d89da4521cd8e", "moss-int8-moss_tts_local_fixed_sampled_frame.onnx"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_global_shared.data", 110849280L, "fb3a6ce82a1130798a725309c71e0097487d35d78a9609bf443387f657f2a764", "moss-int8-moss_tts_global_shared.data"),
        TtsModel.ModelFile("MOSS-TTS-Nano-100M-ONNX/moss_tts_local_shared.data", 56844544L, "61cbb84d593b74855bf1878928739ad778d2cbb3ac2d1a3dfe5572758642085c", "moss-int8-moss_tts_local_shared.data"),
        TtsModel.ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/codec_browser_onnx_meta.json", 17036L, "3e291c883bb7d11ff2fe8e964e3e495519760358859f35c951254c7741592731", "moss-int8-codec_browser_onnx_meta.json"),
        TtsModel.ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx", 1067114L, "662dfd990f25cf3c0ef01bf744cb3b0d84e8e833e7f0b85220790ed81a018d00", "moss-int8-moss_audio_tokenizer_decode_full.onnx"),
        TtsModel.ModelFile("MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_shared.data", 12633088L, "4484f56c57ab9aee2f526efef94dd0fca9b528b3785d8b8f1d2656ac894ddbc1", "moss-int8-moss_audio_tokenizer_decode_shared.data"),
    )
}
