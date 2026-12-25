# 书籍听书音频离线生成工具

详见 `docs/book-audio.md`。

```powershell
python generate.py --book "D:\books\某本书.epub" --out "D:\book-audio-out" `
  --reference-audio "D:\voices\narrator.wav" --resume --upload
python upload.py --local-dir "D:\book-audio-out\某本书.epub"
```
