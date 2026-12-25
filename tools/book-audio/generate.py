# 高配 Windows（RTX 3050 等）离线生成听书音频并上传百度网盘。
#
# 安装依赖（建议在独立虚拟环境）：
#   pip install -r requirements.txt
#   需要 GPU 推理时安装对应 CUDA 版本的 torch / torchaudio（见 https://pytorch.org/get-started/locally/）。
#
# 常用示例：
#   python generate.py --book "D:\\books\\某本书.epub" --out "D:\\book-audio" `
#       --reference-audio "D:\\voices\\narrator.wav" --voice-label "说书 · 卫国" --upload
#
# 输出目录结构镜像网盘 .db/书籍/audio/<书名>/：
#   manifest.json
#   chapters/0000.wav
#   chapters/0001.wav

from __future__ import annotations

import argparse
import hashlib
import html
import json
import math
import os
import posixpath
import re
import subprocess
import sys
import tempfile
import wave
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

MAX_CHUNK = 80
BLOCK_TAGS = {
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "CAPTION", "DD", "DIV", "DL", "DT",
    "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE",
    "TBODY", "TD", "TFOOT", "TH", "THEAD", "TR", "UL",
}
SKIP_TAGS = {"SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def compact_speech_text(text: str) -> str:
    value = re.sub(r"[\s\u00a0]+", "", str(text or ""))
    return re.sub(r"[“”\"'‘’《》〈〉【】\[\]（）()·•\-—–_:：,，.。!！?？;；、]", "", value)


def speech_title_in_body(title: str, body_text: str) -> bool:
    key = compact_speech_text(title)
    if not key:
        return True
    body_key = compact_speech_text(body_text)
    if key in body_key:
        return True
    tail = re.sub(r"^第[0-9一二三四五六七八九十百千零〇两]+[章节回卷部篇集]", "", key)
    return len(tail) >= 2 and tail in body_key


def _trim(text: str) -> tuple[str, int, int]:
    stripped = text.strip()
    if not stripped:
        return "", 0, 0
    lead = len(text) - len(text.lstrip())
    trail = len(text) - len(text.rstrip())
    return stripped, lead, trail


def _normalize_source(text: str) -> str:
    raw = str(text or "")
    out: list[str] = []
    i = 0
    n = len(raw)
    while i < n:
        code = ord(raw[i])
        if code == 13:
            i += 1
            if i < n and raw[i] == "\n":
                i += 1
            out.append("\n")
        elif code in (32, 9, 160):
            while i < n and ord(raw[i]) in (32, 9, 160):
                i += 1
            out.append(" ")
        else:
            out.append(raw[i])
            i += 1
    return "".join(out)


def ends_with_sentence_punctuation(text: str) -> bool:
    return re.search(r"[。.!！?？;；…][”’\"'）)】》」』]*$", str(text or "").strip()) is not None


def split_speech_text_detailed(text: str, max_len: int = MAX_CHUNK) -> list[dict[str, Any]]:
    clean = _normalize_source(text)
    chunks: list[dict[str, Any]] = []

    def push_chunk(part: str) -> None:
        rest = part
        while len(rest) > max_len:
            cut = max_len
            for i in range(max_len, int(max_len * 0.6), -1):
                if re.match(r"[。！？!?；;，,、：:\s]", rest[i - 1]):
                    cut = i
                    break
            piece = rest[:cut]
            info_text, _, _ = _trim(piece)
            if info_text:
                chunks.append({"text": info_text, "paragraphEnd": False})
            rest = rest[cut:]
        info_text, _, _ = _trim(rest)
        if info_text:
            chunks.append({"text": info_text, "paragraphEnd": False})

    for line_match in re.finditer(r"[^\n]+", clean):
        raw_line = line_match.group(0)
        line, _, _ = _trim(raw_line)
        if not line:
            continue
        before = len(chunks)
        sentence_matches = list(re.finditer(r"[^。！？!?；;…]+[。！？!?；;…]*", line))
        if not sentence_matches:
            push_chunk(line)
        else:
            for match in sentence_matches:
                sentence = match.group(0)
                info_text, _, _ = _trim(sentence)
                if info_text:
                    push_chunk(info_text)
        if len(chunks) > before and ends_with_sentence_punctuation(line):
            chunks[-1]["paragraphEnd"] = True
    if chunks:
        chunks[-1]["paragraphEnd"] = True
    return chunks


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_body = False
        self.body_depth = 0
        self.skip_depth = 0
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        name = tag.upper()
        if name == "BODY":
            self.in_body = True
            self.body_depth += 1
            return
        if not self.in_body:
            return
        if self.skip_depth > 0:
            if name in SKIP_TAGS:
                self.skip_depth += 1
            return
        if name in SKIP_TAGS:
            self.skip_depth = 1
            return
        if name == "BR":
            self.parts.append("\n")
        elif name in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        name = tag.upper()
        if not self.in_body or self.skip_depth > 0:
            return
        if name == "BR" or name in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        name = tag.upper()
        if name == "BODY":
            if self.in_body:
                self.body_depth -= 1
                if self.body_depth <= 0:
                    self.in_body = False
            return
        if not self.in_body:
            return
        if name in SKIP_TAGS and self.skip_depth > 0:
            self.skip_depth -= 1
            return
        if self.skip_depth > 0:
            return
        if name in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self.in_body and self.skip_depth == 0:
            self.parts.append(data)

    def text(self) -> str:
        return "".join(self.parts)


def html_body_text(markup: bytes) -> str:
    text = markup.decode("utf-8", errors="ignore")
    parser = _TextExtractor()
    try:
        parser.feed(text)
        parser.close()
    except Exception:
        return re.sub(r"<[^>]+>", "", text)
    return parser.text()


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _resolve_href(base_file: str, href: str) -> str:
    href = str(href or "").split("#")[0].split("?")[0]
    base_dir = posixpath.dirname(base_file)
    resolved = posixpath.normpath(posixpath.join(base_dir, href)) if base_dir else posixpath.normpath(href)
    return resolved.lstrip("/")


def _normalize_href(href: str) -> str:
    value = str(href or "").split("#")[0].split("?")[0]
    while value.startswith("./"):
        value = value[2:]
    return value.lstrip("/")


def _nav_text(node: ET.Element) -> str:
    return re.sub(r"\s+", " ", "".join(node.itertext())).strip()


def parse_epub_toc(zf: zipfile.ZipFile, opf_path: str, manifest: dict[str, dict[str, str]], spine_toc: str | None) -> dict[str, str]:
    titles: dict[str, str] = {}
    nav_item = None
    for item in manifest.values():
        props = str(item.get("properties") or "").split()
        if "nav" in props:
            nav_item = item
            break
    if nav_item is not None:
        try:
            data = zf.read(nav_item["full_href"]).decode("utf-8", errors="ignore")
            root = ET.fromstring(data)
            for elem in root.iter():
                if _local_name(elem.tag) != "nav":
                    continue
                nav_type = ""
                for key, value in elem.attrib.items():
                    if _local_name(key) == "type":
                        nav_type = value
                        break
                if "toc" not in nav_type.split() and len(titles) > 0:
                    continue
                for a in elem.iter():
                    if _local_name(a.tag) != "a":
                        continue
                    href = a.attrib.get("href", "")
                    label = _nav_text(a)
                    if href and label:
                        resolved = _resolve_href(nav_item["full_href"], href)
                        titles.setdefault(resolved, label)
                if titles:
                    break
        except Exception:
            pass
    # NCX 兜底/补充
    ncx = None
    if spine_toc and spine_toc in manifest:
        ncx = manifest[spine_toc]
    if ncx is None:
        for item in manifest.values():
            if "dtbncx" in str(item.get("media-type") or "") or str(item.get("href") or "").lower().endswith(".ncx"):
                ncx = item
                break
    if ncx is not None:
        try:
            data = zf.read(ncx["full_href"])
            root = ET.fromstring(data)
            for point in root.iter():
                if _local_name(point.tag) != "navpoint":
                    continue
                label = ""
                src = ""
                for child in point:
                    name = _local_name(child.tag)
                    if name == "navlabel" and not label:
                        label = _nav_text(child)
                    elif name == "content" and not src:
                        src = child.attrib.get("src", "")
                if src and label:
                    resolved = _resolve_href(ncx["full_href"], src)
                    titles.setdefault(resolved, label)
        except Exception:
            pass
    return titles


def epub_chapters(book_path: Path, max_chars: int) -> list[dict[str, Any]]:
    with zipfile.ZipFile(book_path) as zf:
        container = ET.fromstring(zf.read("META-INF/container.xml"))
        opf_path = ""
        for elem in container.iter():
            if _local_name(elem.tag) == "rootfile":
                opf_path = elem.attrib.get("full-path", "")
                break
        if not opf_path:
            raise RuntimeError("EPUB 缺少 rootfile")
        opf_dir = posixpath.dirname(opf_path)
        opf_root = ET.fromstring(zf.read(opf_path))
        manifest: dict[str, dict[str, str]] = {}
        spine_ids: list[str] = []
        spine_toc: str | None = None
        for elem in opf_root.iter():
            name = _local_name(elem.tag)
            if name == "item":
                item_id = elem.attrib.get("id", "")
                href = elem.attrib.get("href", "")
                if not item_id or not href:
                    continue
                full_href = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else posixpath.normpath(href)
                manifest[item_id] = {
                    "id": item_id,
                    "href": href,
                    "full_href": full_href.lstrip("/"),
                    "media-type": elem.attrib.get("media-type", ""),
                    "properties": elem.attrib.get("properties", ""),
                }
            elif name == "spine":
                spine_toc = elem.attrib.get("toc")
            elif name == "itemref":
                idref = elem.attrib.get("idref", "")
                if idref:
                    spine_ids.append(idref)
        titles = parse_epub_toc(zf, opf_path, manifest, spine_toc)
        chapters: list[dict[str, Any]] = []
        for index, idref in enumerate(spine_ids):
            item = manifest.get(idref)
            if not item:
                chapters.append({"index": index, "title": f"第 {index + 1} 章", "href": "", "chunks": []})
                continue
            full_href = item["full_href"]
            title = ""
            normalized = _normalize_href(full_href)
            for key, label in titles.items():
                if _normalize_href(key) == normalized:
                    title = label
                    break
            if not title:
                title = f"第 {index + 1} 章"
            try:
                markup = zf.read(full_href)
            except KeyError:
                markup = b""
            body_text = html_body_text(markup)
            chunks: list[dict[str, Any]] = []
            if title and not speech_title_in_body(title, body_text):
                parts = split_speech_text_detailed(title, max_chars)
                for i, part in enumerate(parts):
                    chunks.append({
                        "text": part["text"],
                        "paragraphEnd": i == len(parts) - 1,
                    })
            chunks.extend(split_speech_text_detailed(body_text, max_chars))
            chapters.append({
                "index": index,
                "title": title,
                "href": item["href"],
                "chunks": chunks,
            })
        return chapters


def pdf_chapters(book_path: Path, max_chars: int) -> list[dict[str, Any]]:
    try:
        from pypdf import PdfReader
    except Exception as exc:  # pragma: no cover
        raise RuntimeError("PDF 需要安装 pypdf：pip install pypdf") from exc
    reader = PdfReader(str(book_path))
    total = len(reader.pages)
    chapters: list[dict[str, Any]] = []
    for index, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        chunks = split_speech_text_detailed(text, max_chars)
        chapters.append({
            "index": index,
            "title": f"第 {index + 1} / {total} 页",
            "href": str(index),
            "chunks": chunks,
        })
    return chapters


def load_intro(book_path: Path, args: argparse.Namespace) -> tuple[list[dict[str, Any]], Any]:
    if book_path.suffix.lower() == ".epub":
        return epub_chapters(book_path, args.max_chars), None
    if book_path.suffix.lower() == ".pdf":
        return pdf_chapters(book_path, args.max_chars), None
    raise RuntimeError("仅支持 EPUB 或 PDF 书籍")


def resolve_model_dir(model: str) -> str:
    raw = str(model or "").strip()
    if not raw:
        return raw
    candidate = Path(raw).expanduser()
    if candidate.is_dir():
        return str(candidate.resolve())
    try:
        from huggingface_hub import snapshot_download
    except Exception:
        return raw
    print(f"[info] 正在下载/校验模型文件（首次可能耗时较长）：{raw}", flush=True)
    return snapshot_download(repo_id=raw)


class MossSynth:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.api_url = str(getattr(args, "api_url", "") or "").strip()
        self.api_key = os.environ.get("MOSS_TTS_API_KEY", "").strip()
        self.counter = 0
        if self.api_url:
            self.device = "api"
            self.sample_rate = int(args.sample_rate or 24000)
            self.torch = None
            self.processor = None
            self.model = None
            print(f"[info] 使用 OpenAI 兼容 TTS 接口：{self.api_url}", flush=True)
            return
        import torch
        from transformers import AutoModel, AutoProcessor

        self.torch = torch
        device = args.device
        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        if device.startswith("cuda") and not torch.cuda.is_available():
            print("[warn] 未检测到 CUDA，改用 CPU", flush=True)
            device = "cpu"
        self.device = device
        dtype_name = args.dtype
        if dtype_name == "auto":
            if device == "cpu":
                dtype_name = "float32"
            else:
                major = torch.cuda.get_device_capability()[0]
                dtype_name = "bfloat16" if major >= 8 else "float16"
        dtype = {
            "float32": torch.float32,
            "float16": torch.float16,
            "bfloat16": torch.bfloat16,
        }[dtype_name]
        print(f"[info] 加载模型 {args.model} device={device} dtype={dtype_name}", flush=True)
        if device == "cuda":
            try:
                torch.backends.cuda.enable_cudnn_sdp(False)
            except Exception:
                pass
            for name in ("enable_flash_sdp", "enable_mem_efficient_sdp", "enable_math_sdp"):
                try:
                    getattr(torch.backends.cuda, name)(True)
                except Exception:
                    pass
        # Windows 下模型代码会把仓库 ID 转成路径（反斜杠）导致 HF 校验失败，
        # 先解析成本机真实目录再交给 AutoProcessor / AutoModel。
        local_model_dir = resolve_model_dir(args.model)
        self.processor = AutoProcessor.from_pretrained(local_model_dir, trust_remote_code=True)
        try:
            self.processor.audio_tokenizer = self.processor.audio_tokenizer.to(device)
        except Exception:
            pass
        load_kwargs: dict[str, Any] = {
            "trust_remote_code": True,
            "torch_dtype": dtype,
        }
        if device == "cuda":
            if args.load_in_4bit:
                try:
                    from transformers import BitsAndBytesConfig

                    load_kwargs["quantization_config"] = BitsAndBytesConfig(
                        load_in_4bit=True,
                        bnb_4bit_compute_dtype=dtype,
                        bnb_4bit_use_double_quant=True,
                    )
                    load_kwargs.pop("torch_dtype", None)
                    load_kwargs["device_map"] = "auto"
                except Exception as exc:
                    print(f"[warn] 4bit 量化不可用，改为常规加载：{exc}", flush=True)
            else:
                load_kwargs["device_map"] = "auto" if args.offload else None
            try:
                import importlib.util

                major = torch.cuda.get_device_capability()[0]
                if importlib.util.find_spec("flash_attn") is not None and major >= 8:
                    load_kwargs["attn_implementation"] = "flash_attention_2"
                else:
                    load_kwargs["attn_implementation"] = "sdpa"
            except Exception:
                load_kwargs["attn_implementation"] = "sdpa"
        else:
            load_kwargs["attn_implementation"] = "eager"
        self.model = AutoModel.from_pretrained(local_model_dir, **load_kwargs)
        try:
            self.model = self.model.to(device)
        except Exception:
            pass
        self.model.eval()
        self.sample_rate = int(args.sample_rate or 0)
        if self.sample_rate <= 0:
            config = getattr(self.processor, "model_config", None) or getattr(self.processor, "config", None)
            self.sample_rate = int(getattr(config, "sampling_rate", 0) or 24000)

    def _synthesize_api(self, text: str) -> tuple[Any, int]:
        import io
        import urllib.request
        import wave as wave_mod

        import numpy as np

        url = self.api_url
        if not url.rstrip("/").endswith("/v1/audio/speech"):
            url = url.rstrip("/") + "/v1/audio/speech"
        body = json.dumps({
            "model": self.args.model,
            "input": text,
            "voice": self.args.api_voice or self.args.voice_id,
            "response_format": "wav",
        }).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=600) as resp:
            raw = resp.read()
        with wave_mod.open(io.BytesIO(raw), "rb") as wf:
            channels = wf.getnchannels()
            width = wf.getsampwidth()
            sample_rate = wf.getframerate()
            frames = wf.readframes(wf.getnframes())
        if width != 2:
            raise RuntimeError(f"TTS 接口返回的 WAV 位宽不支持：{width * 8}bit")
        data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        if channels > 1:
            data = data.reshape(-1, channels).T
            waveform = np.ascontiguousarray(data)
        else:
            waveform = data.reshape(1, -1)
        return waveform, int(sample_rate)

    def synthesize(self, text: str) -> tuple[Any, int]:
        if self.api_url:
            return self._synthesize_api(text)
        import numpy as np

        torch = self.torch
        message_kwargs: dict[str, Any] = {"text": text}
        if self.args.reference_audio:
            message_kwargs["reference"] = [self.args.reference_audio]
        message = self.processor.build_user_message(**message_kwargs)
        batch = self.processor([[message]], mode="generation")
        input_ids = batch["input_ids"].to(self.device)
        attention_mask = batch["attention_mask"].to(self.device)
        max_new = max(256, min(4096, len(text) * 14 + 128))
        seed = int(self.args.seed) * 1000 + self.counter
        self.counter += 1
        torch.manual_seed(seed)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        with torch.no_grad():
            outputs = self.model.generate(
                input_ids=input_ids,
                attention_mask=attention_mask,
                max_new_tokens=max_new,
            )
            decoded = self.processor.decode(outputs)
        audio_tensor = decoded[0].audio_codes_list[0]
        if hasattr(audio_tensor, "detach"):
            audio_tensor = audio_tensor.detach().to("cpu").float()
        waveform = np.asarray(audio_tensor.numpy(), dtype=np.float32)
        if waveform.ndim == 1:
            waveform = waveform[np.newaxis, :]
        elif waveform.ndim >= 2:
            if waveform.shape[0] > 2 and waveform.shape[-1] <= 2:
                waveform = waveform.T
            elif waveform.ndim > 2:
                waveform = waveform.reshape(waveform.shape[0], -1)
        if waveform.shape[1] == 0:
            return np.zeros((waveform.shape[0], 0), dtype=np.float32), self.sample_rate
        # 峰值归一，避免单句过响
        peak = float(np.max(np.abs(waveform)))
        if peak > 0.98:
            waveform = waveform * (0.98 / peak)
        return waveform, self.sample_rate


