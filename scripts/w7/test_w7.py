import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from compare import matches, structured
from prototype import Prototype, parse
from rerun import run_case
from verify import open_verified, score


class W7Tests(unittest.TestCase):
    def test_rejects_modified_archive_before_decoding(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "W7-GLM.zip"
            path.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                open_verified(path)

    def test_locations_preserve_source_line_numbers(self):
        parts = parse(
            "---\ntitle: abc\n---\n# 标题\n<!--\n注释\n-->\n条款\n## 例外\n无"
        )
        self.assertEqual([(p["a"], p["b"]) for p in parts], [(8, 8), (10, 10)])

    def test_retrieved_and_cited_are_different(self):
        result = {
            "rank": ["V01", "R02"],
            "evidence": [
                {"doc": "V01", "id": 1, "a": 2, "b": 8},
                {"doc": "R02", "id": 2, "a": 4, "b": 4},
            ],
        }

        def evaluate(answer):
            return score(result, answer, "P01,V01 R02", "V01:8 R01:3,R02:4")

        self.assertEqual(evaluate("[1][9]"), {"doc": True, "has": True, "cite": False})
        self.assertTrue(evaluate("【1，2】")["cite"])

    def test_content_and_structure_are_different(self):
        row = ["线路1", "130", "200"]
        self.assertTrue(matches(row, "线路1 130 200"))
        self.assertFalse(structured(row, "线路1 130 200"))
        self.assertTrue(structured(row, "|线路1|130|200|"))
        self.assertFalse(matches(row, "|线路1|200|130|"))

    def test_rerun_has_no_verdict(self):
        index = Prototype(
            {"V01": {"title": "测试", "parts": parse("# 标题\n测试正文")}},
            [{"text": "测试主题"}],
        )
        for route in "ABC":
            budgets = []

            def generate(prompt, budget, budgets=budgets):
                budgets.append(budget)
                return "V01 测试" if budget == 85 else "新回答"

            result = run_case(index, "测试", route, generate)
            self.assertEqual(budgets, [200] if route == "A" else [85, 200])
            self.assertEqual(result["answer"], "新回答")
            self.assertIsNone(result["review"])
            self.assertNotIn("correct", result)
