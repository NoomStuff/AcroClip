"""Capture through ext-image-copy-capture in a private Sway: no portal, no picker, no host desktop.

Needs Sway 1.11 or newer, so it runs on a developer's machine rather than on Ubuntu 24.04 in CI. Run it as
  python3 scripts/smoke-direct-wayland.py [recorder directory] [--gpu | --shm]
"""
import hashlib
import json
import os
import pathlib
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid

root = pathlib.Path.cwd().resolve()
flags = [value for value in sys.argv[1:] if value.startswith("--")]
names = [value for value in sys.argv[1:] if not value.startswith("--")]
runtime = pathlib.Path(names[0] if names else "resources/recorder").resolve()
gpu, shm = "--gpu" in flags, "--shm" in flags
folder = root / ".cache/linux-smoke" / str(uuid.uuid4())
folder.mkdir(parents=True)
# Sway's X server must never meet the host's, so everything runs in private /tmp and network namespaces.
if os.environ.get("ACROCLIP_DIRECT_SMOKE_ISOLATED") != "1":
    shutil.rmtree(folder)
    inner = "mount -t tmpfs -o mode=1777 none /tmp && mkdir -m 1777 /tmp/.X11-unix && ip link set lo up && exec unshare --user --map-user=" + str(os.getuid()) + " --map-group=" + str(os.getgid()) + ' "$@"'
    os.environ["ACROCLIP_DIRECT_SMOKE_ISOLATED"] = "1"
    os.execvp("unshare", ["unshare", "--user", "--map-root-user", "--mount", "--net", "sh", "-c", inner, "isolate", sys.executable, *sys.argv])
private = pathlib.Path(tempfile.mkdtemp(prefix="acd-"))
private.chmod(0o700)
env = dict(os.environ, HOME=str(private), XDG_RUNTIME_DIR=str(private), XDG_CONFIG_HOME=str(private / "config"), XDG_DATA_HOME=str(private / "data"), XDG_CACHE_HOME=str(private / "cache"), XDG_CURRENT_DESKTOP="sway", XDG_SESSION_TYPE="wayland", WLR_BACKENDS="headless", WLR_LIBINPUT_NO_DEVICES="1", ACROCLIP_NATIVE_TEST_SOFTWARE="1", ACROCLIP_NATIVE_TEST_LIFECYCLE="1")
if not gpu:
    env.update(WLR_RENDERER="pixman", LIBGL_ALWAYS_SOFTWARE="1", GALLIUM_DRIVER="llvmpipe")
if shm:
    env["ACROCLIP_NATIVE_TEST_SHM"] = "1"
for key in ["DISPLAY", "WAYLAND_DISPLAY", "SWAYSOCK", "DBUS_SESSION_BUS_ADDRESS", "HYPRLAND_INSTANCE_SIGNATURE", "PULSE_SERVER"]:
    env.pop(key, None)
processes, logs, events = [], [], []
helper = None
result = {}

def launch(args, name, pipe=False, stdout=False, extra_env=None, pass_fds=()):
    log = open(folder / (name + ".log"), "w")
    logs.append(log)
    process = subprocess.Popen(args, env=dict(env, **(extra_env or {})), cwd=root, stdin=subprocess.PIPE if pipe else subprocess.DEVNULL, stdout=subprocess.PIPE if pipe or stdout else log, stderr=log, text=True, pass_fds=pass_fds)
    processes.append(process)
    return process

def until(predicate, what, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        if helper is not None and helper.poll() is not None:
            raise RuntimeError(f"Recorder exited {helper.returncode}. Inspect {folder}")
        time.sleep(0.03)
    raise RuntimeError(f"Timed out: {what}. Inspect {folder}")

def command(data, expected="response"):
    identity = str(uuid.uuid4())
    start = len(events)
    helper.stdin.write(json.dumps(dict(data, id=identity)) + "\n")
    helper.stdin.flush()
    response = until(lambda: next((event for event in events[start:] if event.get("id") == identity and event["event"] in ("response", "error")), None), data["action"])
    assert response["event"] == expected, response
    return events[start:]

def ask(action, name):
    return next(event for event in command(dict(action=action)) if event["event"] == name)

def swaymsg(*args):
    return subprocess.run(["swaymsg", *args], env=env, check=True, capture_output=True, text=True).stdout

def save(name, seconds=2.0):
    until(lambda: ask("status", "status")["availableSeconds"] >= seconds, "footage for " + name)
    file = folder / (name + ".mkv")
    command(dict(action="save", path=str(file), requestId=name, requestedAt=int(time.time() * 1000)))
    return until(lambda: next((event for event in events if event["event"] == "saved" and event.get("requestId") == name), None), name) and file

def frames(file):
    text = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(file), "-map", "0:v:0", "-f", "framemd5", "-"], text=True)
    return [line.rsplit(",", 1)[-1].strip() for line in text.splitlines() if not line.startswith("#")]