def write_pcm16_wav(path: Path, samples: Any, sample_rate: int) -> None:
    import numpy as np

    channels = int(samples.shape[0]) if samples.ndim == 2 else 1
    data = samples if samples.ndim == 2 else samples[np.newaxis, :]
    interleaved = np.transpose(data, (1, 0)).reshape(-1)
    pcm = np.clip(interleaved, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype(np.int16)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())


def encode_chapter(samples: Any, sample_rate: int, out_dir: Path, stem: str, fmt: str, speed: float) -> tuple[str, Path]:
    import numpy as np

    chapters_dir = out_dir / "chapters"
    chapters_dir.mkdir(parents=True, exist_ok=True)
    wav_path = chapters_dir / f"{stem}.wav"
    write_pcm16_wav(wav_path, samples, sample_rate)
    speed = float(speed or 1.0)
    if fmt == "mp3":
        ffmpeg = shutil_which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("导出 mp3 需要系统 PATH 中有 ffmpeg")
        mp3_path = chapters_dir / f"{stem}.mp3"
        cmd = [
            ffmpeg, "-y", "-loglevel", "error", "-i", str(wav_path),
        ]
        if abs(speed - 1.0) > 1e-3:
            cmd += ["-filter:a", f"atempo={speed:.3f}"]
        cmd += ["-codec:a", "libmp3lame", "-q:a", "2", str(mp3_path)]
        subprocess.run(cmd, check=True)
        wav_path.unlink(missing_ok=True)
        return f"chapters/{stem}.mp3", mp3_path
    if abs(speed - 1.0) > 1e-3:
        ffmpeg = shutil_which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("语速不是 1.0 时需要 ffmpeg 做保持音高的变速")
        tmp = chapters_dir / f".{stem}.speed.wav"
        subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", str(wav_path),
             "-filter:a", f"atempo={speed:.3f}", str(tmp)],
            check=True,
        )
        tmp.replace(wav_path)
    return f"chapters/{stem}.wav", wav_path


