"""Generate original, fictional W7 cases. No customer files or model access."""

import argparse
import hashlib
import json
import random
import subprocess
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

from docx import Document
from PIL import Image, ImageDraw, ImageFont
from pptx import Presentation
from pptx.util import Inches
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen.canvas import Canvas
from reportlab.platypus import Table


def dump(path, data):
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def bitmap(font, label, diagram=False):
    image = Image.new("RGB", (1250, 260), "white")
    pen = ImageDraw.Draw(image)
    face = ImageFont.truetype(font, 64)
    if diagram:
        pen.rectangle((10, 40, 350, 220), outline="black", width=4)
        pen.rectangle((540, 40, 1230, 220), outline="black", width=4)
        pen.text((45, 88), "提交工单", font=face, fill="black")
        pen.line((350, 130, 540, 130), fill="black", width=6)
        pen.polygon([(540, 130), (500, 100), (500, 160)], fill="black")
    pen.text((570 if diagram else 40, 88), label, font=face, fill="black")
    data = BytesIO()
    image.save(data, "PNG")
    data.seek(0)
    return data


def office_legacy(source, output, profile):
    fmt = "doc:MS Word 97" if source.suffix == ".docx" else "ppt:MS PowerPoint 97"
    subprocess.run(
        [
            "soffice",
            "-env:UserInstallation=" + profile.as_uri(),
            "--headless",
            "--convert-to",
            fmt,
            "--outdir",
            str(output),
            str(source),
        ],
        check=True,
        timeout=60,
    )
    target = output / source.with_suffix("." + fmt.split(":")[0]).name
    if not target.read_bytes().startswith(bytes.fromhex("d0cf11e0a1b11ae1")):
        raise ValueError(target)
    return target


