import json
import math
import re

import torch
import torch.nn.functional as F

from lessons import IGNORE, pad, question_of

PREFERENCE = ("dpo", "orpo", "simpo")
NEEDS_REFERENCE = ("dpo", "kto")
SCORED_BY_LOSS = ("pretrain", "sft", "kto", *PREFERENCE)


class Unsupported(Exception):
    pass


def answer_logprobs(model, ids, labels, seen):
    logits = model(input_ids=ids, attention_mask=seen, use_cache=False).logits[:, :-1]
    targets = labels[:, 1:]
    flat = F.cross_entropy(logits.reshape(-1, logits.size(-1)).float(), targets.reshape(-1), ignore_index=IGNORE, reduction="none")
    return -flat.view(targets.shape), targets != IGNORE


def summed(model, rows, device):
    ids, labels, seen = pad(rows, device)
    chances, kept = answer_logprobs(model, ids, labels, seen)
    return chances.sum(1), kept.sum(1).clamp(min=1)


def checked(answer, example):
    want = str(example.get("answer", "")).strip()
    said = answer.strip()
    check = example.get("check", "contains")
    if check == "exact":
        return float(said.lower() == want.lower())
    if check == "number":
        found = re.findall(r"-?\d[\d,]*\.?\d*", said)
        try:
            return float(bool(found) and math.isclose(float(found[-1].replace(",", "")), float(want.replace(",", "")), rel_tol=1e-6))
        except ValueError:
            return 0.0
    if check == "json":
        try:
            json.loads(said)
            return 1.0
        except ValueError:
            return 0.0
    if check == "short":
        limit = float(want or 50)
        return max(0.0, 1.0 - max(0, len(said.split()) - limit) / limit)
    return float(want.lower() in said.lower())


