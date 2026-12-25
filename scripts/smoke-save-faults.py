"""Real capture test: saves that hit a full drive, a changed clock or a dead process never pass for finished clips."""
import json
import os
import pathlib
import resource
import shutil
import signal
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
display = next(number for number in range(90, 180) if not pathlib.Path(f"/tmp/.X11-unix/X{number}").exists() and not pathlib.Path(f"/tmp/.X{number}-lock").exists())
env["DISPLAY"] = f"127.0.0.1:{display}"
processes, logs, events = [], [], []
seconds = 4
title = "AcroClip save faults proof"


def launch(args, name, **options):
    log = open(folder / (name + ".log"), "w")
    logs.append(log)
    process = subprocess.Popen(args, **{**dict(cwd=runtime, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, text=True), **options})
    processes.append(process)
    return process


def wait(predicate, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in list(events):
            if predicate(event):
                return event
        assert helper.poll() is None, f"Recorder exited {helper.returncode}. Inspect {folder}"
        time.sleep(.01)
    raise RuntimeError(f"Native command timed out. Inspect {folder}")


def command(data):
    identity = str(uuid.uuid4())
    helper.stdin.write(json.dumps(dict(data, id=identity)) + "\n")
    helper.stdin.flush()
    result = wait(lambda event: event.get("id") == identity)
    assert result["event"] == "response", result


def request(path, **extra):
    identity = str(uuid.uuid4())
    command(dict(dict(action="save", path=str(path), requestId=identity, requestedAt=int(time.time() * 1000)), **extra))
    return identity


def result(identity):
    return wait(lambda event: event.get("requestId") == identity and event["event"] in ("saved", "error"))


def duration(path):
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"], check=True)
    return float(json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-of", "json", str(path)]))["format"]["duration"])


try:
    xvfb = launch(["Xvfb", f":{display}", "-screen", "0", "640x360x24", "-nolisten", "unix", "-listen", "tcp", "-ac"], "xvfb")
    deadline = time.monotonic() + 10
    while socket.socket().connect_ex(("127.0.0.1", 6000 + display)):
        assert xvfb.poll() is None and time.monotonic() < deadline, "Private display did not start"
        time.sleep(.1)
    launch(["openbox", "--sm-disable"], "window-manager")
    launch(["ffplay", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24,noise=alls=30:allf=t", "-window_title", title, "-an"], "fixture")
    # Past a file size limit writes fail like on a full drive, once its signal is ignored. The muxer inherits both.
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    helper = launch([str(runtime / "acroclip-recorder"), str(runtime)], "native", env=dict(env, LD_LIBRARY_PATH=str(runtime / "lib")),
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, restore_signals=False)
    threading.Thread(target=lambda: [events.append(json.loads(line)) for line in helper.stdout], daemon=True).start()
    wait(lambda event: event["event"] == "ready")
    deadline = time.monotonic() + 20
    candidate = None
    while not candidate:
        assert time.monotonic() < deadline, "Animated private application missing"
        time.sleep(.2)
        previous = len(events)
        command(dict(action="candidates"))
        listing = next(event for event in events[previous:] if event["event"] == "candidates")
        candidate = next((value for value in listing["windows"] if value["name"] == title), None)
    command(dict(action="start", sourceKind="app", sourceId=candidate["id"], pid=candidate["pid"], sourceName="Save faults", quality="custom",
                 customWidth=640, customHeight=360, customFPS=24, customCQ=20, clipSeconds=seconds, captureAudio=False, microphone=False,
                 allowSoftwareEncoder=True))
    deadline = time.monotonic() + 30
    while True:
        previous = len(events)
        command(dict(action="status"))
        if next(event for event in events[previous:] if event["event"] == "status")["availableSeconds"] > seconds - .3:
            break
        assert time.monotonic() < deadline, "Capture never filled its buffer"
        time.sleep(.2)

    proof = {}
    for extension in ("mkv", "mp4"):
        whole = folder / f"whole.{extension}"
        saved = result(request(whole))
        assert saved["event"] == "saved" and duration(whole) > seconds - .5, saved
        assert whole.stat().st_size > 1_000_000, "The private screen shows too little to fill a drive with"
        for share in (.1, .4, .7):
            path = folder / f"full-{share}.{extension}"
            resource.prlimit(helper.pid, resource.RLIMIT_FSIZE, (int(whole.stat().st_size * share), resource.RLIM_INFINITY))
            failed = result(request(path))
            resource.prlimit(helper.pid, resource.RLIMIT_FSIZE, (resource.RLIM_INFINITY, resource.RLIM_INFINITY))
            assert failed["event"] == "error", ("A clip that didn't fit was reported as saved", share, failed)
            assert not list(folder.glob(path.name + "*")), "A clip that didn't fit left a file behind"

    for name, ahead in (("an hour", 3600), ("a minute", 60)):
        path = folder / f"clock-{ahead}.mkv"
        saved = result(request(path, requestedAt=int((time.time() - ahead) * 1000)))
        assert saved["event"] == "saved" and saved["secondsSinceCapture"] < 2 and duration(path) > seconds - .5, (f"A clock set ahead by {name} moved the clip", saved)
        proof[path.name] = duration(path)

    path = folder / "killed.mkv"
    partial = pathlib.Path(f"{path}.saving.mkv")
    request(path)
    while not partial.exists() or partial.stat().st_size < whole.stat().st_size / 4:
        assert not path.exists(), "The save finished before the recorder could be killed"
        time.sleep(.0005)
    helper.kill()
    helper.wait()
    time.sleep(1)
    assert not path.exists(), "A save the recorder never finished passed for a clip"
    proof[partial.name] = duration(partial)
    print("Full drives and dead recorders never passed for saved clips, and a changed clock moved none", proof, folder)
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