def picture(file, size):
    """One frame near the end, as RGB rows."""
    data = subprocess.check_output(["ffmpeg", "-v", "error", "-sseof", "-0.4", "-i", str(file), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
    assert len(data) == size[0] * size[1] * 3, (len(data), size)
    return lambda x, y: tuple(data[(y * size[0] + x) * 3:(y * size[0] + x) * 3 + 3])

def near(value, expected, tolerance=24):
    return all(abs(a - b) <= tolerance for a, b in zip(value, expected))

def paint(title, color, size="400x300"):
    return launch(["ffplay", "-v", "error", "-an", "-f", "lavfi", "-i", f"color={color}:size={size}:rate=10", "-window_title", title], title.replace(" ", "-"))

try:
    config = private / "sway.conf"
    config.write_text("output HEADLESS-1 mode 1280x720@60Hz position 0 0\noutput HEADLESS-2 position 1280 0\nworkspace 1 output HEADLESS-1\nworkspace 2 output HEADLESS-2\ndefault_border none\nfor_window [title=\"AcroClip\"] floating enable\nfor_window [title=\"AcroClip motion\"] move absolute position 600 340\nfor_window [title=\"AcroClip red\"] move absolute position 100 100\nfor_window [title=\"AcroClip green\"] move absolute position 150 150\n")
    sway = launch(["sway", "--unsupported-gpu", "-c", str(config)], "sway", extra_env=dict(WLR_HEADLESS_OUTPUTS="2"))
    sockets = until(lambda: [file for file in private.glob("wayland-*") if not file.name.endswith(".lock")] or (sway.poll() is not None and 1 / 0), "Sway")
    env["WAYLAND_DISPLAY"] = sockets[0].name
    env["SWAYSOCK"] = str(until(lambda: next(private.glob("sway-ipc.*.sock"), None), "Sway's socket"))
    env["SDL_VIDEODRIVER"] = "wayland"
    dbus = launch(["dbus-daemon", "--session", "--nofork", "--print-address"], "dbus", stdout=True)
    env["DBUS_SESSION_BUS_ADDRESS"] = dbus.stdout.readline().strip()
    launch(["pipewire"], "pipewire")
    until(lambda: (private / "pipewire-0").is_socket(), "PipeWire")
    launch(["wireplumber"], "wireplumber")
    launch(["pipewire-pulse"], "pipewire-pulse")
    until(lambda: (private / "pulse/native").is_socket(), "PulseAudio")
    swaymsg("workspace", "number", "1")
    motion = launch(["ffplay", "-v", "error", "-an", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=60", "-window_title", "AcroClip motion"], "motion")
    red = paint("AcroClip red", "red")
    paint("Backdrop", "0x0022ff", "1280x720")
    until(lambda: swaymsg("-t", "get_tree").count("AcroClip") >= 2, "the fixture windows")
    time.sleep(1)
    preview_socket, recorder_preview = socket.socketpair()
    helper = launch([str(runtime / "acroclip-recorder"), str(runtime)], "native", pipe=True, extra_env=dict(LD_LIBRARY_PATH=str(runtime / "lib"), ACROCLIP_PREVIEW_FD=str(recorder_preview.fileno())), pass_fds=(recorder_preview.fileno(),))
    recorder_preview.close()
    preview_frames = []
    def read():
        for line in helper.stdout:
            events.append(json.loads(line))
    threading.Thread(target=read, daemon=True).start()
    def read_preview():
        pending = b""
        while chunk := preview_socket.recv(1 << 20):
            pending += chunk
            while len(pending) >= 16:
                magic, width, height, length = struct.unpack("<4I", pending[:16])
                assert magic == 0x56504341 and length == width * height * 4, (magic, width, height, length)
                if len(pending) < 16 + length:
                    break
                preview_frames.append((width, height, hashlib.sha256(pending[16:16 + length]).hexdigest()))
                pending = pending[16 + length:]
    threading.Thread(target=read_preview, daemon=True).start()
    ready = until(lambda: next((event for event in events if event["event"] == "ready"), None), "ready")
    assert ready["captureBackend"] == "wayland-direct" and ready["applicationBackend"] == "wayland" and ready["sourceKinds"] == ["screen", "app", "auto"] and ready["portalPicker"] is False, ready
    screens = ask("screens", "screens")["screens"]
    assert [item["id"] for item in screens] == ["HEADLESS-1", "HEADLESS-2"] and (screens[0]["width"], screens[0]["height"]) == (1280, 720), screens
    windows = {item["name"]: item for item in ask("candidates", "candidates")["windows"]}
    assert windows["AcroClip red"]["pid"] == red.pid and windows["AcroClip motion"]["pid"] == motion.pid, windows
    target = lambda name: dict(sourceKind="app", sourceId=windows[name]["id"], pid=windows[name]["pid"], sourceName=name)
    screen = dict(sourceKind="screen", sourceId="screen:HEADLESS-1", sourceName="HEADLESS-1")
    settings = dict(quality="custom", customFPS=60, customCQ=24, clipSeconds=3, captureAudio=False, microphone=False, allowSoftwareEncoder=True, recordingSizeVersion=2, resolutionLimit=0)

    # The preview shows the chosen window before anything records, and only while it's asked for.
    command(dict(action="preview", shown=True, target=target("AcroClip motion")))
    until(lambda: len(preview_frames) > 20, "idle preview frames")
    shown = preview_frames[-10:]
    assert {frame[:2] for frame in shown} == {(640, 360)} and len({frame[2] for frame in shown}) > 4, shown
    # Meters start and stop on the same page, and must leave the preview running.
    command(dict(action="monitor-audio", enabled=True, audioSources=[], applicationPid=os.getpid()))
    count = len(preview_frames)
    until(lambda: len(preview_frames) > count + 10, "the preview while audio is monitored")
    command(dict(action="monitor-audio", enabled=False))
    count = len(preview_frames)
    until(lambda: len(preview_frames) > count + 10, "the preview after audio was monitored")
    command(dict(action="preview", shown=True, target=screen))
    count = len(preview_frames)
    until(lambda: len(preview_frames) > count + 10, "the preview of another source")
    command(dict(action="preview", shown=False))
    time.sleep(0.4)
    count = len(preview_frames)
    time.sleep(0.6)
    assert len(preview_frames) == count, "Preview frames continued after the preview stopped"
    command(dict(action="preview", shown=True, target=screen))

    # A start takes over from the idle preview, and the preview follows the recording.
    command(dict(settings, **screen, action="start"))
    file = save("screen")
    color = picture(file, (1280, 720))
    assert near(color(1240, 20), (0, 34, 255)), ("The screen's background", color(1240, 20))
    assert near(color(150, 130), (255, 0, 0)) or near(color(150, 130), (254, 0, 0), 40), ("The red window", color(150, 130))
    distinct = len(set(frames(file)))
    result["screenDistinctFramesPerSecond"] = round(distinct / 3, 1)
    assert distinct > 90, f"{distinct} distinct frames in 3 s of 60 fps motion"
    count = len(preview_frames)
    until(lambda: len(preview_frames) > count + 10, "the preview while recording")

    # A window records alone, whatever covers it.
    command(dict(settings, **target("AcroClip red"), action="source"))
    green = paint("AcroClip green", "lime")
    # The app polls status, which is also what moves a switch to its new canvas.
    until(lambda: not ask("status", "status")["waiting"], "the window's footage")
    time.sleep(2.5)
    file = save("covered-window")
    size = tuple(int(value) for value in subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", str(file)], text=True).strip().split("x"))
    color = picture(file, size)
    for x, y in [(0.2, 0.2), (0.5, 0.5), (0.8, 0.8)]:
        assert near(color(int(size[0] * x), int(size[1] * y)), (254, 0, 0), 40), ("Another window leaked in", size, x, y, color(int(size[0] * x), int(size[1] * y)))
    green.terminate()
    result["windowSize"] = size

    # Resizing keeps recording the whole window.
    swaymsg('[title="AcroClip red"]', "resize", "set", "width", "640", "px", "height", "480", "px")
    time.sleep(1)
    assert not ask("status", "status")["waiting"], ask("status", "status")

    # On another workspace the window either keeps recording or waits. It never shows something else.
    # Closing it waits with a clear reason, and footage from before stays available.
    red.terminate()
    closed = until(lambda: (lambda value: value if value["waiting"] else None)(ask("status", "status")), "the closed window")
    assert closed["message"] == "The window closed", closed
    assert "AcroClip red" not in {item["name"] for item in ask("candidates", "candidates")["windows"]}
    rejected = command(dict(settings, **target("AcroClip red"), action="source"), "error")[-1]
    assert "unavailable" in rejected["message"], rejected

    # A rotated screen records upright.
    command(dict(action="stop"))
    swaymsg("output", "HEADLESS-2", "mode", "800x600")
    swaymsg("output", "HEADLESS-2", "transform", "90")
    time.sleep(0.5)
    rotated = next(item for item in ask("screens", "screens")["screens"] if item["id"] == "HEADLESS-2")
    assert (rotated["width"], rotated["height"]) == (600, 800), rotated
    swaymsg("focus", "output", "HEADLESS-2")
    blue = paint("AcroClip blue", "0x00ffff")
    until(lambda: "AcroClip blue" in swaymsg("-t", "get_tree"), "the window on the rotated screen")
    swaymsg('[title="AcroClip blue"]', "move", "position", "0", "px", "0", "px")
    command(dict(settings, sourceKind="screen", sourceId="screen:HEADLESS-2", sourceName="HEADLESS-2", action="start"))
    file = save("rotated")
    size = tuple(int(value) for value in subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", str(file)], text=True).strip().split("x"))
    assert size == (600, 800), size
    color = picture(file, size)
    expected = subprocess.run(["grim", "-o", "HEADLESS-2", "-t", "ppm", "-"], env=env, capture_output=True)
    if expected.returncode == 0:
        header, values = expected.stdout.split(b"\n", 3)[:3], expected.stdout.split(b"\n", 3)[3]
        assert header[1] == b"600 800", header
        for x, y in [(50, 50), (300, 250), (50, 700), (550, 50), (550, 700)]:
            assert near(color(x, y), tuple(values[(y * 600 + x) * 3:(y * 600 + x) * 3 + 3]), 40), ("Rotated image", x, y, color(x, y))
    swaymsg("output", "HEADLESS-2", "unplug")
    lost = until(lambda: (lambda value: value if value["waiting"] else None)(ask("status", "status")), "the unplugged screen")
    assert lost["message"] == "The selected screen is unavailable", lost
    command(dict(action="stop"))

    # Nothing accumulates over repeated starts.
    threads = lambda: len(os.listdir(f"/proc/{helper.pid}/task"))
    descriptors = lambda: len(os.listdir(f"/proc/{helper.pid}/fd"))
    def cycle():
        command(dict(settings, **screen, action="start"))
        until(lambda: ask("status", "status")["availableSeconds"] > 0.2, "footage")
        command(dict(action="stop"))
    for _ in range(3):
        cycle()
    before = threads(), descriptors()
    for _ in range(8):
        cycle()
    after = threads(), descriptors()
    assert after[0] <= before[0] + 2 and after[1] <= before[1] + 4, ("Leaked", before, after)
    result["threadsAndDescriptors"] = [before, after]
    log = (folder / "native.log").read_text()
    result["path"] = "shared memory" if "through shared memory" in log else "GPU"
    assert not gpu or shm or "on the GPU" in log, "The GPU path was not used"
    helper.stdin.write('{"action":"exit"}\n')
    helper.stdin.flush()
    assert helper.wait(timeout=10) == 0
    print("Direct Wayland capture proof passed", json.dumps(result), folder)
finally:
    for process in reversed(processes):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
    for log in logs:
        log.close()
    (folder / "events.json").write_text(json.dumps(events, indent=2) + "\n")
    shutil.rmtree(private, ignore_errors=True)