def shutil_which(name: str) -> str | None:
    import shutil

    return shutil.which(name)


def existing_chapters(out_dir: Path) -> dict[int, dict[str, Any]]:
    manifest_path = out_dir / "manifest.json"
    if not manifest_path.is_file():
        return {}
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    result: dict[int, dict[str, Any]] = {}
    for chapter in data.get("chapters", []):
        try:
            result[int(chapter.get("index"))] = chapter
        except Exception:
            continue
    return result


def chapter_cache_valid(entry: dict[str, Any] | None, out_dir: Path, chunks: list[dict[str, Any]]) -> bool:
    if not entry:
        return False
    audio = str(entry.get("audio") or "")
    if not audio:
        return False
    audio_path = out_dir / audio
    if not audio_path.is_file() or audio_path.stat().st_size <= 0:
        return False
    expected_hash = str(entry.get("sha256") or "").lower()
    if expected_hash and sha256_file(audio_path).lower() != expected_hash:
        return False
    sentences = entry.get("sentences") or []
    if len(sentences) != len(chunks):
        return False
    for sentence, chunk in zip(sentences, chunks):
        if str(sentence.get("text") or "") != str(chunk.get("text") or ""):
            return False
    return True


def write_manifest(out_dir: Path, manifest: dict[str, Any]) -> None:
    manifest_path = out_dir / "manifest.json"
    tmp = manifest_path.with_suffix(".json.tmp")
    manifest["chapters"] = sorted(manifest.get("chapters", []), key=lambda item: int(item.get("index", 0)))
    tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(manifest_path)


