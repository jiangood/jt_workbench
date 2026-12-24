// 由 client/scripts/build-moss-model.mjs 生成，请勿手工修改。

pub struct ModelFileSpec {
    pub path: &'static str,
    pub asset: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

pub const NETDISK_DIR: &str = "听书模型/moss-tts-nano-int8";

pub const FILES: &[ModelFileSpec] = &[
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/browser_poc_manifest.json", asset: "moss-int8-browser_poc_manifest.json", size: 503354, sha256: "097d80e993dc29f0bae427590b4f77084a161cb578b50d82c29f455d5faa9eee" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/tokenizer.json", asset: "moss-int8-tokenizer.json", size: 301672, sha256: "8c77b34272e2ddbce47aa3d20b1a78476b05794df14cdc4ec5310201e6566c8c" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/tts_browser_onnx_meta.json", asset: "moss-int8-tts_browser_onnx_meta.json", size: 4487, sha256: "3edf25232dcd0af3d061c837e9a968a39e2f8592e06777d740503c4f2244f95c" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx", asset: "moss-int8-moss_tts_prefill.onnx", size: 497195, sha256: "1e7df9c9aa058b2dcc189ee781c30f585a6707e9568918217eec050955265fb5" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx", asset: "moss-int8-moss_tts_decode_step.onnx", size: 509053, sha256: "145fd1616ce1f153d4048bdd30d08581c06d7afa7e093c537495c90cdfc503ee" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx", asset: "moss-int8-moss_tts_local_fixed_sampled_frame.onnx", size: 794990, sha256: "397d3aac59ed5b20c6ddefae07dc3ab1c4d9144eab40f96a556d89da4521cd8e" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/moss_tts_global_shared.data", asset: "moss-int8-moss_tts_global_shared.data", size: 110849280, sha256: "fb3a6ce82a1130798a725309c71e0097487d35d78a9609bf443387f657f2a764" },
    ModelFileSpec { path: "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_shared.data", asset: "moss-int8-moss_tts_local_shared.data", size: 56844544, sha256: "61cbb84d593b74855bf1878928739ad778d2cbb3ac2d1a3dfe5572758642085c" },
    ModelFileSpec { path: "MOSS-Audio-Tokenizer-Nano-ONNX/codec_browser_onnx_meta.json", asset: "moss-int8-codec_browser_onnx_meta.json", size: 17036, sha256: "3e291c883bb7d11ff2fe8e964e3e495519760358859f35c951254c7741592731" },
    ModelFileSpec { path: "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx", asset: "moss-int8-moss_audio_tokenizer_decode_full.onnx", size: 1067114, sha256: "662dfd990f25cf3c0ef01bf744cb3b0d84e8e833e7f0b85220790ed81a018d00" },
    ModelFileSpec { path: "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_shared.data", asset: "moss-int8-moss_audio_tokenizer_decode_shared.data", size: 12633088, sha256: "4484f56c57ab9aee2f526efef94dd0fca9b528b3785d8b8f1d2656ac894ddbc1" },
];
