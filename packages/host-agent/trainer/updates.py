import hashlib
import json
import struct

import numpy as np
import torch

CHUNK = 4096
SMALLEST_SHARED = 4096
KEEP_LEVELS = (1024, 512, 256, 128, 64)
MAGIC = b"NPU1"


def sparse_bytes(size, keep):
    chunks = (size + CHUNK - 1) // CHUNK
    return chunks * keep * 2 + (chunks * keep + 3) // 4


def dense_bytes(size):
    return size + (size + CHUNK - 1) // CHUNK * 4


def choose_keep(sizes, budget):
    large = [size for size in sizes if size > SMALLEST_SHARED]
    if sum(dense_bytes(size) for size in large) <= budget:
        return None
    for keep in KEEP_LEVELS:
        if sum(sparse_bytes(size, keep) for size in large) <= budget:
            return keep
    return KEEP_LEVELS[-1]


def encode_sparse(values, keep):
    size = values.numel()
    chunks = (size + CHUNK - 1) // CHUNK
    padded = torch.zeros(chunks * CHUNK, dtype=torch.float32)
    padded[:size] = values
    grid = padded.view(chunks, CHUNK)
    places = grid.abs().topk(keep, dim=1, sorted=False).indices.sort(dim=1).values
    picked = grid.gather(1, places).reshape(-1)
    strength = picked.abs()
    large = strength > strength.mean()
    low = float(strength[~large].mean()) if bool((~large).any()) else 0.0
    high = float(strength[large].mean()) if bool(large.any()) else low
    codes = (large.to(torch.uint8) + 2 * (picked < 0).to(torch.uint8)).numpy()
    codes = np.pad(codes, (0, -len(codes) % 4)).reshape(-1, 4)
    packed = codes[:, 0] | codes[:, 1] << 2 | codes[:, 2] << 4 | codes[:, 3] << 6
    head = {"kind": "sparse", "keep": keep, "levels": [low, high]}
    return head, places.numpy().astype("<u2").tobytes() + packed.astype(np.uint8).tobytes()


def encode_dense(values):
    size = values.numel()
    chunks = (size + CHUNK - 1) // CHUNK
    padded = np.zeros(chunks * CHUNK, dtype=np.float32)
    padded[:size] = values.numpy()
    grid = padded.reshape(chunks, CHUNK)
    scale = (np.abs(grid).max(axis=1) / np.float32(127)).astype("<f4")
    safe = np.where(scale > 0, scale, np.float32(1))
    steps = np.rint(grid / safe[:, None]).clip(-127, 127).astype(np.int8)
    return {"kind": "dense"}, scale.tobytes() + steps.reshape(-1)[:size].tobytes()


def encode_exact(values):
    return {"kind": "exact"}, values.numpy().astype("<f4").tobytes()


def write_update(path, deltas, keep):
    heads, blobs = [], []
    for name in sorted(deltas):
        values = deltas[name]
        if values.numel() <= SMALLEST_SHARED:
            head, blob = encode_exact(values)
        elif keep is None:
            head, blob = encode_dense(values)
        else:
            head, blob = encode_sparse(values, keep)
        heads.append({"name": name, "size": values.numel(), "bytes": len(blob), **head})
        blobs.append(blob)
    header = json.dumps({"tensors": heads}).encode()
    digest = hashlib.sha256()
    with open(path, "wb") as out:
        for part in (MAGIC, struct.pack("<I", len(header)), header, *blobs):
            out.write(part)
            digest.update(part)
    return digest.hexdigest()


