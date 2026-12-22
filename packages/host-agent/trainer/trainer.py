import contextlib
import gc
import hashlib
import json
import math
import os
import re
import sys
import time
import traceback

os.environ.setdefault("PYTORCH_MPS_HIGH_WATERMARK_RATIO", "1.0")
os.environ.setdefault("PYTORCH_MPS_LOW_WATERMARK_RATIO", "0.8")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "true")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np
import torch
from torch import nn

import updates
import wire
from lessons import ExampleLessons, TextLessons
from methods import NEEDS_REFERENCE, SCORED_BY_LOSS, Method, Unsupported, answer_logprobs

LAYER = re.compile(r"\.layers\.(\d+)\.")
MEMORY_KEPT = 0.95
CHECK_ROWS = 8
CHECK_STRENGTH = 0.25


def seeded(name, seed, count, bound):
    key = int.from_bytes(hashlib.sha256(f"{seed}:{name}".encode()).digest()[:16], "little")
    raw = (np.random.PCG64(key).random_raw(count) >> np.uint64(40)).astype(np.float32)
    return (raw * np.float32(2**-23) - np.float32(1)) * np.float32(bound)


class LoraLinear(nn.Module):
    def __init__(self, base, rank, alpha, name, seed):
        super().__init__()
        self.base, self.scale, self.on = base, alpha / rank, True
        first = seeded(f"{name}.lora_a", seed, rank * base.in_features, 1 / math.sqrt(base.in_features))
        device = base.weight.device
        self.lora_a = nn.Parameter(torch.from_numpy(first).view(rank, base.in_features).to(device))
        self.lora_b = nn.Parameter(torch.zeros(base.out_features, rank, dtype=torch.float32, device=device))

    def forward(self, x):
        out = self.base(x)
        if not self.on:
            return out
        return out + (x.to(self.lora_a.dtype) @ self.lora_a.T @ self.lora_b.T).to(out.dtype) * self.scale


def add_lora(model, rank, alpha, seed):
    targets = [(name, module) for name, module in model.named_modules() if isinstance(module, nn.Linear) and LAYER.search(f".{name}.")]
    if not targets:
        raise Unsupported("this kind of model has no layers that can be tuned this way")
    for weight in model.parameters():
        weight.requires_grad_(False)
    for name, module in targets:
        parent = model.get_submodule(name.rpartition(".")[0])
        setattr(parent, name.rpartition(".")[2], LoraLinear(module, rank, alpha, name, seed))


def fresh_config(shape, vocab, ends):
    from transformers import Qwen3Config

    return Qwen3Config(
        vocab_size=vocab,
        hidden_size=shape["hidden"],
        intermediate_size=shape["inner"],
        num_hidden_layers=shape["layers"],
        num_attention_heads=shape["heads"],
        num_key_value_heads=shape["groups"],
        head_dim=shape["hidden"] // shape["heads"],
        max_position_embeddings=shape["context"],
        tie_word_embeddings=True,
        rope_theta=10000.0,
        rms_norm_eps=1e-6,
        bos_token_id=ends,
        eos_token_id=ends,
        architectures=["Qwen3ForCausalLM"],
    )


def fresh_weights(model, seed, layers):
    with torch.no_grad():
        for name, weight in model.named_parameters():
            if weight.ndim < 2:
                weight.copy_(torch.zeros_like(weight) if name.endswith("bias") else torch.ones_like(weight))
                continue
            spread = 0.02 / math.sqrt(2 * layers) if name.endswith(("o_proj.weight", "down_proj.weight")) else 0.02
            values = seeded(name, seed, weight.numel(), spread * math.sqrt(3))
            weight.copy_(torch.from_numpy(values).view(weight.shape))


