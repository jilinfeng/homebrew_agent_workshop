"""Inspect a bounded XLSX snapshot inside the offline sandbox. Never extract paths."""
from io import BytesIO
import sys
from zipfile import ZipFile, ZIP_STORED, ZIP_DEFLATED

from defusedxml import ElementTree
from openpyxl import load_workbook


def check(data):
    if not data.startswith(b"PK\x03\x04"):
        raise ValueError("missing ZIP header")
    budget = 32 * 1024 * 1024
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 1024 or sum(e.file_size for e in entries) > budget:
            raise ValueError("archive too large")
        seen = set()
        if "[Content_Types].xml" not in archive.namelist() or "xl/workbook.xml" not in archive.namelist():
            raise ValueError("missing workbook")
        for entry in entries:
            name = entry.filename.lower()
            if (name in seen or name.endswith((".bin", ".vba")) or entry.flag_bits & 1
                    or entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED)):
                raise ValueError("unsupported entry")
            seen.add(name)
            with archive.open(entry) as stream:
                body = stream.read(budget + 1)
            budget -= len(body)
            if budget < 0 or len(body) != entry.file_size:
                raise ValueError("expansion limit")
            if name.endswith((".xml", ".rels")):
                for _, node in ElementTree.iterparse(BytesIO(body), forbid_dtd=True):
                    kind = node.get("ContentType", "").lower()
                    if "macro" in kind or "vba" in kind:
                        raise ValueError("macros unsupported")
                    node.clear()
    book = load_workbook(BytesIO(data), read_only=True, keep_links=False)
    try:
        if not book.worksheets:
            raise ValueError("missing worksheet")
    finally:
        book.close()


if __name__ == "__main__":
    check(sys.stdin.buffer.read())
