# 书籍听书音频生成（Windows 客户端已内置）

Windows 客户端书架页「MOSS 音频」/「生成 MOSS 听书音频」已内置完整流程：自动准备 Python 隔离环境与依赖、下载模型、合成并上传百度网盘，无需手动运行本目录脚本。

本目录的 `generate.py` / `upload.py` 保留用于命令行调试或独立运行，详见 `docs/book-audio.md`。

```powershell
python generate.py --book "D:\books\某本书.epub" --out "D:\book-audio-out" `
  --reference-audio "D:\voices\narrator.wav" --resume --upload
python upload.py --local-dir "D:\book-audio-out\某本书.epub"
```