def candidate_modes():
    modes = []
    if torch.cuda.is_available():
        if torch.cuda.is_bf16_supported():
            modes.append(("cuda", torch.bfloat16))
        modes.append(("cuda", torch.float32))
    if torch.backends.mps.is_available():
        modes += [("mps", torch.bfloat16), ("mps", torch.float32)]
    if hasattr(torch, "xpu") and torch.xpu.is_available():
        modes += [("xpu", torch.bfloat16), ("xpu", torch.float32)]
    only = os.environ.get("NEURONPOOL_TRAIN_DEVICE", "")
    return [mode for mode in modes if not only or mode[0] == only] + [("cpu", torch.float32)]


def precision_for(device, dtype):
    return contextlib.nullcontext() if dtype == torch.float32 else torch.autocast(device, dtype=dtype)


def probe(device, dtype):
    from transformers import AutoModelForCausalLM

    config = fresh_config({"hidden": 128, "inner": 256, "layers": 2, "heads": 4, "groups": 2, "context": 128}, 512, 0)
    model = AutoModelForCausalLM.from_config(config, attn_implementation="sdpa")
    fresh_weights(model, 7, 2)
    ids = torch.from_numpy((np.arange(4 * 64) * 37 % 512).reshape(4, 64)).long()
    model.to(device)
    ids = ids.to(device)
    with precision_for(device, dtype):
        chances, kept = answer_logprobs(model, ids, ids, torch.ones_like(ids))
        loss = -chances.sum() / kept.sum()
    loss.backward()
    slopes = torch.cat([weight.grad.float().flatten().cpu() for weight in model.parameters()])
    return float(loss.detach()), slopes


def trusted_modes(skip):
    wanted, slopes = probe("cpu", torch.float32)
    good = []
    for device, dtype in candidate_modes():
        if device == "cpu" and dtype == torch.float32:
            good.append((device, dtype))
            continue
        if f"{device}:{str(dtype)[6:]}" in skip:
            continue
        try:
            loss, mine = probe(device, dtype)
            same = float(torch.dot(mine, slopes) / (mine.norm() * slopes.norm()))
            if abs(loss - wanted) <= 0.01 * wanted and same > 0.995:
                good.append((device, dtype))
            else:
                say_log(f"{device} {dtype} was off: loss {loss:.4f} against {wanted:.4f}, direction {same:.4f}")
        except Exception as error:
            say_log(f"{device} {dtype} did not run: {error}")
    return good


def out_of_memory(error):
    return isinstance(error, torch.OutOfMemoryError) or "out of memory" in str(error).lower()


class Shape:
    def __init__(self, shape):
        self.shape = shape


class Kept:
    def __init__(self, config):
        self.config = config


STILL_POSSIBLE = ("finish", "save")


