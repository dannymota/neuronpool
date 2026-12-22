import hashlib
import json
import os
import re
import shutil
import struct

import gguf
import numpy as np
import torch
from gguf import quants

from methods import Unsupported

BLOCK = re.compile(r"^blk\.(\d+)\.")
KEPT_FILES = ("config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "tokenizer.model", "chat_template.jinja", "vocab.json", "merges.txt")


def swap_heads(values, heads):
    return values.reshape(heads, 2, values.shape[0] // heads // 2, *values.shape[1:]).swapaxes(1, 2).reshape(values.shape)


class Layouts:
    def __init__(self, reader, config):
        self.known = {tensor.name: tensor for tensor in reader.tensors}
        self.heads = getattr(config, "num_attention_heads", 1) or 1
        self.groups = getattr(config, "num_key_value_heads", None) or self.heads
        self.found = {}

    def choices(self, shape):
        out = {"same": lambda values: values, "raised": lambda values: values + 1}
        for label, heads in (("heads", self.heads), ("groups", self.groups)):
            if shape[0] % (2 * heads) == 0:
                out[label] = lambda values, heads=heads: swap_heads(values, heads)
        return out

    def of(self, name, weight):
        kind = BLOCK.sub("blk.N.", name)
        if kind not in self.found:
            tensor = self.known.get(name)
            if tensor is None:
                return None
            theirs = quants.dequantize(tensor.data, tensor.tensor_type).astype(np.float32)
            ours = weight()
            if theirs.shape != ours.shape:
                return None
            scores = {}
            for label, change in self.choices(ours.shape).items():
                gap = change(ours) - theirs
                scores[label] = float(np.sqrt((gap**2).mean()) / (np.sqrt((theirs**2).mean()) + 1e-9))
            best = min(scores, key=scores.get)
            self.found[kind] = (best, scores[best])
        best, gap = self.found[kind]
        return None if gap > 0.8 else best

    def change(self, label, values):
        return self.choices(values.shape)[label](values)


def name_map(arch, layers):
    kind = next((key for key, value in gguf.MODEL_ARCH_NAMES.items() if value == arch), None)
    if kind is None:
        return None
    names = gguf.get_tensor_name_map(kind, layers)
    return lambda name: names.get_name(name, try_suffixes=(".weight", ".bias"))


def copy_fields(reader, writer, wanted, skipped=()):
    for field in reader.fields.values():
        if field.name.startswith("GGUF.") or field.name in ("general.architecture", "general.file_type", *skipped) or not wanted(field.name):
            continue
        kind = field.types[0]
        inner = field.types[-1] if kind == gguf.GGUFValueType.ARRAY else None
        writer.add_key_value(field.name, field.contents(), kind, inner)


def close(writer):
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()


def write_adapter(trainer, reader, path, name, spare):
    arch = reader.fields["general.architecture"].contents()
    config = getattr(trainer.model.config, "text_config", trainer.model.config)
    named, layouts = name_map(arch, config.num_hidden_layers), Layouts(reader, config)
    writer = gguf.GGUFWriter(path, arch, use_temp_file=spare)
    writer.add_string("general.type", "adapter")
    writer.add_string("general.name", name)
    writer.add_string("adapter.type", "lora")
    writer.add_float32("adapter.lora.alpha", float(trainer.plan["rank"] * 2))
    written = 0
    for module_name, module in trainer.model.named_modules():
        if not hasattr(module, "lora_a"):
            continue
        target = named and named(f"{module_name}.weight")
        label = target and layouts.of(target, lambda: module.base.weight.detach().cpu().float().numpy())
        if not label or label == "raised":
            raise Unsupported("this kind of model can't be turned into a file the engine runs")
        a = trainer.shared[f"{module_name}.lora_a"].reshape(tuple(module.lora_a.shape))
        b = layouts.change(label, trainer.shared[f"{module_name}.lora_b"].reshape(tuple(module.lora_b.shape)))
        writer.add_tensor(f"{target}.lora_a", np.ascontiguousarray(a))
        writer.add_tensor(f"{target}.lora_b", np.ascontiguousarray(b))
        written += 1
    close(writer)
    return written


def packed(values):
    if values.ndim < 2 or values.shape[-1] % 32:
        return np.ascontiguousarray(values.astype(np.float32)), gguf.GGMLQuantizationType.F32
    return quants.quantize(np.ascontiguousarray(values.astype(np.float32)), gguf.GGMLQuantizationType.Q8_0), gguf.GGMLQuantizationType.Q8_0


def write_whole(trainer, reader, path, name, spare):
    fresh = trainer.plan.get("fresh")
    config = getattr(trainer.model.config, "text_config", trainer.model.config)
    arch = "qwen3" if fresh else reader.fields["general.architecture"].contents()
    named = name_map(arch, config.num_hidden_layers)
    writer = gguf.GGUFWriter(path, arch, use_temp_file=spare)
    if fresh:
        copy_fields(reader, writer, lambda key: key.startswith("tokenizer."), ("tokenizer.chat_template",))
        writer.add_block_count(fresh["layers"])
        writer.add_context_length(fresh["context"])
        writer.add_embedding_length(fresh["hidden"])
        writer.add_feed_forward_length(fresh["inner"])
        writer.add_head_count(fresh["heads"])
        writer.add_head_count_kv(fresh["groups"])
        writer.add_key_length(fresh["hidden"] // fresh["heads"])
        writer.add_value_length(fresh["hidden"] // fresh["heads"])
        writer.add_rope_freq_base(10000.0)
        writer.add_layer_norm_rms_eps(1e-6)
        writer.add_string("general.name", name)
    else:
        copy_fields(reader, writer, lambda key: not key.startswith(("split.", "quantize.")), ("general.name",))
        writer.add_string("general.name", name)
    writer.add_file_type(gguf.LlamaFileType.MOSTLY_Q8_0)
    layouts = None if fresh else Layouts(reader, config)
    done = set()
    for weight_name, weight in trainer.names.items():
        target = named and named(weight_name)
        if target is None:
            raise Unsupported("this kind of model can't be turned into a file the engine runs")
        target += weight_name[weight_name.rfind(".") :] if weight_name.endswith((".weight", ".bias")) else ""
        target = target.replace(".weight.weight", ".weight").replace(".bias.bias", ".bias")
        values = trainer.shared[weight_name].reshape(tuple(weight.shape))
        if layouts:
            label = layouts.of(target, lambda: values)
            if label is None:
                raise Unsupported("this kind of model can't be turned into a file the engine runs")
            values = layouts.change(label, values)
        data, kind = packed(values)
        writer.add_tensor(target, data, raw_dtype=kind)
        done.add(target)
    if layouts:
        tied = trainer.model.config.tie_word_embeddings
        for tensor in reader.tensors:
            if tensor.name in done:
                continue
            if tensor.name == "output.weight" and tied:
                continue
            writer.add_tensor(tensor.name, np.array(tensor.data), raw_dtype=tensor.tensor_type)
    close(writer)


def described(folder, name):
    path = os.path.join(folder, name)
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        while part := source.read(1 << 22):
            digest.update(part)
    return {"name": name, "size": os.path.getsize(path), "sha256": digest.hexdigest()}


def half(values, shape):
    return torch.from_numpy(values).view(shape).to(torch.bfloat16).contiguous()


def save_one_at_a_time(path, shapes, shared, notes):
    names = sorted(shapes)
    header, at = {"__metadata__": notes}, 0
    for name in names:
        size = 2 * int(np.prod(shapes[name], dtype=np.int64))
        header[name] = {"dtype": "BF16", "shape": list(shapes[name]), "data_offsets": [at, at + size]}
        at += size
    text = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    text += b" " * (-len(text) % 8)
    with open(path, "wb") as out:
        out.write(struct.pack("<Q", len(text)))
        out.write(text)
        for name in names:
            half(shared[name], shapes[name]).view(torch.int16).numpy().tofile(out)


def write(trainer, ask, spare=False):
    from safetensors.torch import save_file

    folder, name = ask["folder"], ask["name"]
    os.makedirs(folder, exist_ok=True)
    reader = gguf.GGUFReader(ask["engine_file"])
    files = []
    if trainer.plan["scope"] == "lora":
        write_adapter(trainer, reader, os.path.join(folder, "adapter.gguf"), name, spare)
        files.append({**described(folder, "adapter.gguf"), "part": "lora"})
        saved, targets = {}, set()
        for weight_name, weight in trainer.names.items():
            module, _, side = weight_name.rpartition(".")
            targets.add(module.rpartition(".")[2])
            saved[f"base_model.model.{module}.{'lora_A' if side == 'lora_a' else 'lora_B'}.weight"] = torch.from_numpy(trainer.shared[weight_name].copy()).view(tuple(weight.shape)).contiguous()
        save_file(saved, os.path.join(folder, "adapter_model.safetensors"))
        with open(os.path.join(folder, "adapter_config.json"), "w", encoding="utf-8") as out:
            json.dump({"peft_type": "LORA", "task_type": "CAUSAL_LM", "r": trainer.plan["rank"], "lora_alpha": trainer.plan["rank"] * 2, "lora_dropout": 0.0, "bias": "none", "fan_in_fan_out": False, "target_modules": sorted(targets), "base_model_name_or_path": ask.get("base", "")}, out, indent=2)
        files += [described(folder, "adapter_model.safetensors"), described(folder, "adapter_config.json")]
        return {"files": files}
    write_whole(trainer, reader, os.path.join(folder, "model.gguf"), name, spare)
    files.append({**described(folder, "model.gguf"), "part": "model"})
    trainer.model.config.to_json_file(os.path.join(folder, "config.json"))
    shapes = {key: tuple(weight.shape) for key, weight in trainer.names.items()}
    if spare:
        save_one_at_a_time(os.path.join(folder, "model.safetensors"), shapes, trainer.shared, {"format": "pt"})
    else:
        save_file({key: half(trainer.shared[key], shape) for key, shape in shapes.items()}, os.path.join(folder, "model.safetensors"), metadata={"format": "pt"})
    source = trainer.plan["tokenizer"]
    for file in KEPT_FILES:
        if os.path.exists(os.path.join(source, file)) and not os.path.exists(os.path.join(folder, file)):
            shutil.copyfile(os.path.join(source, file), os.path.join(folder, file))
    files += [described(folder, file) for file in ("model.safetensors", *KEPT_FILES) if os.path.exists(os.path.join(folder, file))]
    return {"files": files}
