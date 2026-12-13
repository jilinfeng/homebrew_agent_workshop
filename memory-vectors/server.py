"""Optional local reranker. No HTTP listener, model downloads or persistent index."""

import hashlib
import json
import os
import socketserver
import sys
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# Xenova/bge-small-zh-v1.5 @ 75c43b069aac4d136ba6bc1122f995fedcfd2781
FILES = {
    "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
    "model_int8.onnx": "b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5",
}


class Encoder:
    def __init__(self, root):
        for file, expected in FILES.items():
            with (root / file).open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    raise ValueError("Model hash mismatch: " + file)
        self.tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
        self.tokenizer.no_truncation()
        self.tokenizer.enable_padding(pad_id=0, pad_token="[PAD]")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        self.session = ort.InferenceSession(
            str(root / "model_int8.onnx"), options, providers=["CPUExecutionProvider"]
        )
        self.cache = OrderedDict()

    def encode(self, texts):
        vectors = []
        for start in range(0, len(texts), 12):
            batch = self.tokenizer.encode_batch(texts[start : start + 12])
            inputs = {
                "input_ids": np.array([v.ids for v in batch], dtype=np.int64),
                "attention_mask": np.array(
                    [v.attention_mask for v in batch], dtype=np.int64
                ),
                "token_type_ids": np.array([v.type_ids for v in batch], dtype=np.int64),
            }
            cls = self.session.run(["last_hidden_state"], inputs)[0][:, 0, :]
            vectors.extend(cls / np.linalg.norm(cls, axis=1, keepdims=True))
        return vectors

    def score(self, queries, notes, scope):
        if not (
            1 <= len(queries) <= 30 and 1 <= len(notes) <= 192 and len(scope) == 64
        ):
            raise ValueError
        if any(
            not isinstance(s, str) or not 0 < len(s) <= 270 for s in queries + notes
        ):
            raise ValueError
        # Queries are never cached. Only an authorized note in the current
        # request can provide a cache key or occupy a returned score column.
        keys = [(scope, hashlib.sha256(s.encode()).digest()) for s in notes]
        missing = {k: s for k, s in zip(keys, notes) if k not in self.cache}
        for k, vector in zip(missing, self.encode(list(missing.values()))):
            self.cache[k] = (time.monotonic(), vector)
        values = np.stack([self.cache[k][1] for k in keys])
        self.expire()
        scores = np.stack(self.encode(queries)) @ values.T
        return np.clip(scores, -1, 1).round(6).tolist()

    def expire(self):
        cutoff = time.monotonic() - 300
        while self.cache and (
            len(self.cache) > 2048 or next(iter(self.cache.values()))[0] < cutoff
        ):
            self.cache.popitem(last=False)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(1)
        try:
            line = self.rfile.readline(196609)
            if len(line) > 196608 or not line.endswith(b"\n"):
                return
            payload = json.loads(line)
            if (
                not isinstance(payload, dict)
                or not all(
                    isinstance(payload.get(key), list) for key in ("queries", "notes")
                )
                or not isinstance(payload.get("scope"), str)
            ):
                return
            result = self.server.encoder.score(**payload)
            self.wfile.write(json.dumps(result, allow_nan=False).encode() + b"\n")
        except (ValueError, KeyError, OSError, TypeError):
            return


class Server(socketserver.UnixStreamServer):
    def service_actions(self):
        self.encoder.expire()


if __name__ == "__main__":
    os.umask(0o077)
    encoder = Encoder(Path(sys.argv[1]))
    socket = Path(sys.argv[2])
    if socket.is_socket():
        socket.unlink()
    with Server(str(socket), Handler) as server:
        server.encoder = encoder
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
