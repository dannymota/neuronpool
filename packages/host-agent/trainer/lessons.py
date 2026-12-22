import io
import json
import random
import time
import urllib.request

import torch

IGNORE = -100
ROWS = 256
HELD_ROWS = 128
EXAMPLES = 16


class RemoteFile(io.RawIOBase):
    def __init__(self, url, size):
        self.url, self.size, self.at = url, size, 0

    def readable(self):
        return True

    def seekable(self):
        return True

    def seek(self, offset, whence=0):
        self.at = offset if whence == 0 else self.at + offset if whence == 1 else self.size + offset
        return self.at

    def tell(self):
        return self.at

    def read(self, count=-1):
        end = self.size if count is None or count < 0 else min(self.size, self.at + count)
        if end <= self.at:
            return b""
        ask = urllib.request.Request(self.url, headers={"range": f"bytes={self.at}-{end - 1}", "user-agent": "neuronpool"})
        for attempt in range(5):
            try:
                with urllib.request.urlopen(ask, timeout=60) as answer:
                    data = answer.read()
                break
            except OSError:
                if attempt == 4:
                    raise
                time.sleep(2**attempt)
        self.at += len(data)
        return data


class ParquetText:
    def __init__(self, source, column):
        import pyarrow.parquet as parquet

        self.file = parquet.ParquetFile(source, buffer_size=1 << 20)
        self.column = column
        self.starts, total = [], 0
        for group in range(self.file.metadata.num_row_groups):
            self.starts.append(total)
            total += self.file.metadata.row_group(group).num_rows
        self.total = total
        self.group, self.rows = -1, []

    def text(self, start, stop):
        out = []
        for group, first in enumerate(self.starts):
            last = self.starts[group + 1] if group + 1 < len(self.starts) else self.total
            if last <= start or first >= stop:
                continue
            if group != self.group:
                self.rows = self.file.read_row_group(group, columns=[self.column]).column(0).to_pylist()
                self.group = group
            out.extend(self.rows[max(0, start - first) : stop - first])
        return [row for row in out if row]


class PlainText:
    def __init__(self, path, column):
        if path.endswith((".jsonl", ".json")):
            with open(path, encoding="utf-8", errors="replace") as source:
                self.rows = [str(json.loads(line).get(column, "")) for line in source if line.strip()]
        else:
            with open(path, encoding="utf-8", errors="replace") as source:
                self.rows = [part for part in source.read().split("\n\n") if part.strip()]
        self.total = len(self.rows)

    def text(self, start, stop):
        return [row for row in self.rows[start:stop] if row]


class TextLessons:
    def __init__(self, data, tokenizer, length):
        self.files, self.column = data["files"], data.get("column", "text")
        self.tokenizer, self.length = tokenizer, length
        self.open = {}
        self.end = tokenizer.eos_token_id if tokenizer.eos_token_id is not None else 0
        self.left = []

    def file(self, index):
        if index not in self.open:
            item = self.files[index]
            if item.get("path"):
                parquet = item["path"].endswith(".parquet")
                self.open[index] = ParquetText(item["path"], self.column) if parquet else PlainText(item["path"], self.column)
            else:
                self.open[index] = ParquetText(RemoteFile(item["url"], item["size"]), self.column)
        return self.open[index]

    def tokens(self, rows):
        out = []
        for ids in self.tokenizer(rows, add_special_tokens=False)["input_ids"]:
            out.extend(ids)
            out.append(self.end)
        return out

    def windows(self, ids):
        step = self.length + 1
        return [ids[at : at + step] for at in range(0, len(ids) - step + 1, step)]

    def block(self, number):
        index = number % len(self.files)
        file = self.file(index)
        held = min(HELD_ROWS, file.total // 10) if index == 0 else 0
        blocks = max(1, (file.total - held) // ROWS)
        start = held + number // len(self.files) % blocks * ROWS
        self.left += self.tokens(file.text(start, start + ROWS))
        windows = self.windows(self.left)
        self.left = self.left[len(windows) * (self.length + 1) :]
        return [{"ids": ids, "labels": ids} for ids in windows]

    def held_out(self, count):
        file = self.file(0)
        ids = self.tokens(file.text(0, min(HELD_ROWS, max(1, file.total // 10))))
        windows = self.windows(ids)[:count]
        if not windows:
            ids = (ids * (self.length + 1))[: self.length + 1]
            windows = [ids]
        return [{"ids": ids, "labels": ids} for ids in windows]


class Template:
    def __init__(self, tokenizer):
        self.tokenizer = tokenizer
        self.usable = bool(getattr(tokenizer, "chat_template", None))
        self.closing = tokenizer.eos_token or ""
        if self.usable:
            mark = "NEURONPOOLANSWER"
            whole = self.render([{"role": "user", "content": "x"}, {"role": "assistant", "content": mark}], False)
            self.closing = whole.split(mark)[-1].rstrip("\n") or self.closing

    def render(self, messages, ask):
        return self.tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=ask, enable_thinking=False)

    def question(self, messages):
        if not self.usable:
            return "\n\n".join(message["content"] for message in messages) + "\n\n"
        return self.render(messages, True)


def question_of(example):
    if isinstance(example.get("messages"), list):
        return [message for message in example["messages"]]
    before = [{"role": "system", "content": example["system"]}] if example.get("system") else []
    return before + [{"role": "user", "content": str(example.get("prompt", ""))}]


class ExampleLessons:
    def __init__(self, path, tokenizer, length, seed):
        with open(path, encoding="utf-8") as source:
            examples = [json.loads(line) for line in source if line.strip()]
        self.tokenizer, self.length, self.seed = tokenizer, length, seed
        self.template = Template(tokenizer)
        order = list(range(len(examples)))
        random.Random(seed).shuffle(order)
        held = min(32, len(examples) // 10)
        self.held = [examples[index] for index in order[:held]] or [examples[index] for index in order[:8]]
        self.examples = [examples[index] for index in order[held:]]

    def pair(self, example, answer):
        messages = question_of(example)
        if answer is None and messages and messages[-1]["role"] == "assistant":
            answer, messages = messages[-1]["content"], messages[:-1]
        ask = self.tokenizer(self.template.question(messages), add_special_tokens=False)["input_ids"]
        say = self.tokenizer(str(answer or "") + self.template.closing, add_special_tokens=False)["input_ids"]
        say = say[: max(8, self.length - 8)]
        ask = ask[-max(1, self.length - len(say)) :]
        return {"ids": ask + say, "labels": [IGNORE] * len(ask) + say}

    def block(self, number):
        count = max(1, (len(self.examples) + EXAMPLES - 1) // EXAMPLES)
        order = list(range(len(self.examples)))
        random.Random(f"{self.seed}:{number // count}").shuffle(order)
        at = number % count * EXAMPLES
        return [self.examples[index] for index in order[at : at + EXAMPLES]]

    def held_out(self, count):
        return self.held[:count]


def pad(rows, device, filler=0):
    longest = max(len(row["ids"]) for row in rows)
    ids = torch.full((len(rows), longest), filler, dtype=torch.long)
    labels = torch.full((len(rows), longest), IGNORE, dtype=torch.long)
    seen = torch.zeros((len(rows), longest), dtype=torch.long)
    for at, row in enumerate(rows):
        size = len(row["ids"])
        ids[at, :size] = torch.tensor(row["ids"], dtype=torch.long)
        labels[at, :size] = torch.tensor(row["labels"], dtype=torch.long)
        seen[at, :size] = 1
    return ids.to(device), labels.to(device), seen.to(device)