class Trainer:
    def __init__(self, plan):
        self.plan = plan
        self.length = plan["length"]
        self.settings = plan.get("settings", {})
        self.notes = {}
        self.shared, self.residual, self.whole = {}, {}, None
        self.queue, self.blocks, self.last = [], [], None
        self.teacher = self.frozen = None
        self.saving = False
        self.spent = False

    def note(self, name, value):
        total, count = self.notes.get(name, (0.0, 0))
        self.notes[name] = (total + float(value), count + 1)

    def precision(self):
        return precision_for(self.device, self.dtype)

    def load_model(self, folder, dtype):
        from transformers import AutoModelForCausalLM

        return AutoModelForCausalLM.from_pretrained(folder, dtype=dtype, attn_implementation="sdpa", local_files_only=True, trust_remote_code=False, use_safetensors=True)

    def prepare(self):
        from transformers import AutoTokenizer

        plan = self.plan
        torch.manual_seed(plan["seed"] + plan.get("salt", 0))
        modes = trusted_modes(plan.get("avoid", []))
        self.device, self.dtype = modes[0]
        self.tokenizer = AutoTokenizer.from_pretrained(plan["tokenizer"], local_files_only=True, trust_remote_code=False)
        end = self.tokenizer.eos_token_id
        self.filler = self.tokenizer.pad_token_id if self.tokenizer.pad_token_id is not None else end or 0
        if plan.get("fresh"):
            from transformers import AutoModelForCausalLM

            config = fresh_config(plan["fresh"], len(self.tokenizer), end or 0)
            self.model = AutoModelForCausalLM.from_config(config, attn_implementation="sdpa")
            fresh_weights(self.model, plan["seed"], plan["fresh"]["layers"])
        else:
            self.model = self.load_model(plan["model"], torch.float32 if plan["scope"] == "full" else self.dtype)
        self.model.config.use_cache = False
        ends = self.model.generation_config.eos_token_id if self.model.generation_config else None
        self.stops = set(ends if isinstance(ends, list) else [ends]) | {end}
        if plan["method"] == "pretrain":
            self.lessons = TextLessons(plan["data"], self.tokenizer, self.length)
        else:
            self.lessons = ExampleLessons(plan["data"]["path"], self.tokenizer, self.length, plan["seed"])
            closing = self.tokenizer(self.lessons.template.closing, add_special_tokens=False)["input_ids"]
            self.stops |= set(closing[:1])
        self.stops = [token for token in self.stops if token is not None]
        self.method = Method(plan["method"], self.settings, self)
        if plan["scope"] == "lora":
            add_lora(self.model, plan["rank"], plan["rank"] * 2, plan["seed"])
            self.names = {name: weight for name, weight in self.model.named_parameters() if weight.requires_grad}
        else:
            self.names = dict(self.model.named_parameters())
        for name, weight in self.names.items():
            self.shared[name] = weight.detach().to(torch.float32).cpu().numpy().reshape(-1).copy()
        self.sizes = {name: values.size for name, values in self.shared.items()}
        self.params = sum(weight.numel() for weight in self.model.parameters())
        self.share = self.fitting_share()
        self.settle()
        self.held = self.lessons.held_out(CHECK_ROWS)
        self.micro = self.fit()
        return self.mode()

    def fitting_share(self):
        memory = self.plan.get("memory", 0)
        if self.plan["scope"] != "full" or not memory:
            return 1.0
        left = memory * 0.75 - self.params * 2
        return max(0.05, min(1.0, left / (self.params * 14)))

    def trained_names(self):
        if self.share >= 1.0:
            return set(self.names)
        layers = sorted({int(match.group(1)) for name in self.names if (match := LAYER.search(f".{name}"))})
        count = max(1, int(len(layers) * self.share))
        start = self.plan.get("salt", 0) % len(layers)
        mine = {layers[(start + at) % len(layers)] for at in range(count)}
        return {name for name in self.names if (match := LAYER.search(f".{name}")) and int(match.group(1)) in mine}

    def settle(self):
        self.active = self.trained_names()
        for name, weight in self.names.items():
            weight.requires_grad_(name in self.active)
            if name not in self.active and self.dtype != torch.float32:
                weight.data = weight.data.to(self.dtype)
        self.model.to(self.device)
        self.model.train()
        mine = [self.names[name] for name in sorted(self.active)]
        rate, decay = self.plan["rate"], self.settings.get("decay", 0.05 if self.plan["method"] == "pretrain" else 0.0)
        groups = [{"params": [w for w in mine if w.ndim > 1], "weight_decay": decay}, {"params": [w for w in mine if w.ndim < 2], "weight_decay": 0.0}]
        self.optimizer = torch.optim.AdamW([group for group in groups if group["params"]], lr=rate, betas=(0.9, 0.95 if self.plan["method"] == "pretrain" else 0.999))
        if self.plan["method"] in NEEDS_REFERENCE and self.plan["scope"] == "full" and self.frozen is None:
            self.frozen = self.load_model(self.plan["model"], self.dtype).to(self.device).eval().requires_grad_(False)
        if self.plan["method"] == "distill" and self.teacher is None:
            self.teacher = self.load_model(self.plan["teacher"], self.dtype).to(self.device).eval().requires_grad_(False)

    @contextlib.contextmanager
    def reference(self):
        if self.frozen is not None:
            yield self.frozen
            return
        tuned = [module for module in self.model.modules() if isinstance(module, LoraLinear)]
        for module in tuned:
            module.on = False
        try:
            yield self.model
        finally:
            for module in tuned:
                module.on = True

    def clear(self):
        if self.optimizer is not None:
            self.optimizer.zero_grad(set_to_none=True)
        gc.collect()
        if self.device == "cuda":
            torch.cuda.empty_cache()
        if self.device == "mps":
            torch.mps.empty_cache()

    def rows_that_fit(self):
        batch = self.plan["batch"]
        if self.device != "cpu":
            return batch
        config = getattr(self.model.config, "text_config", self.model.config)
        each = self.length * config.hidden_size * config.num_hidden_layers * 80 + self.length * config.vocab_size * 8
        free = max(1, self.plan.get("memory", 8e9) * 0.5 - self.params * 4)
        return max(1, min(batch, int(free // each)))

    def fit(self):
        rows = self.rows_that_fit()
        doubled = 2 if self.plan["method"] in ("dpo", "orpo", "simpo") else 1
        while True:
            begun = time.monotonic()
            try:
                ids = torch.full((rows * doubled, self.length), self.filler, dtype=torch.long, device=self.device)
                with self.precision():
                    chances, kept = answer_logprobs(self.model, ids, ids, torch.ones_like(ids))
                    loss = -chances.sum() / kept.sum()
                loss.backward()
                self.pace = (time.monotonic() - begun) * max(1, self.plan["batch"] / rows)
                self.clear()
                return rows
            except Exception as error:
                if not out_of_memory(error):
                    raise
            self.clear()
            if rows > 1:
                rows //= 2
            elif not self.saving:
                self.saving = True
                self.model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
                self.model.enable_input_require_grads()
            elif self.plan["scope"] == "full" and len(self.active) > 12:
                self.share = self.share / 2
                self.settle()
            else:
                raise MemoryError("not enough memory")

    def mode(self):
        return {
            "device": self.device,
            "precision": str(self.dtype)[6:],
            "rows": self.micro,
            "share": round(len([1 for name in self.active]) / len(self.names), 3),
            "params": self.params,
            "trained": sum(self.sizes.values()),
            "torch": torch.__version__,
            "pace": round(self.pace, 4),
            "fingerprint": updates.fingerprint(self.shared),
        }

    def score(self):
        return self.score_of(self.held)

    def score_of(self, examples):
        by_loss = self.plan["method"] in SCORED_BY_LOSS
        rows = [self.method.rows(example) if by_loss else self.method.check_row(example) for example in examples]
        total = count = 0.0
        notes, self.notes = self.notes, {}
        self.model.eval()
        with torch.no_grad(), self.precision():
            for at in range(0, len(rows), self.micro):
                part = rows[at : at + self.micro]
                loss, size = self.method.loss(part) if by_loss else self.method.likely(part)
                total, count = total + float(loss) * size, count + size
        self.model.train()
        self.notes = notes
        return total / max(1.0, count)

    def rate_at(self, progress):
        warm = 0.05 if self.plan["method"] == "pretrain" else 0.1
        if progress < warm:
            return (progress + 0.01) / (warm + 0.01)
        return 0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(1.0, (progress - warm) / (1 - warm))))

    def take(self, count):
        while len(self.queue) < count and self.blocks:
            self.last = self.blocks.pop(0)
            self.used.append(self.last)
            self.queue += [self.method.rows(example) for example in self.lessons.block(self.last)]
        rows, self.queue = self.queue[:count], self.queue[count:]
        return rows

    def step(self):
        rows = self.take(self.plan["batch"])
        if not rows:
            return None
        weight, total, at = 0, 0.0, 0
        while at < len(rows):
            part = rows[at : at + self.micro]
            try:
                with self.precision():
                    loss, count = self.method.loss(part)
                if torch.is_tensor(loss):
                    (loss * count).backward()
                    loss = float(loss.detach())
                if loss is not None:
                    total += loss * count
                weight, at = weight + count, at + len(part)
            except Exception as error:
                if not out_of_memory(error) or self.micro == 1:
                    raise
                self.micro //= 2
                self.clear()
                weight, total, at = 0, 0.0, 0
        mine = [w for group in self.optimizer.param_groups for w in group["params"]]
        for value in mine:
            if value.grad is not None:
                value.grad.div_(max(1, weight))
        size = float(nn.utils.clip_grad_norm_(mine, 1.0))
        if math.isfinite(size):
            self.optimizer.step()
        else:
            self.broken += 1
        self.optimizer.zero_grad(set_to_none=True)
        return total, weight

    def train(self, ask):
        self.blocks = list(ask["blocks"])
        self.used, self.broken, self.notes = [], 0, {}
        checked = self.score()
        start, end = ask["progress"]
        begun, steps, total, weight = time.monotonic(), 0, 0.0, 0
        while True:
            spent = steps / ask["steps"] if ask.get("steps") else (time.monotonic() - begun) / ask["seconds"]
            if steps and spent >= 1:
                break
            for group in self.optimizer.param_groups:
                group["lr"] = self.plan["rate"] * self.rate_at(start + (end - start) * min(1.0, spent))
            made = self.step()
            if made is None:
                break
            steps, total, weight = steps + 1, total + made[0], weight + made[1]
        seconds = time.monotonic() - begun
        if self.broken > max(2, steps // 4):
            raise FloatingPointError("the numbers went wrong")
        self.whole = self.changes(end)
        norm = math.sqrt(sum(float((values.double() ** 2).sum()) for values in self.whole.values()))
        answer = {
            "weight": weight,
            "steps": steps,
            "loss": total / max(1, weight),
            "check": checked,
            "pace": round(seconds / max(1, steps), 4),
            "used": len(self.used),
            "blocks": self.used or ([] if self.last is None else [self.last]),
            "norm": norm,
            "notes": {name: value / count for name, (value, count) in self.notes.items()},
        }
        if not math.isfinite(norm):
            raise FloatingPointError("the numbers went wrong")
        if ask.get("path"):
            keep = updates.choose_keep([self.sizes[name] for name in self.whole], ask["budget"])
            digest = updates.write_update(ask["path"], self.whole, keep)
            answer["update"] = {"size": os.path.getsize(ask["path"]), "sha256": digest, "path": ask["path"], "keep": keep}
        return answer

    def changes(self, progress):
        out = {}
        for name in sorted(self.active):
            now = self.names[name].detach().to(torch.float32).cpu().reshape(-1)
            change = torch.from_numpy(self.shared[name]) - now
            if name in self.residual and progress > 0.05:
                change = change + self.residual[name] * MEMORY_KEPT
            out[name] = change
        return out

    def check(self, ask):
        examples = []
        for number in ask["blocks"]:
            left, self.lessons.left = getattr(self.lessons, "left", None), []
            examples += self.lessons.block(number)
            self.lessons.left = left
        picks = np.random.PCG64(ask["seed"]).random_raw(len(examples)) if examples else []
        examples = [examples[at] for at in np.argsort(picks, kind="stable")[:CHECK_ROWS]]
        try:
            self.refresh()
            before = self.score_of(examples)
            strength = np.float32(ask.get("strength", CHECK_STRENGTH))
            with torch.no_grad():
                for name, places, values in updates.read_update(ask["path"], self.sizes):
                    moved = self.shared[name].copy()
                    if places is None:
                        moved = moved - values * strength
                    else:
                        moved[places] = moved[places] - values * strength
                    self.names[name].copy_(torch.from_numpy(moved).view(self.names[name].shape))
            after = self.score_of(examples)
        finally:
            self.refresh()
        return {"before": before, "after": after}

    def keep_rest(self, sent, refused):
        if refused:
            self.whole, self.residual = None, {}
        if self.whole is None:
            return
        self.residual = self.whole
        if sent:
            for name, places, values in updates.read_update(sent, self.sizes):
                if places is None:
                    self.residual[name] = self.residual[name] - torch.from_numpy(values.copy())
                else:
                    self.residual[name][torch.from_numpy(places)] -= torch.from_numpy(values)
        self.whole = None

    def refresh(self):
        with torch.no_grad():
            for name, weight in self.names.items():
                weight.copy_(torch.from_numpy(self.shared[name]).view(weight.shape))
        return {"fingerprint": updates.fingerprint(self.shared)}

    def apply(self, ask):
        self.keep_rest(ask.get("sent"), ask.get("refused", False))
        for turn in ask["turns"]:
            updates.combine(self.shared, [(item["path"], item["weight"], item.get("scale", 1.0)) for item in turn])
        return self.refresh()

    def alone(self, _):
        for name in self.active:
            self.shared[name] = self.names[name].detach().to(torch.float32).cpu().numpy().reshape(-1).copy()
        self.whole, self.residual = None, {}
        return {"fingerprint": updates.fingerprint(self.shared)}

    def load(self, ask):
        self.shared = updates.read_weights(ask["paths"], self.sizes) if ask["paths"] else {name: values.copy() for name, values in self.beginning().items()}
        self.residual, self.whole = {}, None
        return self.refresh()

    def beginning(self):
        if self.plan["scope"] == "lora":
            return {name: self.first_values(name) for name in self.names}
        if self.plan.get("fresh"):
            from transformers import AutoModelForCausalLM

            model = AutoModelForCausalLM.from_config(self.model.config, attn_implementation="sdpa")
            fresh_weights(model, self.plan["seed"], self.plan["fresh"]["layers"])
        else:
            model = self.load_model(self.plan["model"], torch.float32)
        return {name: weight.detach().to(torch.float32).numpy().reshape(-1) for name, weight in model.named_parameters() if name in self.names}

    def first_values(self, name):
        owner, _, part = name.rpartition(".")
        size = self.sizes[name]
        if part == "lora_b":
            return np.zeros(size, dtype=np.float32)
        width = self.model.get_submodule(owner).base.in_features
        return seeded(f"{owner}.lora_a", self.plan["seed"], size, 1 / math.sqrt(width))

    def save(self, ask):
        return {"pieces": updates.write_weights(ask["folder"], self.shared, ask["piece"]), "fingerprint": updates.fingerprint(self.shared)}

    def release(self):
        self.spent = True
        self.optimizer = None
        self.residual, self.whole, self.queue = {}, None, []
        if self.plan["scope"] != "lora":
            self.names = {name: Shape(tuple(weight.shape)) for name, weight in self.names.items()}
            self.model = Kept(self.model.config)
        self.clear()

    def finish(self, ask):
        import results

        self.frozen = self.teacher = None
        self.clear()
        if not self.spent:
            try:
                return results.write(self, ask, False)
            except Exception as error:
                if failure(error) != "no_memory":
                    raise
                say_log(f"writing the result ran out of memory, trying again with less: {error}")
            self.release()
        return results.write(self, ask, True)


def say_log(line):
    print(line, file=sys.stderr, flush=True)


def failure(error):
    if isinstance(error, MemoryError) or out_of_memory(error):
        return "no_memory"
    if isinstance(error, FloatingPointError):
        return "bad_numbers"
    if isinstance(error, (Unsupported, NotImplementedError)):
        return "unsupported"
    return "failed"


def main():
    held = {}

    def answer(ask):
        if ask["do"] == "prepare":
            held["trainer"] = Trainer(ask["plan"])
            return held["trainer"].prepare()
        if held["trainer"].spent and ask["do"] not in STILL_POSSIBLE:
            say_log("the model was given up to write the result")
            sys.exit(3)
        return getattr(held["trainer"], ask["do"])(ask)

    wire.serve(answer, failure)


if __name__ == "__main__":
    main()
