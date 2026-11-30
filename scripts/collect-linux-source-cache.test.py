import hashlib
import importlib.util
import io
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cached_collector", Path(__file__).with_name("collect-linux-sources.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
pin_spec = importlib.util.spec_from_file_location("pinner", Path(__file__).with_name("pin-linux-sources.py"))
pinner = importlib.util.module_from_spec(pin_spec)
pin_spec.loader.exec_module(pinner)


class VerifiedDownloadCacheTest(unittest.TestCase):
    def test_cross_job_reuse_checks_authoritative_digest_and_size(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"immutable source"
            digest = hashlib.sha256(data).hexdigest()
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}):
                with patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(data)) as network:
                    collector.download("https://example.org/source", root / "job1/source", digest, len(data))
                    self.assertEqual(network.call_count, 1)
                with patch.object(collector.urllib.request, "urlopen", side_effect=AssertionError("Cache hit must not fetch")):
                    collector.download("https://example.org/source", root / "job2/source", digest, len(data))
                self.assertEqual((root / "job2/source").read_bytes(), data)

    def test_changed_cache_is_rejected_and_replaced_only_with_verified_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"official bytes"
            digest = hashlib.sha256(data).hexdigest()
            cached = root / "cache" / digest[:2] / digest
            cached.parent.mkdir(parents=True)
            cached.write_bytes(b"changed bytes!")
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}), patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(data)) as network:
                collector.download("https://example.org/source", root / "source", digest, len(data))
            self.assertEqual(network.call_count, 1)
            self.assertEqual(cached.read_bytes(), data)

    def test_failed_input_never_enters_cache_or_completed_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            digest = hashlib.sha256(b"expected").hexdigest()
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}), patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(b"wrong")):
                with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                    collector.download("https://example.org/source", root / "source", digest, 8)
            self.assertFalse((root / "source").exists())
            self.assertFalse((root / "cache" / digest[:2] / digest).exists())
            self.assertFalse(list(root.glob("*.pending")))

    def test_correct_hash_does_not_override_wrong_expected_size(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"exact"
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}), patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(data)):
                with self.assertRaisesRegex(ValueError, "size mismatch"):
                    collector.download("https://example.org/source", root / "source", hashlib.sha256(data).hexdigest(), len(data) + 1)
            self.assertFalse((root / "source").exists())

    def test_concurrent_identical_downloads_share_one_verified_cache_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = b"shared exact source"
            digest = hashlib.sha256(data).hexdigest()
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}), patch.object(collector.urllib.request, "urlopen", side_effect=lambda *args, **kwargs: io.BytesIO(data)) as network:
                with ThreadPoolExecutor(max_workers=4) as workers:
                    list(workers.map(lambda index: collector.download("https://example.org/source", root / str(index), digest, len(data)), range(8)))
                self.assertEqual(network.call_count, 1)
            self.assertTrue(all((root / str(index)).read_bytes() == data for index in range(8)))

    def test_connection_retries_stop_after_four_attempts(self):
        with patch.object(collector.urllib.request, "urlopen", side_effect=TimeoutError), patch.object(collector.time, "sleep") as pause:
            with self.assertRaisesRegex(RuntimeError, "four attempts"):
                collector.source_response("https://example.org/source", timeout=1)
            self.assertEqual(pause.call_count, 3)

    def test_publication_metadata_is_memoized_only_in_process_and_copied(self):
        collector._official_json.cache_clear()
        with patch.object(collector.urllib.request, "urlopen", side_effect=lambda *args, **kwargs: io.BytesIO(json.dumps({"entries": [{"version": "1"}]}).encode())) as network:
            first = collector.official_json("https://api.launchpad.net/1.0/fixture")
            first["entries"][0]["version"] = "rewritten"
            self.assertEqual(collector.official_json("https://api.launchpad.net/1.0/fixture")["entries"][0]["version"], "1")
            self.assertEqual(network.call_count, 1)
        collector._official_json.cache_clear()


    def test_pinned_metadata_survives_an_outage_and_refuses_other_bytes(self):
        url = "https://launchpad.net/ubuntu/+source/demo/1/+build/1/+files/demo_1_amd64.changes"
        data = b"official record"
        pins = {url: {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}}
        with tempfile.TemporaryDirectory() as directory, patch.object(collector, "source_pins", return_value=pins):
            root = Path(directory)
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}):
                with patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(b"tampered bytes!")):
                    with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                        collector.download_pinned(url, root / "bad")
                self.assertFalse((root / "bad").exists())
                with patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(data)):
                    collector.download_pinned(url, root / "job1")
                with patch.object(collector.urllib.request, "urlopen", side_effect=AssertionError("Launchpad is down")):
                    collector.download_pinned(url, root / "job2")
                self.assertEqual((root / "job2").read_bytes(), data)

    def test_unpinned_metadata_never_comes_from_the_cache(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(collector, "source_pins", return_value={}):
            root = Path(directory)
            with patch.dict(os.environ, {"ACROCLIP_SOURCE_DOWNLOAD_CACHE": str(root / "cache")}):
                for job in ("job1", "job2"):
                    with patch.object(collector.urllib.request, "urlopen", return_value=io.BytesIO(b"record")) as network:
                        collector.download_pinned("https://launchpad.net/x.dsc", root / job)
                        self.assertEqual(network.call_count, 1)
            self.assertFalse((root / "cache").exists())

    def test_committed_pins_are_well_formed(self):
        collector.source_pins.cache_clear()
        self.assertGreater(len(collector.source_pins()), 0)

    def test_every_pinned_file_is_kept_in_the_repository(self):
        collector.source_pins.cache_clear()
        records = {collector.source_record(url): pin for url, pin in collector.source_pins().items()}
        self.assertEqual(len(records), len(collector.source_pins()))
        self.assertEqual(set(records), set(Path(__file__).with_name("linux-source-records").iterdir()))
        with tempfile.TemporaryDirectory() as directory, patch.object(collector, "download", side_effect=AssertionError("asked Launchpad")):
            for number, url in enumerate(collector.source_pins()):
                target = Path(directory) / str(number)
                collector.download_pinned(url, target)
                self.assertEqual(hashlib.sha256(target.read_bytes()).hexdigest(), collector.source_pins()[url]["sha256"])

    def test_a_changed_record_is_never_used(self):
        url = "https://launchpad.net/demo/demo_1.dsc"
        with tempfile.TemporaryDirectory() as directory, patch.object(collector, "source_pins", return_value={url: {"sha256": "a" * 64, "size": 5}}):
            record = Path(directory) / "record"
            record.write_bytes(b"other")
            with patch.object(collector, "source_record", return_value=record), patch.object(collector, "download") as download:
                collector.download_pinned(url, Path(directory) / "target")
            download.assert_called_once_with(url, Path(directory) / "target", "a" * 64, 5)

    def test_pins_never_change_and_agree_with_their_changes_file(self):
        base = "https://launchpad.net/ubuntu/+source/demo/1/+build/1/+files/"
        info = b"build record"
        good = f"Format: 1.8\nChecksums-Sha256:\n {hashlib.sha256(info).hexdigest()} {len(info)} demo_1.buildinfo\n".encode()
        pins = pinner.add_pins({}, {base + "demo_1.changes": good, base + "demo_1.buildinfo": info})
        self.assertEqual(len(pins), 2)
        with self.assertRaisesRegex(ValueError, "other bytes"):
            pinner.add_pins(pins, {base + "demo_1.changes": good + b"x"})
        with self.assertRaisesRegex(ValueError, "differs from the checksum"):
            pinner.add_pins({}, {base + "demo_1.changes": good, base + "demo_1.buildinfo": b"another one!"})
        log = f"Unpinned source metadata: {base}demo_1.changes\nUnpinned source metadata: https://example.org/evil.dsc\n"
        self.assertEqual(pinner.unpinned(log), [base + "demo_1.changes"])


if __name__ == "__main__":
    unittest.main()
