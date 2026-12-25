package com.jt.workbench

// 由 client/scripts/build-vits-model.mjs 生成，请勿手工修改。
object TtsModelMeta {
    val VOICES = listOf(
        TtsModel.Voice(
            id = "xiaoya",
            label = "女声 · 小雅",
            taskId = "tts-vits-xiaoya-model",
            modelDir = "tts/vits-piper-zh_CN-xiao_ya-medium",
            modelFile = "zh_CN-xiao_ya-medium.onnx",
            sizeLabel = "约 20MB",
            urlBases = listOf(
                "https://github.com/jiangood/jt_workbench/releases/download/vits-model-v2/",
                "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v2/",
                "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v2/",
                "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v2/",
                "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v2/",
            ),
            files = listOf(
                TtsModel.ModelFile("zh_CN-xiao_ya-medium.onnx", 18652795L, "d4145488f47914614116e4f77338532d827cfccf5f5d7a58c15c5e54cc5434ba", "vits-model-zh_CN-xiao_ya-medium.onnx"),
                TtsModel.ModelFile("lexicon.txt", 2064505L, "003e76f89fec389ec109b557f47cc315a1ac31a99091f0cc9d15949f9024416b", "vits-model-lexicon.txt"),
                TtsModel.ModelFile("tokens.txt", 485L, "e9e6d2838a2676749adbf0376c4cf3c3cd28eb27ed953dcc2adcab8db3c33ba7", "vits-model-tokens.txt"),
                TtsModel.ModelFile("date.fst", 59154L, "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718", "vits-model-date.fst"),
                TtsModel.ModelFile("number.fst", 64482L, "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd", "vits-model-number.fst"),
                TtsModel.ModelFile("phone.fst", 88630L, "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7", "vits-model-phone.fst"),
            ),
        ),
        TtsModel.Voice(
            id = "chaowen",
            label = "男声 · 超文",
            taskId = "tts-vits-chaowen-model",
            modelDir = "tts/vits-piper-zh_CN-chaowen-medium",
            modelFile = "zh_CN-chaowen-medium.onnx",
            sizeLabel = "约 20MB",
            urlBases = listOf(
                "https://github.com/jiangood/jt_workbench/releases/download/vits-model-v1/",
                "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v1/",
                "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v1/",
                "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v1/",
                "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v1/",
            ),
            files = listOf(
                TtsModel.ModelFile("zh_CN-chaowen-medium.onnx", 18652796L, "d5ad252f165b26bcecb01759d07cc6cf4cf14045bac8752947a5fb35080c5e6b", "vits-model-zh_CN-chaowen-medium.onnx"),
                TtsModel.ModelFile("lexicon.txt", 2064505L, "003e76f89fec389ec109b557f47cc315a1ac31a99091f0cc9d15949f9024416b", "vits-model-lexicon.txt"),
                TtsModel.ModelFile("tokens.txt", 485L, "e9e6d2838a2676749adbf0376c4cf3c3cd28eb27ed953dcc2adcab8db3c33ba7", "vits-model-tokens.txt"),
                TtsModel.ModelFile("date.fst", 59154L, "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718", "vits-model-date.fst"),
                TtsModel.ModelFile("number.fst", 64482L, "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd", "vits-model-number.fst"),
                TtsModel.ModelFile("phone.fst", 88630L, "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7", "vits-model-phone.fst"),
            ),
        ),
    )
}
