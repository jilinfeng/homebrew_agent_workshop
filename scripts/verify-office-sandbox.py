"""Run with the same Linux x86_64 user and P3_RUNNER_IMAGE as supervisor.py."""
import base64
import json
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sandbox"))
import supervisor


GENERATE = """python3 - <<'PYTHON'
from docx import Document
from openpyxl import Workbook
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas
from zipfile import ZipFile
from pathlib import Path

doc = Document()
doc.add_paragraph("部门月报 120.50")
doc.save("/output/report.docx")
book = Workbook()
book.active.append(["部门", 120.50])
path = Path("/output/report.xlsx")
book.save(path)
with ZipFile(path, "a") as archive:
    # Local header + central directory + two copies of the entry name.
    archive.writestr("pad", bytes(1048576 - path.stat().st_size - 30 - 46 - 6))
pdfmetrics.registerFont(TTFont("ZH", "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"))
pdf = Canvas("/output/report.pdf")
pdf.setFont("ZH", 14)
pdf.drawString(40, 700, "部门月报 120.50")
pdf.save()
PYTHON"""


def check(root):
    source, output = root / "input", root / "staging"
    source.mkdir()
    output.mkdir()
    name = "office-" + uuid.uuid4().hex
    launch = supervisor.launch_args(name, source, supervisor.CHAT, [], 120, output=output, limits={})
    formats = ["docx", "xlsx", "pdf"]
    steps = [dict(operation="bash", command=GENERATE, timeoutMs=55000)]
    for fmt in formats:
        steps.append(dict(operation="export", name="/output/report." + fmt, format=fmt))
    steps.append(dict(operation="bash", command="sleep 10", timeoutMs=350))
    result = subprocess.run(launch, input="".join(json.dumps(step) + "\n" for step in steps),
                            text=True, capture_output=True, timeout=135, env=supervisor.BASE_ENV)
    if result.returncode:
        raise RuntimeError(result.stderr[-1200:])
    replies = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(replies) == len(steps) + 1 and replies[0]["status"] == "ready"
    assert replies[1].get("exitCode") == 0, replies[1]
    for fmt, reply in zip(formats, replies[2:]):
        assert reply["status"] == "ok", (fmt, reply.get("message"))
        snapshot = base64.b64decode(reply["content"], validate=True)
        assert snapshot == (output / "output" / ("report." + fmt)).read_bytes()
        if fmt == "xlsx":
            assert len(snapshot) == 1048576
        print(fmt, len(snapshot), "bytes verified")
    assert replies[-1]["timedOut"]
    assert not subprocess.check_output([supervisor.DOCKER, "ps", "-aq", "--filter", "name=" + name]).strip()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as stage:
        check(Path(stage))
    print("Office exports and timeout cleanup passed under the Linux sandbox policy")