def make(output, font, holdout):
    output.mkdir(parents=True, exist_ok=False)
    corpus = output / "corpus"
    corpus.mkdir()
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    manifest = {}
    questions = []
    rng = random.Random(7001)  # Separate values prevent answering from another source.

    def record(path, checks):
        manifest[path.name] = {
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "checks": checks,
        }
        return path.name

    with TemporaryDirectory() as tmp:
        scratch = Path(tmp).resolve()
        for i in range(1, (21 if holdout else 5)):
            name = (
                f"分拨站{i:02}" if holdout else ["星桥", "北港", "澜山", "海洲"][i - 1]
            )
            number = (700 if holdout else 100) + i * 13
            limit = number + 15
            delay = 2 + i
            label = f"转交第{delay}组"
            note = f"夜班延后{delay}小时"
            scan = f"退件凭证保留{number}天"
            current = f"超时补贴{limit}元"
            old = f"超时补贴{number}元"
            if holdout:
                label = f"转交第{rng.randint(1, 40)}组"
                note = f"夜班延后{rng.randint(1, 10)}小时"
                scan = f"退件凭证保留{rng.randint(10, 120)}天"
                current = f"超时补贴{rng.randint(40, 90)}元"
                old = f"超时补贴{rng.randint(1, 39)}元"
                delay = rng.randint(1, 12)
            md = corpus / f"{name}-补贴.md"
            md.write_text(
                f"# {name}补贴标准\n\n## 归档版（已废止）\n{old}。\n\n## 现行版\n{current}。\n",
                encoding="utf-8",
            )
            if holdout:
                archive = corpus / "归档" / md.name
                archive.parent.mkdir(exist_ok=True)
                archive.write_text(
                    f"# {name}补贴标准（已废止）\n{old}。\n", encoding="utf-8"
                )
                manifest["归档/" + md.name] = {
                    "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()
                }
                md.write_text(
                    f"# {name}补贴标准（现行版）\n{current}。\n", encoding="utf-8"
                )
            record(md, [[1, "标题", name], [1, "历史", old], [1, "现行", current]])
            for legacy in [False] if holdout else [False, True]:
                doc = Document()
                title = name + ("临时协议" if legacy else "退件协议")
                doc.add_heading(title, 0)
                clause = f"冷链件免收{delay + int(legacy)}次"
                doc.add_paragraph("例外条款：" + clause)
                table = doc.add_table(rows=0, cols=2)
                table.style = "Table Grid"
                for a, b in [
                    ("类型", "处理费（元）"),
                    ("常规件", str(number + int(legacy))),
                    ("加急件", str(limit + int(legacy))),
                ]:
                    cells = table.add_row().cells
                    cells[0].text = a
                    cells[1].text = b
                path = (scratch if legacy else corpus) / (title + ".docx")
                doc.save(path)
                if legacy:
                    path = office_legacy(path, corpus, scratch / "profile")
                word = record(
                    path,
                    [
                        [1, "标题", title],
                        [1, "例外", clause],
                        [1, "单位", "处理费（元）"],
                        [1, "表格行", ["常规件", str(number + int(legacy))]],
                        [1, "表格行", ["加急件", str(limit + int(legacy))]],
                    ],
                )
                slides = Presentation()
                title = name + ("值班流程" if legacy else "升级流程")
                for heading in [title, "异常交接"]:
                    slide = slides.slides.add_slide(slides.slide_layouts[5])
                    slide.shapes.title.text = heading
                slide.shapes.add_picture(
                    bitmap(font, label, True), Inches(0.5), Inches(2), width=Inches(9)
                )
                slide.notes_slide.notes_text_frame.text = note
                path = (scratch if legacy else corpus) / (title + ".pptx")
                slides.save(path)
                if legacy:
                    path = office_legacy(path, corpus, scratch / "profile")
                ppt = record(
                    path,
                    [
                        [1, "标题", title],
                        [2, "标题", "异常交接"],
                        [2, "图示", label],
                        [2, "备注", note],
                    ],
                )
            path = corpus / f"{name}-对账.pdf"
            pdf = Canvas(str(path), invariant=1)
            checks = []
            for page in [1, 2]:
                pdf.setFont("STSong-Light", 18)
                heading = name + ("账单明细" if page == 1 else "账单续表")
                pdf.drawString(60, 750, heading)
                rows = [["线路", "运量（箱）", "金额（元）"]]
                for k in range(1, 6 + i % 3):
                    rows.append(
                        [
                            f"线路{(page - 1) * 10 + k}",
                            str(number + k),
                            str(limit * page + k),
                        ]
                    )
                table = Table(
                    rows,
                    [150, 145, 140],
                    32,
                    style=[
                        ("FONT", (0, 0), (-1, -1), "STSong-Light", 14),
                        ("GRID", (0, 0), (-1, -1), 1, (0, 0, 0)),
                    ],
                )
                _, height = table.wrap(450, 620)
                table.drawOn(pdf, 60, 710 - height)
                checks.extend(
                    [
                        [page, "标题", heading],
                        [page, "单位", "金额（元）"],
                        *[[page, "表格行", row] for row in rows[1:]],
                    ]
                )
                if page == 2:
                    pdf.drawString(60, 380, "注：金额含装卸费")
                    checks.append([2, "脚注", "金额含装卸费"])
                pdf.showPage()
            pdf.drawImage(ImageReader(bitmap(font, scan)), 55, 480, 500, 104)
            pdf.showPage()
            pdf.save()
            report = record(path, checks + [[3, "扫描", scan]])
            if holdout:

                def ask(query, answer, *anchors, name=name):
                    questions.append(
                        {
                            "question": name + query,
                            "answer": answer,
                            "evidence": anchors,
                        }
                    )

                if i % 2:
                    ask(
                        "现行超时补贴多少？冷链件有什么例外？",
                        [current, clause],
                        [md.name, "L2"],
                        [word, "段落2"],
                    )
                else:
                    ask(
                        "线路11的金额和单位是什么？是否含装卸费？",
                        [f"{limit * 2 + 1}元", "含装卸费"],
                        [report, "页2 表头及行2"],
                        [report, "页2 注"],
                    )
                ask(
                    [
                        "退件凭证保留多久？",
                        "退回时的单据几天后可清理？",
                        "退件凭证的留存天数是多少？",
                    ][i % 3],
                    [scan],
                    [report, "页3"],
                )
                if i % 2:
                    ask(
                        "提交工单后给哪个组？夜班何时交接？",
                        [label, note],
                        [ppt, "幻灯片2 图示"],
                        [ppt, "幻灯片2 备注"],
                    )
                else:
                    ask(
                        [
                            "夜班值守人员的手机号是多少？",
                            "站点邮编是多少？",
                            "去年处理退件的总量是多少？",
                        ][i % 3],
                        None,
                    )
    if holdout:
        manifest = {k: {"sha256": v["sha256"]} for k, v in manifest.items()}
        dump(output / "blind.json", [q["question"] for q in questions])
        dump(output / "gold.json", questions)
    dump(output / "manifest.json", manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--font", default="/System/Library/Fonts/STHeiti Medium.ttc")
    parser.add_argument("--holdout", action="store_true")
    args = parser.parse_args()
    make(args.output, args.font, args.holdout)
