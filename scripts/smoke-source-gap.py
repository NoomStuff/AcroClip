"""Real capture test: a captured window disappears and comes back, and the clip keeps the footage from both sides of the gap."""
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

root = pathlib.Path.cwd()
runtime = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "resources/recorder").resolve()
folder = root / ".cache/linux-smoke" / str(uuid.uuid4())
folder.mkdir(parents=True)
private = pathlib.Path(tempfile.mkdtemp(prefix="acroclip-native-"))
env = dict(os.environ, ACROCLIP_ISOLATED_TEST_RUNNER="private-linux", XDG_RUNTIME_DIR=str(private), WAYLAND_DISPLAY="", XDG_SESSION_TYPE="x11",
           ACROCLIP_NATIVE_TEST_SOFTWARE="1", LIBGL_ALWAYS_SOFTWARE="1", GALLIUM_DRIVER="llvmpipe")
env["LD_LIBRARY_PATH"] = str(runtime / "lib")
display = next(number for number in range(90, 180) if not pathlib.Path(f"/tmp/.X11-unix/X{number}").exists() and not pathlib.Path(f"/tmp/.X{number}-lock").exists())
env["DISPLAY"] = f"127.0.0.1:{display}"
processes, logs, events = [], [], []
title = "AcroClip source gap proof"


def launch(args, name, pipe=False, bundled=False):
    log = open(folder / (name + ".log"), "w")
    logs.append(log)
    own = env if bundled else {key: value for key, value in env.items() if key != "LD_LIBRARY_PATH"}
    process = subprocess.Popen(args, cwd=runtime, env=own, stdin=subprocess.PIPE if pipe else subprocess.DEVNULL,
                               stdout=subprocess.PIPE if pipe else log, stderr=log, text=True)
    processes.append(process)
    return process


def wait(predicate, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in list(events):
            if predicate(event):
                return event
        if helper.poll() is not None:
            raise RuntimeError(f"Recorder exited {helper.returncode}. Inspect {folder}")
        time.sleep(0.02)
    raise RuntimeError(f"Native command timed out. Inspect {folder}")


def command(data):
    identity = str(uuid.uuid4())
    helper.stdin.write(json.dumps(dict(data, id=identity)) + "\n")
    helper.stdin.flush()
    result = wait(lambda event: event.get("id") == identity)
    assert result["event"] == "response", result
    return result


def status():
    previous = len(events)
    command(dict(action="status"))
    return next(event for event in events[previous:] if event["event"] == "status")


def window(action):
    found = subprocess.run(["xdotool", "search", "--name", title], env=env, capture_output=True, text=True, check=True).stdout.split()
    for identity in found:
        subprocess.run(["xdotool", action, identity], env=env, check=True)


try:
    xvfb = launch(["Xvfb", f":{display}", "-screen", "0", "640x360x24", "-nolisten", "unix", "-listen", "tcp", "-ac"], "xvfb")
    deadline = time.monotonic() + 10
    while True:
        assert xvfb.poll() is None, "Private display exited"
        try:
            socket.create_connection(("127.0.0.1", 6000 + display), timeout=.2).close()
            break
        except OSError:
            assert time.monotonic() < deadline, "Private display did not start"
            time.sleep(.1)
    launch(["openbox", "--sm-disable"], "window-manager")
    launch(["ffplay", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=120", "-window_title", title, "-an"], "fixture")
    helper = launch([str(runtime / "acroclip-recorder"), str(runtime)], "native", True, True)
    threading.Thread(target=lambda: [events.append(json.loads(line)) for line in helper.stdout], daemon=True).start()
    wait(lambda event: event["event"] == "ready")
    candidate = None
    for attempt in range(40):
        previous = len(events)
        command(dict(action="candidates"))
        listing = next(event for event in events[previous:] if event["event"] == "candidates")
        candidate = next((value for value in listing["windows"] if value["name"] == title), None)
        if candidate:
            break
        time.sleep(.2)
    assert candidate, "Animated private application missing"
    command(dict(action="start", sourceKind="app", sourceId=candidate["id"], pid=candidate["pid"], sourceName="Source gap proof", quality="custom",
                 customWidth=640, customHeight=360, customFPS=24, customCQ=28, clipSeconds=12, captureAudio=False, microphone=False,
                 allowSoftwareEncoder=True))
    for attempt in range(150):
        state = status()
        if not state["waiting"] and state["availableSeconds"] > 3.5:
            break
        time.sleep(.2)
    assert state["availableSeconds"] > 3.5, state
    before = state["availableSeconds"]
    window("windowunmap")
    for attempt in range(50):
        if status()["waiting"]:
            break
        time.sleep(.1)
    assert status()["waiting"], "The unmapped window still counted as available"
    time.sleep(3)
    window("windowmap")
    for attempt in range(50):
        if not status()["waiting"]:
            break
        time.sleep(.1)
    time.sleep(.5)
    command(dict(action="save", path=str(folder / "after-gap.mkv"), requestId="after-gap", seconds=3, requestedAt=int(time.time() * 1000)))
    short = wait(lambda event: event.get("requestId") == "after-gap" and event["event"] in ("saved", "error"))
    assert short["event"] == "saved", short
    shortDuration = float(json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-of", "json", str(folder / "after-gap.mkv")]))["format"]["duration"])
    assert short["gapSeconds"] == 0 and shortDuration < 3, ("A short clip after the gap opened on footage from before it", short, shortDuration)
    time.sleep(1.5)
    state = status()
    assert not state["waiting"], state
    buffered = state["availableSeconds"]
    assert before + 1 < buffered < before + 4.5, ("The buffer should hold both sides of the gap without it", before, buffered)
    command(dict(action="save", path=str(folder / "gap.mkv"), requestId="gap", requestedAt=int(time.time() * 1000)))
    saved = wait(lambda event: event.get("requestId") == "gap" and event["event"] in ("saved", "error"))
    assert saved["event"] == "saved", saved
    assert 2 < saved["gapSeconds"] < 6, ("The cut should match the time the window was gone", saved)
    file = folder / "gap.mkv"
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(file), "-f", "null", "-"], check=True)
    probe = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_packets", "-show_format", "-of", "json", str(file)]))
    pts = sorted(float(packet["pts_time"]) for packet in probe["packets"])
    interval = max(b - a for a, b in zip(pts, pts[1:]))
    duration = float(probe["format"]["duration"])
    assert interval < .2, ("The clip kept the time the window was gone", interval)
    assert duration > before + 1, ("The clip lost the footage from before the window went away", duration, before)
    command(dict(action="stop"))
    helper.stdin.write('{"action":"exit"}\n')
    helper.stdin.flush()
    assert helper.wait(timeout=10) == 0
    result = dict(shortClipDuration=shortDuration, bufferedBefore=before, bufferedAfter=buffered, gapSeconds=saved["gapSeconds"], duration=duration, maximumFrameInterval=interval)
    (folder / "source-gap-proof.json").write_text(json.dumps(result, indent=2))
    print("A window that went away and came back kept the footage before the gap and cut the gap itself", result, folder)
finally:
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
