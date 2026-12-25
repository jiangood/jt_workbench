package com.jt.workbench

// 由 client/scripts/build-vits-model.mjs 生成，请勿手工修改。
object TtsModelMeta {
    val VOICES = listOf(
        TtsModel.Voice(
            id = "melo",
            label = "女声 · 中英双语",
            taskId = "tts-melo-zh-en-model",
            modelDir = "tts/vits-melo-tts-zh_en",
            modelFile = "model.onnx",
            sizeLabel = "约 170MB",
            urlBases = listOf(
                "https://github.com/jiangood/jt_workbench/releases/download/vits-model-v3/",
                "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v3/",
                "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v3/",
                "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v3/",
                "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v3/",
            ),
            files = listOf(
                TtsModel.ModelFile("model.onnx", 170429550L, "bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d", "vits-model-melo-model.onnx"),
                TtsModel.ModelFile("lexicon.txt", 6837671L, "7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528", "vits-model-melo-lexicon.txt"),
                TtsModel.ModelFile("tokens.txt", 655L, "d18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d", "vits-model-melo-tokens.txt"),
                TtsModel.ModelFile("date.fst", 59154L, "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718", "vits-model-melo-date.fst"),
                TtsModel.ModelFile("number.fst", 64482L, "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd", "vits-model-melo-number.fst"),
                TtsModel.ModelFile("phone.fst", 88630L, "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7", "vits-model-melo-phone.fst"),
                TtsModel.ModelFile("new_heteronym.fst", 21974L, "ca14b2127e27baa571664e4bb791e143e7425f56a6bc29db08d74f97e6aa4e29", "vits-model-melo-new_heteronym.fst"),
            ),
        ),
    )
}
