import importlib.util
import io
from pathlib import Path
import tarfile
import hashlib
import unittest
import urllib.error
from unittest.mock import patch
import tempfile

spec = importlib.util.spec_from_file_location("collector", Path(__file__).with_name("collect-linux-sources.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


class SourceEvidenceTest(unittest.TestCase):
    def test_retry_still_requires_the_exact_expected_source_digest(self):
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary) / "source.tar.xz"
            content = b"exact source bytes"
            unavailable = urllib.error.HTTPError("https://example.org/source", 503, "Unavailable", None, None)
            with patch.object(collector.urllib.request, "urlopen", side_effect=[unavailable, io.BytesIO(content)]) as request, patch.object(collector.time, "sleep"):
                collector.download("https://example.org/source", target, hashlib.sha256(content).hexdigest())
                self.assertEqual(request.call_count, 2)
            self.assertEqual(target.read_bytes(), content)
            with patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(b"different bytes")):
                with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                    collector.download("https://example.org/source", target, "0" * 64)
            self.assertEqual(target.read_bytes(), content)

    def test_binary_member_bytes_and_symlink_are_proven_without_extracting(self):
        data = io.BytesIO()
        content = b"actual bundled code"
        with tarfile.open(fileobj=data, mode="w") as archive:
            member = tarfile.TarInfo("./usr/lib/libfoo.so.1.2")
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
            link = tarfile.TarInfo("./usr/lib/libfoo.so.1")
            link.type = tarfile.SYMTYPE
            link.linkname = "libfoo.so.1.2"
            archive.addfile(link)
        expected = hashlib.sha256(content).hexdigest()
        self.assertEqual(collector.match_member(data.getvalue(), "libfoo.so.1", expected), "./usr/lib/libfoo.so.1.2")
        self.assertIsNone(collector.match_member(data.getvalue(), "libfoo.so.1", "0" * 64))
        # Packaging can rename the versioned member to an unversioned loader name.
        # Collection uses the resolved installed name, then verification binds
        # the staged bytes to that exact recorded package member.
        member = collector.match_member(data.getvalue(), "libfoo.so.1.2", expected)
        self.assertEqual(member, "./usr/lib/libfoo.so.1.2")
        self.assertEqual(collector.match_member(data.getvalue(), member, expected, exact=True), member)
        self.assertIsNone(collector.match_member(data.getvalue(), "./elsewhere/libfoo.so.1.2", expected, exact=True))
        self.assertIsNone(collector.match_member(data.getvalue(), member, "0" * 64, exact=True))

    def test_upstream_archive_names_cannot_escape_download_directory(self):
        self.assertEqual(collector.archive_name("foo_1.2-3ubuntu0~24.04.1.tar.xz"), "foo_1.2-3ubuntu0~24.04.1.tar.xz")
        for name in ["../secret", "/etc/passwd", "foo/bar", ".."]:
            with self.assertRaises(ValueError):
                collector.archive_name(name)


if __name__ == "__main__":
    unittest.main()
