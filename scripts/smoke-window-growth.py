"""Real capture test: a captured window grows, and clips keep the footage from both sizes with their picture and sound in step."""
import array
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from typing import Any

root = pathlib.Path.cwd()
runtime = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "resources/recorder").resolve()
hardware = "--hardware" in sys.argv[2:]
folder = root / ".cache/linux-smoke" / str(uuid.uuid4())
folder.mkdir(parents=True)
private = pathlib.Path(tempfile.mkdtemp(prefix="acroclip-native-"))
gate = folder / "writer-gate"
gate.touch()
env = dict(os.environ, ACROCLIP_ISOLATED_TEST_RUNNER="private-linux", XDG_RUNTIME_DIR=str(private), WAYLAND_DISPLAY="", XDG_SESSION_TYPE="x11",
           PULSE_SERVER="unix:" + str(private / "audio.sock"), DBUS_SESSION_BUS_ADDRESS="unix:path=" + str(private / "dbus.sock"),
           ACROCLIP_NATIVE_TEST_WRITER_GATE=str(gate), LIBGL_ALWAYS_SOFTWARE="1", GALLIUM_DRIVER="llvmpipe")
if hardware:
    env.pop("ACROCLIP_NATIVE_TEST_SOFTWARE", None)
else:
    env["ACROCLIP_NATIVE_TEST_SOFTWARE"] = "1"
for key in ["LD_LIBRARY_PATH", "LD_PRELOAD"]:
    env.pop(key, None)
display = next(number for number in range(90, 180) if not pathlib.Path(f"/tmp/.X11-unix/X{number}").exists() and not pathlib.Path(f"/tmp/.X{number}-lock").exists())
env["DISPLAY"] = f"127.0.0.1:{display}"
fps, clip_seconds = 24, 12
processes: list[subprocess.Popen[str]] = []
logs: list[Any] = []
events: list[dict[str, Any]] = []
title = "AcroClip window growth proof"


def launch(args: list[str], name: str, pipe: bool = False) -> "subprocess.Popen[str]":
    log = open(folder / (name + ".log"), "w")
    logs.append(log)
    process = subprocess.Popen(args, cwd=runtime, env=dict(env, LD_LIBRARY_PATH=str(runtime / "lib")) if pipe else env,
                               stdin=subprocess.PIPE if pipe else subprocess.DEVNULL, stdout=subprocess.PIPE if pipe else log, stderr=log, text=True)
    processes.append(process)
    return process


def until(check: Any, problem: str, timeout: float = 20) -> Any:
    deadline = time.monotonic() + timeout
    while True:
        value = check()
        if value:
            return value
        assert time.monotonic() < deadline, f"{problem}. Inspect {folder}"
        time.sleep(.02)


def event(predicate: Any, problem: str) -> dict[str, Any]:
    return until(lambda: next((value for value in list(events) if predicate(value)), None), problem)


def command(data: dict[str, Any]) -> dict[str, Any]:
    identity = str(uuid.uuid4())
    assert helper.stdin
    helper.stdin.write(json.dumps(dict(data, id=identity)) + "\n")
    helper.stdin.flush()
    result = event(lambda value: value.get("id") == identity, f"No answer to {data['action']}")
    assert result["event"] == "response", result
    return result


def status() -> dict[str, Any]:
    previous = len(events)
    command(dict(action="status"))
    return next(value for value in events[previous:] if value["event"] == "status")


def resize(width: int, height: int) -> None:
    identity = subprocess.run(["xdotool", "search", "--name", title], env=env, capture_output=True, text=True, check=True).stdout.split()[0]
    subprocess.run(["xdotool", "windowsize", identity, str(width), str(height)], env=env, check=True)


def growths() -> int:
    return (folder / "native.log").read_text(errors="replace").count("The source grew")


def grown(count: int) -> float:
    """Waits for the new size. A recorder that never gets there fails on the size of its clips."""
    deadline = time.monotonic() + 6
    while growths() < count and time.monotonic() < deadline:
        status()
        time.sleep(.02)
    return time.monotonic()


def ask(name: str, seconds: int = clip_seconds) -> None:
    command(dict(action="save", path=str(folder / f"{name}.mp4"), requestId=name, seconds=seconds, requestedAt=int(time.time() * 1000),
                 tag=json.dumps(dict(version=1, savedAt=int(time.time() * 1000), sourceId=candidate["id"]))))


