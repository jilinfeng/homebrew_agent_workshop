"""Process one untrusted document. Only structured text and re-encoded JPEGs leave here."""

import base64
import json
import resource
import subprocess
import sys
from functools import cache
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from defusedxml.ElementTree import fromstring
from PIL import Image

Image.MAX_IMAGE_PIXELS = 12000000
blocks = []
images = []
coverage = {"missing": [], "ocr": [], "uncertain": []}
characters = 0
image_bytes = 0


def limits():
    resource.setrlimit(resource.RLIMIT_CPU, (45, 50))
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 << 20, 32 << 20))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))


class Limit(Exception):
    pass


def preflight(path):
    with ZipFile(path) as z:
        entries = z.infolist()
        if len(entries) > 4000 or sum(f.file_size for f in entries) > 96 << 20:
            raise Limit()
        names = set()
        for f in entries:
            name = f.filename.lower()
            if (
                name in names
                or name.startswith("/")
                or ".." in name.split("/")
                or "\\" in name
                or f.flag_bits & 1
                or "vbaproject" in name
                or "/embeddings/" in name
                or "/activex/" in name
            ):
                raise ValueError()
            names.add(name)
            if name.endswith((".xml", ".rels")):
                root = fromstring(z.read(f), forbid_dtd=True)
                if name.endswith(".rels"):
                    for link in root:
                        if link.get(
                            "TargetMode", ""
                        ).lower() == "external" and not link.get("Type", "").endswith(
                            "/hyperlink"
                        ):
                            raise ValueError()


def add(body, heading, kind, **location):
    global characters
    body = body.replace("\x00", "").strip()
    characters += len(body)
    if characters > 4000000 or len(blocks) >= 8192 or len(body) > 65536:
        raise Limit()
    if body:
        blocks.append(
            {
                "body": body,
                "heading": heading[:300],
                "locator": dict(kind=kind, **location),
            }
        )


@cache
def recognize():
    from rapidocr import RapidOCR

    return RapidOCR(
        params={
            "Global.log_level": "error",
            "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        }
    )


def ocr(image, page):
    coverage["ocr"].append(page)
    result = recognize()(image.convert("RGB"))
    if not result.txts:
        coverage["missing"].append(page)
        return ""
    if min(result.scores) < 0.9:
        coverage["uncertain"].append(page)
    return "\n".join(result.txts)


def preview(image, page):
    global image_bytes
    small = image.convert("RGB")
    small.thumbnail((1200, 1500))
    data = BytesIO()
    small.save(data, format="JPEG", quality=85)
    image_bytes += data.tell()
    if image_bytes > 16 << 20:
        raise Limit()
    images.append(
        {"page": page, "jpeg": base64.b64encode(data.getvalue()).decode("ascii")}
    )


def render(path, slides=False):
    import pypdfium2 as pdf

    with pdf.PdfDocument(path) as doc:
        if not 0 < len(doc) <= 200:
            raise Limit()
        if slides and len(doc) != coverage["pages"]:
            raise ValueError()
        coverage["pages"] = len(doc)
        for i, page in enumerate(doc, 1):
            w, h = page.get_size()
            if not 0 < max(w, h) < 20000:
                raise Limit()
            image = page.render(scale=min(2, 1900 / max(w, h))).to_pil().copy()
            preview(image, i)
            if not slides:
                body = (
                    page.get_textpage().get_text_bounded().replace("\r\n", "\n").strip()
                )
                if not body or "\ufffd" in body:
                    body = ocr(image, i) or body
                elif any(page.get_objects(filter=[pdf.raw.FPDF_PAGEOBJ_IMAGE])):
                    extra = ocr(image, i)
                    if extra and extra.strip() != body:
                        body += "\n[OCR]\n" + extra
                add(body, body.split("\n")[0], "page", page=i)
            page.close()


def word(path):
    from docx import Document
    from docx.text.paragraph import Paragraph

    p = t = 0
    heading = ""
    doc = Document(path)
    for item in doc.iter_inner_content():
        if isinstance(item, Paragraph):
            p += 1
            if item.style and item.style.name.startswith(("Heading", "Title")):
                heading = item.text
            add(item.text, heading, "paragraph", paragraph=p)
        else:
            t += 1
            header = ""
            for r, row in enumerate(item.rows, 1):
                line = " | ".join(c.text for c in row.cells)
                if r == 1:
                    header = line
                add(
                    (header + "\n" if r > 1 else "") + line,
                    heading,
                    "cell",
                    table=t,
                    row=r,
                    column=1,
                )
    coverage.update(paragraphs=p, tables=t)
    if doc.inline_shapes:
        coverage["unreadImages"] = len(doc.inline_shapes)


def presentation(path):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE as Shape

    slides = Presentation(path).slides
    if not 0 < len(slides) <= 200:
        raise Limit()
    coverage["pages"] = len(slides)

    def flat(shapes):
        for shape in shapes:
            if shape.shape_type == Shape.GROUP:
                yield from flat(shape.shapes)
            else:
                yield shape

    for i, slide in enumerate(slides, 1):
        heading = slide.shapes.title.text if slide.shapes.title is not None else ""
        before = len(blocks)
        for shape in flat(slide.shapes):
            text = ""
            if shape.has_text_frame:
                text = shape.text
            elif shape.has_table:
                text = "\n".join(
                    " | ".join(c.text for c in row.cells) for row in shape.table.rows
                )
            elif shape.shape_type == Shape.PICTURE:
                try:
                    text = ocr(Image.open(BytesIO(shape.image.blob)), i)
                except (ValueError, OSError):
                    coverage["missing"].append(i)
            elif shape.has_chart:
                coverage["uncertain"].append(i)
            add(text, heading, "object", slide=i, object=shape.shape_id)
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame
            if notes:
                add(notes.text, heading, "notes", slide=i)
        if len(blocks) == before:
            coverage["missing"].append(i)
    # The converted image is a visual aid only. Citation coordinates come from OOXML.
    subprocess.run(
        [
            "soffice",
            "-env:UserInstallation=" + Path("profile").resolve().as_uri(),
            "--headless",
            "--norestore",
            "--convert-to",
            "pdf:impress_pdf_Export",
            str(path),
        ],
        check=True,
        timeout=25,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    render(path.with_suffix(".pdf"), True)


def parse(path):
    if path.suffix == ".pdf":
        render(path)
    else:
        preflight(path)
        (word if path.suffix == ".docx" else presentation)(path)
    return {"blocks": blocks, "images": images, "coverage": coverage}


if __name__ == "__main__":
    limits()
    try:
        result = parse(Path(sys.argv[1]))
    except (Limit, subprocess.TimeoutExpired):
        result = {"error": "parserLimit"}
    print(json.dumps(result, ensure_ascii=False))