def read_existing_manifest(out_dir: Path) -> dict[str, Any]:
    manifest_path = out_dir / "manifest.json"
    if not manifest_path.is_file():
        return {}
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def previous_audio_format(previous: dict[int, dict[str, Any]]) -> str:
    for entry in previous.values():
        audio = str(entry.get("audio") or "").strip().lower()
        if audio.endswith(".mp3"):
            return "mp3"
        if audio.endswith(".wav"):
            return "wav"
    return ""


def generate(args: argparse.Namespace) -> Path:
    import numpy as np

    progress_enabled = bool(getattr(args, "progress", False))

    def progress(phase: str, message: str, percent: float | None = None, **extra: Any) -> None:
        if not progress_enabled:
            return
        payload: dict[str, Any] = {
            "phase": phase,
            "message": message,
        }
        if percent is not None:
            payload["percent"] = round(float(percent), 1)
        payload.update(extra)
        print("[jt-progress] " + json.dumps(payload, ensure_ascii=False), flush=True)

    progress("prepare", "正在读取书籍文件…", 2)
    book_path = Path(args.book).expanduser().resolve()
    if not book_path.is_file():
        raise RuntimeError(f"书籍不存在：{book_path}")
    if book_path.suffix.lower() not in (".epub", ".pdf"):
        raise RuntimeError("仅支持 EPUB 或 PDF")
    display_name = str(getattr(args, "book_name", "") or "").strip() or book_path.name
    out_root = Path(args.out).expanduser().resolve()
    out_dir = out_root / display_name
    out_dir.mkdir(parents=True, exist_ok=True)
    progress("parse", "正在解析章节与句子…", 4)
    chapters, _ = load_intro(book_path, args)
    book_sha256 = sha256_file(book_path)
    existing_manifest = read_existing_manifest(out_dir)
    existing_previous = existing_chapters(out_dir)
    resume_ok = bool(args.resume and existing_previous)
    if resume_ok:
        previous_voice = existing_manifest.get("voice") if isinstance(existing_manifest.get("voice"), dict) else {}
        previous_book = existing_manifest.get("book") if isinstance(existing_manifest.get("book"), dict) else {}
        previous_format = previous_audio_format(existing_previous)
        try:
            same_speed = abs(float(existing_manifest.get("speed", 0)) - float(args.speed)) < 1e-3
        except Exception:
            same_speed = False
        resume_ok = (
            str(existing_manifest.get("model") or "") == str(args.model)
            and str(existing_manifest.get("apiUrl") or "") == str(getattr(args, "api_url", "") or "")
            and str(previous_voice.get("id") or "") == str(args.voice_id)
            and same_speed
            and (not previous_format or previous_format == str(args.format).lower())
            and (not previous_book.get("sha256") or str(previous_book.get("sha256")) == book_sha256)
        )
        if not resume_ok:
            print("[info] 模型、音色、语速或书籍已变化，将重新生成全部章节", flush=True)
    previous = existing_previous if resume_ok else {}
    manifest: dict[str, Any] = {
        "schema": 1,
        "book": {
            "filename": display_name,
            "size": book_path.stat().st_size,
            "sha256": book_sha256,
            "version": args.book_version,
        },
        "voice": {
            "id": args.voice_id,
            "label": args.voice_label,
        },
        "model": args.model,
        "apiUrl": str(getattr(args, "api_url", "") or ""),
        "speed": float(args.speed),
        "sampleRate": 0,
        "chapters": [],
    }
    synth: MossSynth | None = None
    if resume_ok:
        # 先保留旧 manifest 中章节，稍后按顺序校验复用
        for index, entry in previous.items():
            manifest["chapters"].append(entry)
    total_chapters = len(chapters)
    countable_chunks = [
        len([chunk for chunk in (chapter.get("chunks") or []) if str(chunk.get("text") or "").strip()])
        for chapter in chapters
    ]
    total_chunks = sum(countable_chunks)
    done_chunks = 0

    def synth_percent() -> float:
        if total_chunks <= 0:
            return 90.0
        return 10.0 + 80.0 * min(1.0, done_chunks / total_chunks)

    progress("parse", f"已解析 {total_chapters} 章，共 {total_chunks} 句", 5,
             chapters=total_chapters, chunks=total_chunks)
    for position, chapter in enumerate(chapters):
        index = int(chapter["index"])
        chunks = chapter.get("chunks") or []
        chapter_chunks = countable_chunks[position]
        stem = f"{index:04d}"
        cached = previous.get(index) if resume_ok else None
        if chapter_cache_valid(cached, out_dir, chunks):
            print(f"[reuse] 第 {index + 1}/{total_chapters} 章 {chapter.get('title', '')}（{len(chunks)} 句）", flush=True)
            manifest["sampleRate"] = int(cached.get("sampleRate") or manifest.get("sampleRate") or 0)
            done_chunks += chapter_chunks
            progress("reuse", f"复用已完成章节：{chapter.get('title') or f'第 {index + 1} 章'}",
                     synth_percent(), chapterIndex=index, chapterTotal=total_chapters)
            continue
        if not chunks:
            # 无可朗读内容：保留空章节占位（客户端会跳过），不生成音频
            entry = {
                "index": index,
                "title": chapter.get("title") or f"第 {index + 1} 章",
                "href": chapter.get("href") or "",
                "audio": "",
                "durationMs": 0,
                "sha256": "",
                "sentences": [],
            }
            manifest["chapters"] = [c for c in manifest["chapters"] if int(c.get("index", -1)) != index]
            manifest["chapters"].append(entry)
            write_manifest(out_dir, manifest)
            continue
        if synth is None:
            progress("model", "正在加载 MOSS 模型（首次使用会自动下载模型文件，请耐心等待）…", 8,
                     chapterIndex=index, chapterTotal=total_chapters)
            synth = MossSynth(args)
            progress("model", f"模型已加载（device={synth.device}）", 10,
                     chapterIndex=index, chapterTotal=total_chapters)
        print(f"[synth] 第 {index + 1}/{total_chapters} 章 {chapter.get('title', '')}（{len(chunks)} 句）", flush=True)
        progress("chapter", f"正在合成第 {position + 1}/{total_chapters} 章：{chapter.get('title') or ''}",
                 synth_percent(), chapterIndex=index, chapterTotal=total_chapters)
        pieces: list[Any] = []
        sentences: list[dict[str, Any]] = []
        sample_rate = synth.sample_rate
        cursor_samples = 0
        channels = 1
        for chunk_index, chunk in enumerate(chunks):
            text = str(chunk.get("text") or "").strip()
            if not text:
                continue
            progress("synth",
                     f"正在合成第 {position + 1}/{total_chapters} 章：{chapter.get('title') or ''}（第 {chunk_index + 1}/{len(chunks)} 句）",
                     synth_percent(), chapterIndex=index, chapterTotal=total_chapters,
                     chunkIndex=chunk_index, chunkTotal=len(chunks))
            waveform, sr = synth.synthesize(text)
            sample_rate = int(sr or sample_rate or 24000)
            if waveform.size == 0:
                done_chunks += 1
                continue
            channels = max(channels, int(waveform.shape[0]))
            if waveform.shape[0] < channels:
                waveform = np.repeat(waveform, channels, axis=0)
            samples_in_chunk = int(waveform.shape[1])
            start_ms = round(cursor_samples * 1000.0 / sample_rate)
            end_ms = round((cursor_samples + samples_in_chunk) * 1000.0 / sample_rate)
            sentences.append({
                "text": text,
                "startMs": int(start_ms),
                "endMs": int(end_ms),
                "paragraphEnd": bool(chunk.get("paragraphEnd", False)),
            })
            pieces.append(waveform)
            cursor_samples += samples_in_chunk
            pause = 0.42 if chunk.get("paragraphEnd", False) else 0.12
            pause_samples = int(round(sample_rate * pause))
            if pause_samples > 0:
                pieces.append(np.zeros((channels, pause_samples), dtype=np.float32))
                cursor_samples += pause_samples
            done_chunks += 1
            progress("synth",
                     f"正在合成第 {position + 1}/{total_chapters} 章：{chapter.get('title') or ''}（第 {chunk_index + 1}/{len(chunks)} 句）",
                     synth_percent(), chapterIndex=index, chapterTotal=total_chapters,
                     chunkIndex=chunk_index, chunkTotal=len(chunks))
            if (chunk_index + 1) % 20 == 0:
                print(f"  - 已合成 {chunk_index + 1}/{len(chunks)} 句", flush=True)
        if not pieces:
            entry = {
                "index": index,
                "title": chapter.get("title") or f"第 {index + 1} 章",
                "href": chapter.get("href") or "",
                "audio": "",
                "durationMs": 0,
                "sha256": "",
                "sentences": [],
            }
            manifest["chapters"] = [c for c in manifest["chapters"] if int(c.get("index", -1)) != index]
            manifest["chapters"].append(entry)
            write_manifest(out_dir, manifest)
            continue
        # 统一声道数
        for i, piece in enumerate(pieces):
            if piece.shape[0] != channels:
                pieces[i] = np.repeat(piece, channels, axis=0)
        full = np.concatenate(pieces, axis=1).astype(np.float32)
        # 软限幅，避免拼接后峰值过载
        peak = float(np.max(np.abs(full))) if full.size else 0.0
        if peak > 0.97:
            full = full * (0.97 / peak)
        relative, audio_path = encode_chapter(full, sample_rate, out_dir, stem, args.format, args.speed)
        duration_ms = round(full.shape[1] * 1000.0 / sample_rate)
        entry = {
            "index": index,
            "title": chapter.get("title") or f"第 {index + 1} 章",
            "href": chapter.get("href") or "",
            "audio": relative,
            "durationMs": int(duration_ms),
            "sampleRate": int(sample_rate),
            "sha256": sha256_file(audio_path),
            "sentences": sentences,
        }
        manifest["sampleRate"] = int(sample_rate)
        manifest["chapters"] = [c for c in manifest["chapters"] if int(c.get("index", -1)) != index]
        manifest["chapters"].append(entry)
        write_manifest(out_dir, manifest)
        if getattr(synth, "torch", None) is not None:
            try:
                if synth.torch.cuda.is_available():
                    synth.torch.cuda.empty_cache()
            except Exception:
                pass
    valid_indices = {int(chapter["index"]) for chapter in chapters}
    manifest["chapters"] = [
        c for c in manifest.get("chapters", [])
        if int(c.get("index", -1)) in valid_indices
    ]
    manifest["chapters"] = sorted(manifest["chapters"], key=lambda item: int(item.get("index", 0)))
    write_manifest(out_dir, manifest)
    print(f"[done] manifest 已生成：{out_dir / 'manifest.json'}", flush=True)
    progress("generated", "音频已生成，准备上传到百度网盘…", 94,
             chapters=len(manifest["chapters"]), manifest=str(out_dir / "manifest.json"))
    if args.upload:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from upload import upload_directory

        upload_directory(out_dir, book_name=display_name, config_dir=args.config_dir)
        progress("uploaded", "已上传到百度网盘", 100)
    return out_dir


