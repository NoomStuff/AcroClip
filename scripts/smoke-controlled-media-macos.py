"""Exercise macOS controlled imports, PNG thumbnails and exact decoded pixels."""
import hashlib
import json
import os
import platform
import re
from pathlib import Path
import subprocess
import sys
import tempfile

project = Path.cwd()
architecture = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
directory = project / f"work/controlled-media/macos-{architecture}"
controlled = directory / "ffmpeg"
probe = directory / "ffprobe"
reference = Path(os.environ["ACROCLIP_REFERENCE_FFMPEG"])
if controlled.resolve() == reference.resolve():
    raise RuntimeError("Use an independent reference FFmpeg to generate fixtures")
temporary = Path(tempfile.mkdtemp(prefix="acroclip-macos-codecs-"))

def run(binary, args):
    try:
        return subprocess.check_output([str(binary), "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1", *args], stderr=subprocess.PIPE, timeout=120)
    except subprocess.CalledProcessError as error:
        print(error.stderr.decode(errors="replace"), file=sys.stderr, flush=True)
        raise

def first_frame(binary, clip):
    output = subprocess.run([str(binary), "-hide_banner", "-nostdin", "-threads", "1", "-i", str(clip), "-map", "0:v:0", "-frames:v", "1", "-vf", "showinfo", "-f", "null", "-"], capture_output=True, timeout=120, check=True).stderr.decode(errors="replace")
    found = re.search(r"fmt:(\S+) .*? s:(\S+) .*?checksum:([0-9A-F]+) plane_checksum:\[([0-9A-F ]+)\]", output)
    assert found, output
    return found.groups()

fixtures = [
    ("h264-aac.mp4", "libx264", "aac", ["-preset", "ultrafast"]),
    ("hevc-10bit.mkv", "libx265", "aac", ["-pix_fmt", "yuv420p10le", "-preset", "ultrafast", "-x265-params", "pools=1:frame-threads=1:log-level=error"]),
    ("av1-aac.mp4", "libaom-av1", "aac", ["-cpu-used", "8", "-threads", "1", "-crf", "35"]),
    ("vp9-opus.webm", "libvpx-vp9", "libopus", ["-deadline", "realtime", "-cpu-used", "8", "-threads", "1"]),
    ("vp8-vorbis.webm", "libvpx", "libvorbis", ["-deadline", "realtime", "-cpu-used", "8", "-threads", "1"]),
    ("h264-flac.mkv", "libx264", "flac", ["-preset", "ultrafast"]),
    ("h264-mp3.mkv", "libx264", "libmp3lame", ["-preset", "ultrafast"]),
    ("h264-pcm.mov", "libx264", "pcm_s16le", ["-preset", "ultrafast"]),
]
results = []
for name, video, audio, options in fixtures:
    clip = temporary / name
    run(reference, ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24", "-f", "lavfi", "-i", "sine=frequency=550:sample_rate=48000", "-t", "1.25", "-c:v", video, *options, "-c:a", audio, "-y", str(clip)])
    info = json.loads(subprocess.check_output([str(probe), "-v", "error", "-show_streams", "-show_format", "-of", "json", str(clip)], timeout=20))
    duration = float(info["format"]["duration"])
    assert 1.2 <= duration <= 1.4, (name, duration)
    assert any(stream.get("codec_type") == "audio" for stream in info["streams"]), name
    run(controlled, ["-xerror", "-i", str(clip), "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "/dev/null"])
    png = temporary / f"{name}.png"
    run(controlled, ["-i", str(clip), "-map", "0:v:0", "-frames:v", "1", "-c:v", "png", "-y", str(png)])
    assert png.stat().st_size > 0, f"No PNG thumbnail: {name}"
    # Decoders are bit-exact, but swscale's conversion to RGB changes between FFmpeg releases.
    # showinfo checksums the frame as the decoder returned it, before any conversion.
    pixels = [first_frame(binary, clip) for binary in (reference, controlled)]
    assert pixels[0] == pixels[1], f"Decoded first frame differs: {name} {pixels}"
    results.append({"format": name, "duration": duration, "fullDecode": True, "firstFrameMatches": True})
    print(f"Passed {name}", flush=True)
verification = directory / "verification"
verification.mkdir(exist_ok=True)
(verification / "codecs.json").write_text(json.dumps({"controlledSha256": hashlib.sha256(controlled.read_bytes()).hexdigest(), "referenceSha256": hashlib.sha256(reference.read_bytes()).hexdigest(), "results": results}, indent=2) + "\n")
print(f"macOS controlled media passed {len(results)} independent fixtures. Proof in {verification}")
