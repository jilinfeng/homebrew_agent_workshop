"""Local CPU only. Read unlabeled [old, new] pairs and score both directions."""

import hashlib
import json
import os
import resource
import socketserver
import sys
from pathlib import Path
from time import perf_counter

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# MoritzLaurer/mDeBERTa-v3-base-mnli-xnli at this exact revision.
REVISION = "8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c"
HASHES = {
    "config.json": "4e4430c95100d613df80fa01276f231931e1b535557cf62fbb3cc50323e50cca",
    "tokenizer.json": "3aca3ce69a0a35aeb144a52c4f1d41c4246b8785f8f398315cc8fb6b24057810",
    "model_quantized.onnx": "27c39e884c14b03cf46cfc5485971b6db70ff330220d93dfe729c63fde43af0e",
}


def load(root):
    for name, expected in HASHES.items():
        with (root / name).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError("Wrong model file: " + name)
    config = json.loads((root / "config.json").read_text())
    tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
    tokenizer.no_padding()
    tokenizer.no_truncation()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(
        str(root / "model_quantized.onnx"), options, providers=["CPUExecutionProvider"]
    )
    return config, tokenizer, session


def predict(model, old, new):
    config, tokenizer, session = model
    encodings = [tokenizer.encode(new, old), tokenizer.encode(old, new)]
    if any(
        len(e.ids) > config["max_position_embeddings"] or e.overflowing
        for e in encodings
    ):
        raise ValueError("Refusing truncated evidence")
    features = {
        "input_ids": [e.ids for e in encodings],
        "attention_mask": [e.attention_mask for e in encodings],
        "token_type_ids": [e.type_ids for e in encodings],
    }
    inputs = {
        i.name: np.asarray(features[i.name], dtype=np.int64)
        for i in session.get_inputs()
    }
    logits = session.run(None, inputs)[0].astype(np.float64)
    if logits.shape != (2, 3) or not np.isfinite(logits).all():
        raise ValueError("Invalid NLI output")
    weights = np.exp(logits - logits.max(axis=1, keepdims=True))
    probabilities = weights / weights.sum(axis=1, keepdims=True)
    return [
        {config["id2label"][str(i)]: p for i, p in enumerate(row)}
        for row in probabilities.tolist()
    ]


def main():
    pairs = json.load(sys.stdin)
    start = perf_counter()
    model = load(Path(sys.argv[1]))
    loaded = perf_counter()
    predict(model, "红花", "红花")  # Exclude one warmup from per-pair latency.
    scores, times = [], []
    for old, new in pairs:
        tick = perf_counter()
        scores.append(predict(model, old, new))
        times.append((perf_counter() - tick) * 1000)
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    stats = {
        "revision": REVISION,
        "runtime": ort.__version__,
        "pairs": len(pairs),
        "loadMs": round((loaded - start) * 1000),
        "pairP95Ms": round(np.percentile(times, 95), 2),
        "peakMiB": round(rss / (1024**2 if sys.platform == "darwin" else 1024)),
    }
    json.dump({"stats": stats, "scores": scores}, sys.stdout, allow_nan=False)


class Handler(socketserver.StreamRequestHandler):
    """Only score full, bounded pairs. No identifiers, text logging or cache."""

    def handle(self):
        self.request.settimeout(2)
        try:
            line = self.rfile.readline(32769)
            if len(line) > 32768 or not line.endswith(b"\n"):
                return
            pairs = json.loads(line)
            if not isinstance(pairs, list) or not 1 <= len(pairs) <= 32:
                return
            for pair in pairs:
                if not isinstance(pair, list) or len(pair) != 2 or not all(
                    isinstance(s, str) and 0 < len(s) <= 80 for s in pair
                ):
                    return
            scores = [
                [row["entailment"] for row in predict(self.server.model, *pair)]
                for pair in pairs
            ]
            self.wfile.write(json.dumps(scores, allow_nan=False).encode() + b"\n")
        except (ValueError, KeyError, TypeError, OSError):
            return


def serve(root, path):
    os.umask(0o077)
    model = load(root)
    predict(model, "红花", "红花")
    if path.is_socket():
        path.unlink()
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        server.model = model
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[2] == "--socket":
        serve(Path(sys.argv[1]), Path(sys.argv[3]))
    else:
        main()
