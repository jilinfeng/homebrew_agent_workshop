"""Run one parser per fresh process against the synthetic parser suite only."""

import argparse
import hashlib
import json
import os
import re
import resource
import sys
import unicodedata
from pathlib import Path
from time import perf_counter


def docling(artifacts):
    import rapidocr
    from docling.datamodel.accelerator_options import AcceleratorOptions
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions, RapidOcrOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    models = Path(rapidocr.__file__).parent / "models"
    ocr = RapidOcrOptions(
        det_model_path=str(next(models.glob("*det*.onnx"))),
        rec_model_path=str(next(models.glob("*rec*.onnx"))),
        cls_model_path=str(next(models.glob("*cls*.onnx"))),
    )
    opts = PdfPipelineOptions(
        artifacts_path=artifacts.resolve(),
        accelerator_options=AcceleratorOptions(device="cpu", num_threads=4),
        ocr_options=ocr,
    )
    converter = DocumentConverter(
        format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)}
    )

    def read(path):
        doc = converter.convert(path).document
        return doc.export_to_markdown(), {
            n: doc.export_to_markdown(page_no=n) for n in doc.pages
        } if paged(path) else {}

    return read


def mineru(engine):
    from mineru.parser import parse
    from mineru.parser.base import ParseResult

    def read(path):
        result = parse(
            str(path),
            tier="flash",
            image_analysis=False,
            ocr_mode="ocr"
            if engine == "mineru-ocr" and path.suffix == ".pdf"
            else "auto",
        )
        pages = {}
        if paged(path):
            for page in result.pages:
                single = result.middle_json.model_copy(update={"pages": [page]})
                pages[page.page_idx + 1] = ParseResult(single).markdown()
        if engine == "mineru-page" and path.suffix == ".pdf":
            for n, text in pages.items():
                if not re.sub(r"!\[[^]]*\]\([^)]+\)", "", text).strip():
                    page_result = parse(
                        str(path),
                        tier="flash",
                        image_analysis=False,
                        ocr_mode="ocr",
                        page_range=str(n),
                    )
                    if len(page_result.pages) != 1:
                        raise ValueError(f"Expected a single page for {n}")
                    pages[n] = page_result.markdown()
            return "\n\n".join(pages.values()), pages
        return result.markdown(), pages

    return read


def paged(path):
    return path.suffix in {".pdf", ".ppt", ".pptx"}


def normalize(text):
    return re.sub(r"<[^>]+>|[\s*_|`]+", "", unicodedata.normalize("NFKC", text))


def matches(expected, text):
    if isinstance(expected, list):
        # A whitespace-delimited OCR row can preserve values without table structure.
        return any(normalize(line) == "".join(expected) for line in text.splitlines())
    return normalize(expected) in normalize(text)


def structured(cells, text):
    return any(
        [normalize(cell) for cell in line.strip().strip("|").split("|")] == cells
        for line in text.splitlines()
        if "|" in line
    )


def summary(report):
    checks = [c for row in report["files"].values() for c in row["checks"]]

    def rate(key, kind=None):
        values = [
            c[key]
            for c in checks
            if c.get(key) is not None and (kind is None or c["kind"] == kind)
        ]
        return f"{sum(values)}/{len(values)}"

    print(
        report["engine"],
        report["seconds"],
        "s",
        report["peakMiB"],
        "MiB",
        "内容",
        rate("match"),
        "位置",
        rate("located"),
        "结构化行",
        rate("structured"),
    )
    print(
        " ".join(
            kind + " " + rate("match", kind)
            for kind in sorted({c["kind"] for c in checks})
        )
    )
    for name, row in report["files"].items():
        failures = set()
        for c in row["checks"]:
            if not c["match"] or c["located"] is False or c.get("structured") is False:
                label = str(c["page"]) + "页 " if paged(Path(name)) else ""
                failures.add(
                    label
                    + c["kind"]
                    + ("结构" if c["match"] and c.get("structured") is False else "")
                )
        if failures or row.get("error"):
            print(name, row.get("error", ""), ", ".join(sorted(failures)))


def measure(root, engine, artifacts):
    manifest = json.loads((root / "manifest.json").read_text())
    if len(manifest) != 24 or not all("checks" in v for v in manifest.values()):
        raise ValueError("Expected the 24-file parser suite")
    start = perf_counter()
    read = docling(artifacts) if engine == "docling" else mineru(engine)
    results = {}
    for name, case in manifest.items():
        path = root / "corpus" / name
        if hashlib.sha256(path.read_bytes()).hexdigest() != case["sha256"]:
            raise ValueError(name)
        t = perf_counter()
        row = results[name] = {"checks": [], "sha256": case["sha256"]}
        try:
            text, pages = (path.read_text(), {}) if path.suffix == ".md" else read(path)
        except Exception as exc:  # noqa: BLE001 - report parser failures per file
            row["error"] = type(exc).__name__ + ": " + str(exc)[:200]
            text, pages = "", {}
        row["seconds"] = round(perf_counter() - t, 4)
        row["text"] = text
        row["pages"] = pages
        for page, kind, expected in case["checks"]:
            match = matches(expected, text)
            located = matches(expected, pages.get(page, "")) if paged(path) else None
            row["checks"].append(
                {
                    "page": page,
                    "kind": kind,
                    "match": match,
                    "located": located,
                    "structured": structured(
                        expected, pages.get(page, "") if paged(path) else text
                    )
                    if isinstance(expected, list)
                    else None,
                }
            )
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    report = {
        "engine": engine,
        "seconds": round(perf_counter() - start, 2),
        "peakMiB": round(rss / (1024**2 if sys.platform == "darwin" else 1024)),
        "files": results,
    }
    summary(report)
    (root / f"{engine}.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2)
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument(
        "engine", choices=["docling", "mineru", "mineru-ocr", "mineru-page"]
    )
    parser.add_argument("--artifacts", type=Path, default=Path("artifacts"))
    args = parser.parse_args()
    os.environ.update(
        HF_HUB_OFFLINE="1",
        MINERU_DEVICE_MODE="cpu",
        MINERU_MODEL_SOURCE="local",
        OMP_NUM_THREADS="4",
    )
    measure(args.root, args.engine, args.artifacts)