def main() -> None:
    parser = argparse.ArgumentParser(description="离线生成书籍听书音频（manifest.json + 分章音频）")
    parser.add_argument("--book", required=True, help="EPUB/PDF 文件路径")
    parser.add_argument("--book-name", default="", help="可选：覆盖输出目录名与 manifest 中的书籍文件名")
    parser.add_argument("--out", default="book-audio-out", help="输出根目录（其下会创建 <书名>/）")
    parser.add_argument("--model", default="OpenMOSS-Team/MOSS-TTS-Local-Transformer",
                        help="MOSS-TTS 模型 ID（如 OpenMOSS-Team/MOSS-TTS-Local-Transformer-v1.5、OpenMOSS-Team/MOSS-TTS）")
    parser.add_argument("--device", default="auto", help="auto/cuda/cpu")
    parser.add_argument("--dtype", default="auto", help="auto/float16/bfloat16/float32")
    parser.add_argument("--sample-rate", type=int, default=0, help="覆盖模型采样率（默认读取模型配置）")
    parser.add_argument("--api-url", default="", help="可选：OpenAI 兼容 /v1/audio/speech 接口地址（如 vLLM / llama.cpp server，用于 GGUF 低显存模式）")
    parser.add_argument("--api-voice", default="", help="API 模式的 voice 参数（默认使用 --voice-id）")
    parser.add_argument("--reference-audio", default="", help="3~10 秒参考音色音频（强烈建议提供，保持整书音色一致）")
    parser.add_argument("--voice-id", default="moss-default")
    parser.add_argument("--voice-label", default="MOSS 本地音色")
    parser.add_argument("--speed", type=float, default=1.0, help="生成语速（非 1.0 需要 ffmpeg 保持音高调整）")
    parser.add_argument("--format", choices=["wav", "mp3"], default="wav")
    parser.add_argument("--max-chars", type=int, default=MAX_CHUNK)
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--book-version", default="", help="可选：记录到 manifest 的书籍版本号")
    parser.add_argument("--load-in-4bit", action="store_true", help="4bit 量化加载（需 bitsandbytes，4~6GB 低显存推荐）")
    parser.add_argument("--offload", action="store_true", help="自动 offload 到 CPU 节省显存（需 accelerate；非 4bit 时 MOSS 自定义生成可能因多设备报错）")
    parser.add_argument("--resume", action="store_true", help="复用已完成且校验一致的章节")
    parser.add_argument("--upload", action="store_true", help="生成完成后自动上传到百度网盘 .db/书籍/audio/<书名>/")
    parser.add_argument("--progress", action="store_true", help="输出供客户端读取的结构化进度（[jt-progress] 行）")
    parser.add_argument("--config-dir", default="", help="百度网盘客户端配置目录（默认自动检测应用数据目录）")
    args = parser.parse_args()
    # 兼容 Windows 路径中的反斜杠与 UTF-8 输出
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    generate(args)


if __name__ == "__main__":
    main()
