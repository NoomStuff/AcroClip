#!/usr/bin/env python3
"""Pin and keep the Launchpad metadata a Linux candidate log reports as unpinned.

Run it when Ubuntu updates a bundled package: gh run view --job <id> --log | python3 scripts/pin-linux-sources.py
Review the diff like code. A pin decides which bytes count as that build's official record.
"""
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import urllib.request

PINS = Path(__file__).with_name("linux-source-pins.json")
spec = importlib.util.spec_from_file_location("collector", Path(__file__).with_name("collect-linux-sources.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def unpinned(log):
    return sorted(set(re.findall(r"Unpinned source metadata: (https://launchpad\.net/\S+\.(?:changes|dsc|buildinfo))\b", log)))


def add_pins(pins, files):
    """New pins for `files` (URL to bytes). A pin never changes: a Launchpad URL names one immutable build record."""
    result = dict(pins)
    for url, data in files.items():
        pin = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
        if result.setdefault(url, pin) != pin:
            raise ValueError(f"Launchpad now serves other bytes for pinned {url}")
    # A build's .changes lists its .buildinfo, so the two pins have to agree.
    for url, data in files.items():
        if not url.endswith(".changes"):
            continue
        for record in collector.paragraphs(data.decode()):
            for line in record.get("Checksums-Sha256", "").splitlines():
                if line.strip().endswith(".buildinfo"):
                    sha256, size, name = line.split()
                    pin = result.get(url.rsplit("/", 1)[0] + "/" + name)
                    if pin and pin != {"sha256": sha256, "size": int(size)}:
                        raise ValueError(f"{name} differs from the checksum its .changes gives")
    return dict(sorted(result.items()))


if __name__ == "__main__":
    pins = json.loads(PINS.read_text())
    files = {}
    for url in unpinned(sys.stdin.read()):
        with collector.source_response(urllib.request.Request(url, headers={"User-Agent": "AcroClip-source-collector/1"})) as response:
            files[url] = response.read()
    for url, data in files.items():
        record = collector.source_record(url)
        if record.exists() and record.read_bytes() != data:
            raise ValueError(f"Another build already keeps a record named {record.name}")
        record.write_bytes(data)
    PINS.write_text(json.dumps(add_pins(pins, files), indent=3) + "\n")
    print(f"Pinned {len(files)} files, {len(pins)} were already pinned.")
