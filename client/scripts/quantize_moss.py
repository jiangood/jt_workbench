#!/usr/bin/env python3
"""把 MOSS-TTS-Nano / Audio-Tokenizer 的 FP32 ONNX 模型动态量化为 INT8。

- 先折叠权重上的 Identity 节点，让所有共享同一权重的 MatMul 都能被量化（本地解码器可省约 28MB）。
- 使用 onnxruntime.quantization.quantize_dynamic(per_channel=True, QInt8) 量化 MatMul/Conv/Gather 权重。
- 将多个模型共享的权重复用到同一个外部数据文件（按内容 SHA-256 去重），
  保持原始 .onnx / .data 文件名不变，端侧加载逻辑无需改动。
"""
import argparse
import gc
import hashlib
import os
import shutil
import tempfile
from collections import OrderedDict
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
from onnx.external_data_helper import set_external_data
from onnxruntime.quantization import QuantType, quantize_dynamic

# (输出外部数据文件名, [(相对路径模型, 原始模型相对 input-dir 的路径)])
GROUPS = [
    (
        "moss_tts_global_shared.data",
        [
            (
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx",
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx",
            ),
            (
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx",
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx",
            ),
        ],
    ),
    (
        "moss_tts_local_shared.data",
        [
            (
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx",
                "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx",
            ),
        ],
    ),
    (
        "moss_audio_tokenizer_decode_shared.data",
        [
            (
                "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx",
                "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx",
            ),
        ],
    ),
]

EXTERNAL_THRESHOLD = 1024


def log(*args):
    print("[quantize-moss]", *args, flush=True)


def fold_initializer_identities(model: onnx.ModelProto) -> int:
    """把 input 为 initializer 的 Identity 节点直接合并到消费者输入，保持语义不变。"""
    init_names = {t.name for t in model.graph.initializer}
    remap = {}
    for node in model.graph.node:
        if node.op_type == "Identity" and len(node.input) == 1 and node.input[0] in init_names:
            remap[node.output[0]] = node.input[0]
    if not remap:
        return 0

    def resolve(name, depth=0):
        seen = set()
        while name in remap and name not in seen:
            seen.add(name)
            name = remap[name]
        return name

    kept = []
    for node in model.graph.node:
        if node.op_type == "Identity" and len(node.input) == 1 and node.input[0] in init_names:
            continue
        for i, name in enumerate(node.input):
            if name in remap:
                node.input[i] = resolve(name)
        kept.append(node)
    del model.graph.node[:]
    model.graph.node.extend(kept)
    return len(remap)


def tensor_bytes(tensor: TensorProto) -> bytes:
    arr = numpy_helper.to_array(tensor)
    arr = np.ascontiguousarray(arr)
    return arr.tobytes(order="C")


def write_shared_initializers(
    model: onnx.ModelProto,
    data_file,
    dedupe: dict,
    location: str,
):
    """把模型 initializer 写入共享外部数据文件（按内容去重），大张量改为 external 引用。"""
    for idx, tensor in enumerate(model.graph.initializer):
        if tensor.data_type == TensorProto.STRING:
            continue
        data = tensor_bytes(tensor)
        if len(data) >= EXTERNAL_THRESHOLD:
            digest = hashlib.sha256(data).digest()
            entry = dedupe.get(digest)
            if entry is None:
                offset = data_file.tell()
                data_file.write(data)
                entry = (offset, len(data))
                dedupe[digest] = entry
            offset, length = entry
            new_tensor = TensorProto()
            new_tensor.name = tensor.name
            new_tensor.data_type = tensor.data_type
            new_tensor.dims.extend(tensor.dims)
            if tensor.doc_string:
                new_tensor.doc_string = tensor.doc_string
            # onnx 的 set_external_data 要求先有 raw_data，设置后再清空，避免把权重重复写进 .onnx
            new_tensor.raw_data = b"\x00"
            set_external_data(new_tensor, location=location, offset=offset, length=length)
            new_tensor.ClearField("raw_data")
        else:
            new_tensor = helper.make_tensor(
                tensor.name,
                tensor.data_type,
                list(tensor.dims),
                data,
                raw=True,
            )
            if tensor.doc_string:
                new_tensor.doc_string = tensor.doc_string
        model.graph.initializer[idx].CopyFrom(new_tensor)


def quantize_group(input_dir: Path, output_dir: Path, data_name: str, models, tmp_dir: Path):
    data_path = output_dir / (Path(models[0][0]).parent) / data_name
    data_path.parent.mkdir(parents=True, exist_ok=True)
    dedupe = {}
    with open(data_path, "wb") as data_file:
        for index, (rel_out, rel_src) in enumerate(models):
            src_path = input_dir / rel_src
            if not src_path.is_file():
                raise FileNotFoundError(f"缺少源模型文件：{src_path}")
            log(f"量化 {rel_src}")
            model = onnx.load(str(src_path), load_external_data=True)
            folded = fold_initializer_identities(model)
            if folded:
                log(f"  折叠 Identity 节点 {folded} 个")
            temp_model = tmp_dir / f"quant_{data_name}_{index}.onnx"
            quantize_dynamic(
                model,
                str(temp_model),
                weight_type=QuantType.QInt8,
                per_channel=True,
                reduce_range=False,
                use_external_data_format=True,
                # 不量化 Conv：导出到 Mobile / ORT CPU 的 ConvInteger 缺少可用内核
                op_types_to_quantize=["MatMul", "Gather"],
            )
            del model
            gc.collect()
            quantized = onnx.load(str(temp_model), load_external_data=True)
            write_shared_initializers(quantized, data_file, dedupe, data_name)
            out_path = output_dir / rel_out
            out_path.parent.mkdir(parents=True, exist_ok=True)
            onnx.save_model(quantized, str(out_path))
            del quantized
            gc.collect()
            # 清理 quantize_dynamic 产生的临时外部数据文件
            for candidate in (
                Path(str(temp_model) + ".data"),
                Path(str(temp_model) + ".bin"),
                temp_model,
            ):
                if candidate.exists():
                    candidate.unlink()
    log(f"  {data_name}: {data_path.stat().st_size / 1024 / 1024:.1f} MB（去重后）")
    return data_path.stat().st_size


def verify_outputs(output_dir: Path):
    for group in GROUPS:
        for rel_out, _ in group[1]:
            path = output_dir / rel_out
            if not path.is_file():
                raise RuntimeError(f"输出模型不存在：{path}")
            model = onnx.load(str(path), load_external_data=False)
            ext_names = {
                entry.value
                for tensor in model.graph.initializer
                if tensor.data_location == TensorProto.EXTERNAL
                for entry in tensor.external_data
                if entry.key == "location"
            }
            if len(ext_names) > 1:
                raise RuntimeError(f"{rel_out} 引用了多个外部数据文件：{sorted(ext_names)}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()

    input_dir = Path(args.input_dir).resolve()
    output_dir = Path(args.output_dir).resolve()
    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True)

    with tempfile.TemporaryDirectory(prefix="moss-quant-") as tmp:
        tmp_dir = Path(tmp)
        total = 0
        for data_name, models in GROUPS:
            total += quantize_group(input_dir, output_dir, data_name, models, tmp_dir)
    verify_outputs(output_dir)
    log(f"量化完成，外部数据合计 {total / 1024 / 1024:.1f} MB")


if __name__ == "__main__":
    main()