class Method:
    def __init__(self, name, settings, trainer):
        self.name, self.settings, self.trainer = name, settings, trainer

    def rows(self, example):
        lessons = self.trainer.lessons
        if self.name in ("pretrain", "sft") or "ids" in example:
            return example if "ids" in example else lessons.pair(example, example.get("answer", example.get("completion")))
        if self.name == "kto":
            return {**lessons.pair(example, example.get("completion", example.get("answer"))), "good": bool(example.get("good", True))}
        if self.name in PREFERENCE:
            return {"chosen": lessons.pair(example, example["chosen"]), "rejected": lessons.pair(example, example["rejected"])}
        return example

    def check_row(self, example):
        if "ids" in example:
            return example
        answer = next((example[key] for key in ("chosen", "answer", "completion") if example.get(key)), None)
        row = self.trainer.lessons.pair(example, answer)
        return row if answer else {"ids": row["ids"], "labels": row["ids"]}

    def loss(self, rows):
        return getattr(self, f"{self.name}_loss")(rows)

    def likely(self, rows):
        ids, labels, seen = pad(rows, self.trainer.device)
        chances, kept = answer_logprobs(self.trainer.model, ids, labels, seen)
        count = int(kept.sum())
        return -chances.sum() / max(1, count), count

    def pretrain_loss(self, rows):
        return self.likely(rows)

    def sft_loss(self, rows):
        return self.likely(rows)

    def both(self, rows):
        together = [row["chosen"] for row in rows] + [row["rejected"] for row in rows]
        totals, counts = summed(self.trainer.model, together, self.trainer.device)
        half = len(rows)
        return totals[:half], totals[half:], counts[:half], counts[half:]

    def referenced(self, rows):
        with torch.no_grad(), self.trainer.reference() as model:
            return summed(model, rows, self.trainer.device)[0]

    def dpo_loss(self, rows):
        chosen, rejected, _, _ = self.both(rows)
        before = self.referenced([row["chosen"] for row in rows] + [row["rejected"] for row in rows])
        half = len(rows)
        beta = self.settings.get("beta", 0.1)
        margin = beta * ((chosen - before[:half]) - (rejected - before[half:]))
        self.trainer.note("right", (chosen > rejected).float().mean())
        return -F.logsigmoid(margin).mean(), half

    def orpo_loss(self, rows):
        chosen, rejected, good, bad = self.both(rows)
        good_mean, bad_mean = chosen / good, rejected / bad
        odds = (good_mean - bad_mean) - (torch.log1p(-torch.exp(good_mean).clamp(max=0.999999)) - torch.log1p(-torch.exp(bad_mean).clamp(max=0.999999)))
        self.trainer.note("right", (good_mean > bad_mean).float().mean())
        return (-good_mean - self.settings.get("beta", 0.1) * F.logsigmoid(odds)).mean(), len(rows)

    def simpo_loss(self, rows):
        chosen, rejected, good, bad = self.both(rows)
        good_mean, bad_mean = chosen / good, rejected / bad
        self.trainer.note("right", (good_mean > bad_mean).float().mean())
        pull = -F.logsigmoid(self.settings.get("beta", 2.5) * (good_mean - bad_mean - self.settings.get("margin", 0.2))).mean()
        return pull - 0.1 * good_mean.mean(), len(rows)

    def kto_loss(self, rows):
        totals, _ = summed(self.trainer.model, rows, self.trainer.device)
        gain = totals - self.referenced(rows)
        beta = self.settings.get("beta", 0.1)
        anchor = gain.detach().mean().clamp(min=0)
        good = torch.tensor([row["good"] for row in rows], device=gain.device)
        self.trainer.note("right", ((gain > 0) == good).float().mean())
        return torch.where(good, 1 - torch.sigmoid(beta * (gain - anchor)), 1 - torch.sigmoid(beta * (anchor - gain))).mean(), len(rows)

    def written(self, examples, tries, warmth):
        trainer = self.trainer
        tokenizer, template = trainer.tokenizer, trainer.lessons.template
        asks = [(example, tokenizer(template.question(question_of(example)), add_special_tokens=False)["input_ids"][-trainer.length // 2 :]) for example in examples for _ in range(tries)]
        out = []
        trainer.model.eval()
        group = max(1, trainer.micro * 4)
        for start in range(0, len(asks), group):
            part = asks[start : start + group]
            longest = max(len(ask) for _, ask in part)
            ids = torch.tensor([[trainer.filler] * (longest - len(ask)) + ask for _, ask in part], device=trainer.device)
            seen = torch.tensor([[0] * (longest - len(ask)) + [1] * len(ask) for _, ask in part], device=trainer.device)
            with torch.no_grad(), trainer.precision():
                made = trainer.model.generate(
                    ids,
                    attention_mask=seen,
                    max_new_tokens=self.settings.get("answer_tokens", 64),
                    do_sample=True,
                    use_cache=True,
                    temperature=warmth,
                    top_k=0,
                    top_p=1.0,
                    pad_token_id=trainer.filler,
                    eos_token_id=trainer.stops,
                )
            for (example, ask), row in zip(part, made[:, longest:].tolist()):
                end = next((at + 1 for at, token in enumerate(row) if token in trainer.stops), len(row))
                out.append((example, {"ids": ask + row[:end], "labels": [IGNORE] * len(ask) + row[:end]}, tokenizer.decode(row[:end], skip_special_tokens=True)))
        trainer.model.train()
        return out

    def grpo_loss(self, examples):
        tries = self.settings.get("tries", 6)
        made = self.written(examples, tries, 1.0)
        rewards = torch.tensor([checked(text, example) for example, _, text in made], device=self.trainer.device).view(-1, tries)
        self.trainer.note("reward", rewards.mean())
        edge = ((rewards - rewards.mean(1, keepdim=True)) / (rewards.std(1, keepdim=True) + 1e-4)).view(-1)
        useful = [at for at in range(len(made)) if abs(float(edge[at])) > 1e-6]
        if not useful:
            return None, len(examples)
        loss = 0.0
        for start in range(0, len(useful), max(1, self.trainer.micro)):
            part = useful[start : start + max(1, self.trainer.micro)]
            totals, counts = summed(self.trainer.model, [made[at][1] for at in part], self.trainer.device)
            piece = -(edge[part] * totals / counts).sum() / len(made)
            if torch.is_grad_enabled():
                (piece * len(examples)).backward()
            loss += float(piece.detach())
        return loss, len(examples)

    def distill_loss(self, examples):
        taught = [example.get("answer", example.get("completion")) for example in examples]
        if all(taught):
            rows = [self.trainer.lessons.pair(example, answer) for example, answer in zip(examples, taught)]
        else:
            rows = [row for _, row, _ in self.written(examples, 1, 1.0)]
        ids, labels, seen = pad(rows, self.trainer.device)
        kept = labels[:, 1:] != IGNORE
        if not bool(kept.any()):
            return None, len(examples)
        mine = self.trainer.model(input_ids=ids, attention_mask=seen, use_cache=False).logits[:, :-1][kept].float()
        with torch.no_grad():
            theirs = self.trainer.teacher(input_ids=ids, attention_mask=seen, use_cache=False).logits[:, :-1][kept].float()
        width = min(mine.size(-1), theirs.size(-1))
        mine, theirs = F.log_softmax(mine[:, :width], -1), F.log_softmax(theirs[:, :width], -1)
        gap = F.kl_div(mine, theirs, log_target=True, reduction="sum") if all(taught) else F.kl_div(theirs, mine, log_target=True, reduction="sum")
        count = int(kept.sum())
        return gap / count, count
