"""Run with python -B -m unittest discover -s parser in the parser environment."""
import io
import resource
import unittest
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import parse


def archive(*parts, compression=ZIP_DEFLATED):
    data = io.BytesIO()
    with ZipFile(data, "w", compression) as output:
        for name, body in parts:
            output.writestr(name, body)
    data.seek(0)
    return data


class Preflight(unittest.TestCase):
    def test_streams_every_member_with_a_shared_budget(self):
        for compression in (ZIP_STORED, ZIP_DEFLATED):
            data = archive(("word/data.xml", "<a>hello</a>"), ("media/image", b"abcd"), compression=compression)
            with patch.object(parse, "CHUNK", 3), patch.object(parse, "MAX_EXPANDED", 16), \
                    patch.object(ZipFile, "read", side_effect=AssertionError("unbounded read")):
                parse.preflight(data)
            with patch.object(parse, "MAX_EXPANDED", 15), self.assertRaises(parse.Limit):
                parse.preflight(data)

    def test_declared_size_must_match_the_stream(self):
        # Exercise the size probe with tiny in-memory metadata fixtures only.
        original = ZipFile.infolist
        for size, error in [(3, parse.Limit), (5, ValueError)]:
            def metadata(z, size=size):
                entries = original(z)
                entries[0].file_size = size
                return entries

            data = archive(("media/data", b"1234"))
            with patch.object(ZipFile, "infolist", metadata), self.assertRaises(error):
                parse.preflight(data)

    def test_xml_and_relationship_guards_are_still_enforced(self):
        link = '<r><l TargetMode="External" Type="test/{0}" /></r>'
        parse.preflight(archive(("a.rels", link.format("hyperlink"))))
        for part in [("a.rels", link.format("image")), ("a.xml", "<!DOCTYPE a><a/>"),
                     ("../a.xml", "<a/>"), ("word/embeddings/a", b"01")]:
            with self.assertRaises(ValueError):
                parse.preflight(archive(part))

    def test_child_limits_do_not_change_the_server(self):
        with patch.object(resource, "setrlimit") as set_limit:
            parse.limits()
        set_limit.assert_any_call(resource.RLIMIT_AS, (1200 << 20, 1200 << 20))
        set_limit.assert_any_call(resource.RLIMIT_NPROC, (1024, 1024))
