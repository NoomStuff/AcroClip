"""Rejection checks for the single controlled module source exception."""
import copy
import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

import controlled_wayland_sources as controlled


class ControlledModuleTest(unittest.TestCase):
    def proof(self):
        return {"obsVersion": "32.2.0", "sourceArchive": {"sha256": controlled.OBS_SHA, "size": controlled.OBS_SIZE},
                "sourceHashes": dict.fromkeys(controlled.INPUTS, "a" * 64),
                "module": {"name": "linux-pipewire.so", "sha256": "b" * 64, "size": 100},
                "compilerVersion": "pinned compiler", "compilerInputs": [{}] * 4,
                "buildEvidence": [{}], "headers": [{}], "linkerInputs": [{}], "linkerPaths": {"/lib": "/lib"}}

    def test_other_archive_recipe_or_binary_never_gets_exception(self):
        original = self.proof()
        controlled.validate_identity(original)
        for key, value in [("sha256", "f" * 64), ("size", controlled.OBS_SIZE + 1)]:
            modified = copy.deepcopy(original)
            modified["sourceArchive"][key] = value
            with self.assertRaises(ValueError):
                controlled.validate_identity(modified)
        for modification in [lambda p: p["sourceHashes"].pop("native/wayland/obs-pipewire-health.patch"),
                             lambda p: p["module"].update(name="obs-ffmpeg.so"),
                             lambda p: p.pop("compilerInputs"), lambda p: p.pop("linkerPaths")]:
            modified = copy.deepcopy(original)
            modification(modified)
            with self.assertRaises(ValueError):
                controlled.validate_identity(modified)

    def test_changed_module_is_rejected_before_source_exception(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "proof.json").write_text(json.dumps(self.proof()))
            record = {"proof": "proof.json", "path": controlled.MODULE}
            with self.assertRaisesRegex(ValueError, "actual staged build"):
                controlled.verify_inputs(root, record, {"waylandModule": self.proof()}, "f" * 64, 100)

    def test_exact_replay_rejects_changed_glad_patch_offset_and_extra_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            names = ["plugins/linux-pipewire/pipewire.c", *[f"deps/glad/include/header{i}.h" for i in range(11)]]
            content = b"old\nkeep\n"
            original = dict.fromkeys(names, hashlib.sha256(content).hexdigest())
            patched = {**original, names[0]: hashlib.sha256(b"new\nkeep\n").hexdigest()}
            archive = root / "source.tar"
            with tarfile.open(archive, "w") as package:
                for name in names:
                    member = tarfile.TarInfo("obs/" + name)
                    member.size = len(content)
                    package.addfile(member, io.BytesIO(content))
            health = root / "health.patch"
            exact = "--- a/plugins/linux-pipewire/pipewire.c\n+++ b/plugins/linux-pipewire/pipewire.c\n@@ -1,2 +1,2 @@\n-old\n+new\n keep\n"
            health.write_text(exact)
            controlled.replay_sources(archive, health, original, patched)
            for wrong in [{**patched, names[1]: "0" * 64}, {**patched, "deps/glad/extra.c": "0" * 64}]:
                with self.assertRaises(ValueError):
                    controlled.replay_sources(archive, health, original, wrong)
            health.write_text(exact.replace("@@ -1,2 +1,2 @@", "@@ -2,2 +2,2 @@"))
            with self.assertRaisesRegex(ValueError, "patch replay failed"):
                controlled.replay_sources(archive, health, original, patched)
            health.write_text(exact.replace("plugins/linux-pipewire/pipewire.c", "../private"))
            with self.assertRaisesRegex(ValueError, "outside"):
                controlled.replay_sources(archive, health, original, patched)


if __name__ == "__main__":
    unittest.main()