def landed(name: str) -> list[dict[str, Any]]:
    """Every file of one save, oldest footage first."""
    event(lambda value: value.get("requestId") == name and value["event"] in ("saved", "error") and not value.get("earlier"), f"{name} was never saved")
    results = [value for value in list(events) if value.get("requestId") == name and value["event"] in ("saved", "error")]
    assert all(value["event"] == "saved" for value in results), results
    assert [bool(value.get("earlier")) for value in results] == [True] * (len(results) - 1) + [False], results
    return [measure(value) for value in results]


def measure(saved: dict[str, Any]) -> dict[str, Any]:
    file = saved["path"]
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", file, "-f", "null", "-"], check=True)
    probe = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-show_packets", "-show_format", "-of", "json", file]))
    video = next(stream for stream in probe["streams"] if stream["codec_type"] == "video")
    pts = sorted(float(packet["pts_time"]) for packet in probe["packets"] if packet["codec_type"] == "video")
    # The fixture flashes white and beeps at the start of every second.
    picture = subprocess.check_output(["ffmpeg", "-v", "error", "-i", file, "-map", "0:v", "-vf", "scale=1:1:flags=area,format=gray", "-fps_mode", "passthrough", "-f", "rawvideo", "-"])
    sound = array.array("f", subprocess.check_output(["ffmpeg", "-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-af", "aresample=async=1:first_pts=0", "-f", "f32le", "-"]))
    window = 240
    loud = [max(map(abs, sound[at:at + window])) > .1 for at in range(0, len(sound), window)]
    flashes = [pts[at] for at in range(1, min(len(picture), len(pts))) if picture[at] > 200 >= picture[at - 1]]
    beeps = [at * window / 48000 for at in range(20, len(loud)) if loud[at] and not any(loud[at - 20:at])]
    offsets = [min((beep - flash for beep in beeps), key=abs, default=9.) for flash in flashes]
    return dict(file=pathlib.Path(file).name, size=(video["width"], video["height"]), duration=float(probe["format"]["duration"]), frames=len(pts),
                longestFrame=max(b - a for a, b in zip(pts, pts[1:])), flashes=len(flashes), beeps=len(beeps),
                soundOffset=sorted(offsets)[len(offsets) // 2] if offsets else None, endedBefore=saved["secondsSinceCapture"], bytes=int(probe["format"]["size"]))


def whole(clip: dict[str, Any], size: tuple[int, int], shortest: float, longest: float) -> None:
    assert clip["size"] == size, ("Wrong picture size", clip)
    assert shortest <= clip["duration"] <= longest, ("Wrong length", clip, shortest, longest)
    assert clip["longestFrame"] < .1 and clip["frames"] >= (clip["duration"] - .2) * fps, ("Frames are missing", clip)
    assert clip["flashes"] >= int(clip["duration"]) - 1 and clip["beeps"] >= int(clip["duration"]) - 1, ("Picture or sound is missing", clip)


result: dict[str, Any] = {}
try:
    xvfb = launch(["Xvfb", f":{display}", "-screen", "0", "1920x1080x24", "-nolisten", "unix", "-listen", "tcp", "-ac"], "xvfb")

    def connected() -> bool:
        assert xvfb.poll() is None, "Private display exited"
        try:
            socket.create_connection(("127.0.0.1", 6000 + display), timeout=.2).close()
            return True
        except OSError:
            return False
    until(connected, "Private display did not start", 10)
    if shutil.which("pulseaudio"):
        launch(["pulseaudio", "-n", "--daemonize=no", "--exit-idle-time=-1", "--use-pid-file=no", "--disable-shm=true",
                "--load=module-native-protocol-unix socket=" + str(private / "audio.sock") + " auth-anonymous=1",
                "--load=module-null-sink sink_name=acroclip-test rate=48000 channels=2"], "audio")
    else:
        launch([sys.executable, str(root / "scripts/private-pipewire.py")], "audio")
    until((private / "audio.sock").exists, "Private audio did not start", 15)
    launch(["openbox", "--sm-disable"], "window-manager")
    time.sleep(.5)
    launch(["ffplay", "-v", "error", "-window_title", title, "-f", "lavfi",
            "-i", f"testsrc2=size=640x360:rate={fps},drawbox=color=white:t=fill:enable='lt(mod(t,1),0.15)'[out0];"
                  "aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,1),0.15)':s=48000[out1]"], "fixture")
    helper = launch([str(runtime / "acroclip-recorder"), str(runtime)], "native", True)
    output = helper.stdout
    assert output
    threading.Thread(target=lambda: [events.append(json.loads(line)) for line in output], daemon=True).start()
    event(lambda value: value["event"] == "ready", "The recorder never became ready")

    def offered() -> Any:
        previous = len(events)
        command(dict(action="candidates"))
        listing = next(value for value in events[previous:] if value["event"] == "candidates")
        return next((value for value in listing["windows"] if value["name"] == title), None)
    candidate = until(offered, "The private window was never offered")
    command(dict(action="start", sourceKind="app", sourceId=candidate["id"], pid=candidate["pid"], sourceName="Window growth proof", quality="custom",
                 recordingPresetVersion=1, recordingSizeVersion=2, resolutionLimit=1080, customFPS=fps, customCQ=28, clipSeconds=clip_seconds,
                 captureAudio=True, microphone=False, allowSoftwareEncoder=True))
    until(lambda: status()["availableSeconds"] > 5, "Nothing was recorded", 30)

    ask("before", 4)
    resize(1280, 720)
    before = landed("before")
    # This save is still being written when the size changes.
    gate.unlink()
    ask("during", 4)
    switched = grown(1)
    ask("right-after", 3)
    gate.touch()
    during, right_after = landed("during"), landed("right-after")
    time.sleep(max(0, switched + 4 - time.monotonic()))
    ask("across")
    across = landed("across")
    # The earlier part is on disk now, so asking again must not save it twice.
    ask("across-again")
    again = landed("across-again")

    resize(1700, 956)
    grown(2)
    time.sleep(3)
    ask("grown-twice")
    twice = landed("grown-twice")
    switches = growths()
    resize(640, 360)
    time.sleep(6.5)
    assert growths() == switches, "Shrinking started a new recording"
    ask("after")
    after = landed("after")
    result = dict(before=before, during=during, rightAfter=right_after, across=across, acrossAgain=again, grownTwice=twice, after=after)

    small, middle, large = (640, 360), (1280, 720), (1700, 956)
    for clips, count in ((before, 1), (during, 1), (right_after, 1), (across, 2), (again, 1), (twice, 2), (after, 1)):
        assert len(clips) == count, (f"Expected {count} files", clips)
    whole(before[0], small, 3.5, 5.5)
    whole(during[0], small, 3.5, 5.5)
    whole(right_after[0], small, 1.5, 4.2)
    whole(across[0], small, 5, 10)
    whole(across[1], middle, 2.5, 5.5)
    whole(again[0], middle, 3, 6.5)
    whole(twice[1], large, 2, 4.5)
    whole(after[0], large, 9, 13.2)
    # The moment before the switch survives, and the two files leave out only the time the encoder needed to start again.
    whole(twice[0], middle, 7, 11)
    holes = [clips[0]["endedBefore"] - clips[1]["duration"] for clips in (across, twice)]
    # The software encoder still holds about a second of frames when it stops.
    assert 0 <= min(holes) and max(holes) < (.6 if hardware else 1.6), ("Footage went missing at the switch", holes)
    offsets = [clip["soundOffset"] for clips in result.values() for clip in clips]
    assert max(offsets) - min(offsets) < .06, ("Sound moved against the picture", offsets)
    result["holes"] = holes
    command(dict(action="stop"))
    assert helper.stdin
    helper.stdin.write('{"action":"exit"}\n')
    helper.stdin.flush()
    assert helper.wait(timeout=10) == 0
    print("A window that grew kept the footage from both sizes", folder)
finally:
    for name, clips in result.items():
        print(name, *(clips if name != "holes" else [clips]), sep="\n   ")
    for process in reversed(processes):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
    for log in logs:
        log.close()
    (folder / "events.json").write_text(json.dumps(events, indent=2))
    shutil.rmtree(private, ignore_errors=True)