def decode(head, blob, size):
    kind = head["kind"]
    if kind == "exact":
        values = np.frombuffer(blob, dtype="<f4")
        if len(values) != size:
            raise ValueError("damaged update")
        return None, values.astype(np.float32)
    chunks = (size + CHUNK - 1) // CHUNK
    if kind == "dense":
        scale = np.frombuffer(blob, dtype="<f4", count=chunks)
        steps = np.frombuffer(blob, dtype=np.int8, offset=chunks * 4)
        if len(steps) != size:
            raise ValueError("damaged update")
        return None, steps.astype(np.float32) * np.repeat(scale, CHUNK)[:size]
    keep = head["keep"]
    if not isinstance(keep, int) or not 1 <= keep <= CHUNK or len(blob) != sparse_bytes(size, keep):
        raise ValueError("damaged update")
    places = np.frombuffer(blob, dtype="<u2", count=chunks * keep).astype(np.int64)
    if len(places) and int(places.max()) >= CHUNK:
        raise ValueError("damaged update")
    places += np.repeat(np.arange(chunks, dtype=np.int64) * CHUNK, keep)
    packed = np.frombuffer(blob, dtype=np.uint8, offset=chunks * keep * 2)
    codes = np.stack([packed >> shift & 3 for shift in (0, 2, 4, 6)], axis=1).reshape(-1)[: chunks * keep]
    low, high = (np.float32(level) for level in head["levels"])
    values = np.array([low, high, -low, -high], dtype=np.float32)[codes]
    inside = places < size
    return places[inside], values[inside]


def read_update(path, sizes):
    with open(path, "rb") as source:
        if source.read(4) != MAGIC:
            raise ValueError("damaged update")
        length = struct.unpack("<I", source.read(4))[0]
        header = json.loads(source.read(length))
        for head in header["tensors"]:
            size = sizes.get(head["name"])
            blob = source.read(head["bytes"])
            if size is None or size != head["size"] or len(blob) != head["bytes"]:
                raise ValueError("damaged update")
            places, values = decode(head, blob, size)
            if not np.isfinite(values).all():
                raise ValueError("damaged update")
            yield head["name"], places, values


def update_names(path):
    with open(path, "rb") as source:
        source.seek(4)
        length = struct.unpack("<I", source.read(4))[0]
        return [head["name"] for head in json.loads(source.read(length))["tensors"]]


def combine(shared, updates):
    sizes = {name: values.size for name, values in shared.items()}
    totals = {}
    for path, weight, _ in updates:
        for name in update_names(path):
            totals[name] = totals.get(name, 0.0) + float(weight)
    change = {name: np.zeros(sizes[name], dtype=np.float32) for name in totals if totals[name] > 0}
    for path, weight, scale in updates:
        for name, places, values in read_update(path, sizes):
            if name not in change:
                continue
            part = values * np.float32(float(weight) * float(scale) / totals[name])
            if places is None:
                change[name] = change[name] + part
            else:
                change[name][places] = change[name][places] + part
    for name, values in change.items():
        shared[name] = shared[name] - values
    return shared


def fingerprint(shared):
    digest = hashlib.sha256()
    for name in sorted(shared):
        digest.update(name.encode())
        digest.update(shared[name].astype("<f4").tobytes())
    return digest.hexdigest()


def write_weights(folder, shared, piece_bytes):
    layout = [[name, int(shared[name].size)] for name in sorted(shared)]
    header = json.dumps(layout).encode()
    pieces, buffer = [], bytearray(struct.pack("<I", len(header)) + header)

    def flush(force):
        while len(buffer) >= piece_bytes or (force and buffer):
            part = bytes(buffer[:piece_bytes])
            del buffer[:piece_bytes]
            name = f"weights-{len(pieces):04d}"
            with open(f"{folder}/{name}", "wb") as out:
                out.write(part)
            pieces.append({"name": name, "size": len(part), "sha256": hashlib.sha256(part).hexdigest()})

    for name, _ in layout:
        buffer.extend(shared[name].astype("<f4").tobytes())
        flush(False)
    flush(True)
    return pieces


def read_weights(paths, sizes):
    data = b"".join(open(path, "rb").read() for path in paths)
    length = struct.unpack("<I", data[:4])[0]
    layout = json.loads(data[4 : 4 + length])
    if {name: size for name, size in layout} != sizes:
        raise ValueError("these weights belong to another model")
    shared, at = {}, 4 + length
    for name, size in layout:
        shared[name] = np.frombuffer(data, dtype="<f4", count=size, offset=at).astype(np.float32)
        at += size * 4
    return shared
