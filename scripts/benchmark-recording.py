"""What recording costs the computer: the same scene without AcroClip, with the app, and with only its recorder.

Runs on the real GPU in a private headless Sway (1.11 or newer), PipeWire, home and /tmp, so it never meets the
desktop, its settings or its clips. Close other programs first. Build the recorder and out/ before the first run.
  python3 scripts/benchmark-recording.py [--rounds 3] [--seconds 8] [--scenes game,locked,still] [--runs off,app]
A run is off, app, recorder, app-<name>=<checkout> or <name>=<recorder directory>, to compare builds. The game scene draws as fast as
the GPU allows, locked follows the 60 Hz screen, and still never changes. Clips and logs land in .cache/benchmark-recording.
"""
import argparse
import ctypes
import json
import os
import pathlib
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time

WIDTH, HEIGHT, CELL, BITS = 1920, 1080, 32, 20
# Many small tiles, because a GPU switches programs between triangles and a full-screen one would hold it all frame.
COLUMNS, ROWS = 96, 54
root = pathlib.Path(__file__).resolve().parent.parent


def scene(kind, load):
    """A full-screen shader. The top row spells out the frame number, so a clip shows which frames it kept."""
    sdl = ctypes.CDLL("libSDL2-2.0.so.0")
    sdl.SDL_CreateWindow.restype = sdl.SDL_GL_CreateContext.restype = sdl.SDL_GL_GetProcAddress.restype = ctypes.c_void_p
    sdl.SDL_CreateWindow.argtypes = [ctypes.c_char_p] + [ctypes.c_int] * 4 + [ctypes.c_uint32]
    sdl.SDL_GL_CreateContext.argtypes = sdl.SDL_GL_SwapWindow.argtypes = [ctypes.c_void_p]
    sdl.SDL_Init(0x20)
    for attribute, value in ((17, 3), (18, 0), (21, 4)):
        sdl.SDL_GL_SetAttribute(attribute, value)
    window = sdl.SDL_CreateWindow(b"AcroClip benchmark", 0, 0, WIDTH, HEIGHT, 0x2 | 0x1001)
    if not window or not sdl.SDL_GL_CreateContext(window):
        raise RuntimeError("The scene has no OpenGL ES 3 window")
    sdl.SDL_GL_SetSwapInterval(0 if kind == "game" else 1)

    def gl(name, result, *arguments):
        return ctypes.CFUNCTYPE(result, *arguments)(sdl.SDL_GL_GetProcAddress(name.encode()))

    integer, unsigned, text = ctypes.c_int, ctypes.c_uint, ctypes.c_char_p
    sources = (
        (0x8B31, """#version 300 es
void main(){
  int tile=gl_VertexID/6, corner=gl_VertexID-tile*6;
  vec2 at=vec2(tile%%%d,tile/%d)+vec2(corner==1||corner>3,corner==2||corner==3||corner==5);
  gl_Position=vec4(at/vec2(%d,%d)*2.-1.,0,1);
}""" % (COLUMNS, COLUMNS, COLUMNS, ROWS)),
        (0x8B30, """#version 300 es
precision highp float; uniform int frame; out vec4 color;
void main(){
  vec2 p=vec2(gl_FragCoord.x,float(%d)-gl_FragCoord.y);
  if(p.y<%d.&&p.x<%d.){color=vec4(vec3(float((frame>>int(p.x/%d.))&1)),1);return;}
  vec2 q=p/300.; float t=float(frame)*.02, v=0.;
  for(int i=0;i<%d;i++){q=mat2(.8,.6,-.6,.8)*q*1.03+vec2(sin(q.y+t),cos(q.x-t))*.4; v+=sin(q.x)*cos(q.y);}
  color=vec4(.5+.5*sin(v+vec3(0,2,4)+floor(p.x/60.)*.3),1);
}""" % (HEIGHT, CELL, CELL * BITS, CELL, load)),
    )
    program = gl("glCreateProgram", unsigned)()
    for stage, source in sources:
        shader = gl("glCreateShader", unsigned, unsigned)(stage)
        gl("glShaderSource", None, unsigned, integer, ctypes.POINTER(text), ctypes.c_void_p)(shader, 1, ctypes.byref(text(source.encode())), None)
        gl("glCompileShader", None, unsigned)(shader)
        gl("glAttachShader", None, unsigned, unsigned)(program, shader)
    gl("glLinkProgram", None, unsigned)(program)
    linked = integer()
    gl("glGetProgramiv", None, unsigned, unsigned, ctypes.POINTER(integer))(program, 0x8B82, ctypes.byref(linked))
    if not linked.value:
        raise RuntimeError("The scene's shader does not link")
    gl("glUseProgram", None, unsigned)(program)
    uniform = gl("glGetUniformLocation", integer, unsigned, text)(program, b"frame")
    set_frame, draw = gl("glUniform1i", None, integer, integer), gl("glDrawArrays", None, unsigned, integer, integer)
    event = ctypes.create_string_buffer(128)
    times = []
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    frame = 0
    while not stopping.is_set():
        while sdl.SDL_PollEvent(event):
            pass
        if kind != "still" or frame < 5:
            set_frame(uniform, frame)
            draw(4, 0, COLUMNS * ROWS * 6)
            sdl.SDL_GL_SwapWindow(window)
            times.append(time.monotonic())
            frame += 1
        else:
            time.sleep(0.1)
    print(json.dumps(times), flush=True)


class Desktop:
    """The private session every run shares."""

    def __init__(self, folder):
        self.folder, self.processes = folder, []
        self.home = pathlib.Path(tempfile.mkdtemp(prefix="acb-"))
        home = str(self.home)
        self.env = dict(os.environ, HOME=home, XDG_RUNTIME_DIR=home, XDG_CONFIG_HOME=home + "/config", XDG_DATA_HOME=home + "/data",
                        XDG_CACHE_HOME=home + "/cache", XDG_STATE_HOME=home + "/state", XDG_CURRENT_DESKTOP="sway", XDG_SESSION_TYPE="wayland",
                        WLR_BACKENDS="headless", WLR_LIBINPUT_NO_DEVICES="1", SDL_VIDEODRIVER="wayland",
                        # Hyprland composites a fullscreen game by default, so Sway does too.
                        WLR_SCENE_DISABLE_DIRECT_SCANOUT="1")
        for key in ("DISPLAY", "WAYLAND_DISPLAY", "SWAYSOCK", "DBUS_SESSION_BUS_ADDRESS", "HYPRLAND_INSTANCE_SIGNATURE", "PULSE_SERVER", "APPIMAGE", "APPDIR"):
            self.env.pop(key, None)
        config = self.home / "sway.conf"
        config.write_text(f"output HEADLESS-1 mode {WIDTH}x{HEIGHT}@60Hz position 0 0\ndefault_border none\nxwayland disable\n")
        # A copy carries no file capabilities, which would hide its GPU time.
        shutil.copy(shutil.which("sway"), self.home / "sway")
        self.compositor = self.launch([str(self.home / "sway"), "--unsupported-gpu", "-c", str(config)], "sway")
        self.env["WAYLAND_DISPLAY"] = until(lambda: [f.name for f in self.home.glob("wayland-*") if f.suffix != ".lock"], "Sway")[0]
        self.env["SWAYSOCK"] = str(until(lambda: list(self.home.glob("sway-ipc.*.sock")), "Sway's socket")[0])
        bus = self.launch(["dbus-daemon", "--session", "--nofork", "--print-address"], "dbus", stdout=subprocess.PIPE)
        self.env["DBUS_SESSION_BUS_ADDRESS"] = bus.stdout.readline().strip()
        self.audio = [self.launch(["pipewire"], "pipewire")]
        until(lambda: (self.home / "pipewire-0").is_socket(), "PipeWire")
        self.audio += [self.launch([name], name) for name in ("wireplumber", "pipewire-pulse")]
        until(lambda: (self.home / "pulse/native").is_socket(), "PipeWire's PulseAudio server")
        self.audio.append(self.launch(["ffplay", "-v", "error", "-nodisp", "-f", "lavfi", "-i", "anoisesrc=amplitude=0.05:color=pink"], "sound"))

    def launch(self, command, name, stdout=None, **options):
        log = open(self.folder / f"{name}.log", "w")
        process = subprocess.Popen(command, env=dict(self.env, **options.pop("env", {})), stdin=options.pop("stdin", subprocess.DEVNULL),
                                   stdout=stdout or log, stderr=log, text=True, **options)
        self.processes.append(process)
        return process

    def close(self):
        for process in reversed(self.processes):
            stop(process)
        shutil.rmtree(self.home, ignore_errors=True)


def stop(process, seconds=8):
    if process.poll() is None:
        process.terminate()
    try:
        return process.wait(seconds)
    except subprocess.TimeoutExpired:
        process.kill()
        return process.wait()


def until(check, what, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if value := check():
            return value
        time.sleep(0.03)
    raise RuntimeError(f"Timed out waiting for {what}")


class RecorderRun:
    """Only the recorder, started the way the app starts it."""

    def __init__(self, desktop, runtime, name):
        self.events = []
        self.process = desktop.launch([str(runtime / "acroclip-recorder"), str(runtime)], name, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      env=dict(LD_LIBRARY_PATH=str(runtime / "lib")))
        threading.Thread(target=lambda: self.events.extend(json.loads(line) for line in self.process.stdout), daemon=True).start()
        self.event("ready")
        self.send(action="start", sourceKind="screen", sourceId="screen:HEADLESS-1", sourceName="HEADLESS-1", pixelSize=dict(width=WIDTH, height=HEIGHT), quality="standard", clipSeconds=60, replayMemoryMB=1024,
                  captureAudio=True, microphone=False, recordingSizeVersion=2, recordingPresetVersion=1, resolutionLimit=1080, customFPS=60, customCQ=23)
        self.encoder = self.event("recording")["encoder"]
        self.polling = threading.Event()
        threading.Thread(target=self.poll, daemon=True).start()

    def poll(self):
        while not self.polling.wait(2):
            self.send(action="status")

    def send(self, **command):
        self.process.stdin.write(json.dumps(command) + "\n")
        self.process.stdin.flush()

    def event(self, name):
        def find():
            if failure := next((event for event in self.events if event["event"] in ("error", "fatal")), None):
                raise RuntimeError(f"The recorder reported {failure}")
            return next((event for event in self.events if event["event"] == name), None)
        return until(find, f"the recorder's {name} event")

    def save(self, path):
        self.send(action="save", path=str(path), requestId="clip", requestedAt=int(time.time() * 1000))
        self.event("saved")
        return path

    def close(self):
        self.polling.set()
        self.send(action="exit")
        stop(self.process)


class AppRun:
    """The whole app on default settings, started at login into the tray."""

    encoder = "app"

    def __init__(self, desktop, checkout, name):
        self.home = pathlib.Path(tempfile.mkdtemp(prefix="app-", dir=desktop.home))
        (self.home / "profile").mkdir()
        self.collection = self.home / "collection"
        self.collection.mkdir()
        (self.home / "profile/preferences.json").write_text(json.dumps(dict(setupComplete=True, collection=str(self.collection), updateCheck=False,
                                                                           startWithOS=False, discordPresence="off")))
        electron = checkout / "node_modules/electron/dist/electron"
        self.process = desktop.launch([str(electron), str(checkout), "--no-sandbox", "--startup"], name,
                                      env=dict(ACROCLIP_PROFILE=str(self.home / "profile"), ACROCLIP_COLLECTION=str(self.collection)))
        try:
            until(lambda: any(role(pid) == "recorder" and engines(pid).get("video", 0) for pid in tree(self.process.pid)), "the app to record")
            # A linked out folder would quietly run another checkout's recorder.
            used = next(pathlib.Path(f"/proc/{pid}/exe").resolve() for pid in tree(self.process.pid) if role(pid) == "recorder")
            if used != (checkout / "resources/recorder/acroclip-recorder").resolve():
                raise RuntimeError(f"The app started {used}, not the recorder of {checkout}")
        except RuntimeError as error:
            stop(self.process)
            logs = "\n".join(file.read_text(errors="replace")[-3000:] for file in (self.home / "profile").rglob("*.log"))
            raise RuntimeError(f"{error}\n{logs}") from None

    def save(self, path):
        return None

    def close(self):
        stop(self.process)


def tree(pid):
    found = [pid]
    for current in found:
        try:
            for task in pathlib.Path(f"/proc/{current}/task").iterdir():
                found += map(int, (task / "children").read_text().split())
        except OSError:
            pass
    return found


def role(pid):
    try:
        command = pathlib.Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
    except OSError:
        return "gone"
    if command[0].endswith(b"acroclip-recorder"):
        return "recorder"
    kind = next((part[7:].decode() for part in command if part.startswith(b"--type=")), "main")
    return "electron " + kind


def engines(pid):
    """GPU time per engine in ns, one count per DRM client."""
    clients = {}
    try:
        for entry in os.scandir(f"/proc/{pid}/fd"):
            if not os.readlink(entry.path).startswith("/dev/dri/"):
                continue
            fields = dict(line.split(":", 1) for line in pathlib.Path(f"/proc/{pid}/fdinfo/{entry.name}").read_text().splitlines() if ":" in line)
            if client := fields.get("drm-client-id"):
                clients[client.strip()] = {key[11:]: int(value.split()[0]) for key, value in fields.items() if key.startswith("drm-engine-") and value.endswith("ns")}
    except OSError:
        pass
    total = {}
    for client in clients.values():
        for engine, value in client.items():
            total[engine] = total.get(engine, 0) + value
    return total


def sample(groups):
    """CPU seconds, thread CPU, GPU time and bytes written so far, by role."""
    result = {}
    for name, pids in groups.items():
        for pid in pids:
            try:
                key = role(pid) if name == "acroclip" else name
                entry = result.setdefault(key, dict(cpu=0.0, written=0, threads={}, gpu={}))
                for task in pathlib.Path(f"/proc/{pid}/task").iterdir():
                    # The scheduler's own clock, because the 10 ms ticks in stat miss threads that wake briefly.
                    thread, seconds = (task / "comm").read_text().strip(), int((task / "schedstat").read_text().split()[0]) / 1e9
                    entry["threads"][thread] = entry["threads"].get(thread, 0) + seconds
                    entry["cpu"] += seconds
                entry["written"] += int(next(line for line in pathlib.Path(f"/proc/{pid}/io").read_text().splitlines() if line.startswith("write_bytes")).split()[1])
                for engine, value in engines(pid).items():
                    entry["gpu"][engine] = entry["gpu"].get(engine, 0) + value
            except (OSError, StopIteration):
                continue
    return result


def memory(pids):
    total = 0
    for pid in pids:
        try:
            total += next(int(line.split()[1]) for line in pathlib.Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines() if line.startswith("Pss:"))
        except (OSError, StopIteration):
            pass
    return total / 1024


def machine():
    fields = list(map(int, pathlib.Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    return (sum(fields) - fields[3] - fields[4]) / os.sysconf("SC_CLK_TCK")


def quiet(desktop, limit=25):
    """Waits until programs outside the benchmark use less than a quarter of one core."""
    def others():
        ours, busy, began = own(desktop), machine(), time.monotonic()
        time.sleep(1)
        return 100 * (machine() - busy - own(desktop) + ours) / (time.monotonic() - began)
    until(lambda: others() < limit, "a quiet computer", 600)


def own(desktop):
    pids = {pid for process in desktop.processes if process.poll() is None for pid in tree(process.pid)}
    return sum(entry["cpu"] for entry in sample(dict(own=pids)).values())


def continuity(clip):
    """Reads the frame numbers back from a clip. A game that outruns the recording always skips some, but should never repeat one."""
    data = subprocess.run(["ffmpeg", "-v", "error", "-sseof", "-6", "-i", str(clip), "-vf", f"crop={CELL * BITS}:{CELL}:0:0,scale={BITS}:1:flags=area", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
                          check=True, capture_output=True).stdout
    numbers = [sum((data[start + bit] > 127) << bit for bit in range(BITS)) for start in range(0, len(data), BITS)]
    steps = [after - before for before, after in zip(numbers, numbers[1:])]
    return dict(frames=len(steps), repeated=steps.count(0), skipped=sum(step - 1 for step in steps if step > 1))


def measure(desktop, folder, kind, run, options, name, disturbed=25):
    for attempt in range(6):
        quiet(desktop)
        result = attempt_run(desktop, folder, kind, run, options, name)
        if result["others"] < disturbed:
            return result
        print(f"  {name}: other programs used {result['others']:.0f}% of a core, measuring again", flush=True)
    raise RuntimeError(f"Other programs kept disturbing {name}")


def attempt_run(desktop, folder, kind, run, options, name):
    window = desktop.launch([sys.executable, __file__, "--draw", kind, "--load", str(options.load)], "scene", stdout=subprocess.PIPE)
    recording = None
    try:
        time.sleep(1.5)
        if window.poll() is not None:
            raise RuntimeError(f"The scene stopped. {(folder / 'scene.log').read_text()}")
        label, _, folder_given = run.partition("=")
        if label.startswith("app"):
            recording = AppRun(desktop, pathlib.Path(folder_given or root).resolve(), name)
        elif label != "off":
            recording = RecorderRun(desktop, pathlib.Path(folder_given or root / "resources/recorder").resolve(), name)
        time.sleep(options.settle)
        groups = dict(scene=[window.pid], compositor=[desktop.compositor.pid], audio=[process.pid for process in desktop.audio],
                      acroclip=tree(recording.process.pid) if recording else [])
        began, busy, before, mine = time.monotonic(), machine(), sample(groups), own(desktop)
        clocks = []
        while time.monotonic() - began < options.seconds:
            clocks.append(sum(int(file.read_text()) for file in pathlib.Path("/sys/class/drm").glob("card*/gt_act_freq_mhz")))
            time.sleep(0.25)
        after, mine, busy, ended = sample(groups), own(desktop) - mine, machine() - busy, time.monotonic()
        elapsed = ended - began
        result = dict(name=name, scene=kind, run=run, encoder=recording.encoder if recording else "", began=began, ended=ended, others=100 * (busy - mine) / elapsed,
                      clock=statistics.mean(clocks) if clocks else 0, pss=memory(groups["acroclip"]), roles={})
        for key, entry in after.items():
            start = before.get(key, dict(cpu=0, written=0, threads={}, gpu={}))
            share = lambda now, then: 100 * (now - then) / elapsed
            result["roles"][key] = dict(cpu=share(entry["cpu"], start["cpu"]), writtenKB=(entry["written"] - start["written"]) / 1024 / elapsed,
                                        gpu={engine: share(value, start["gpu"].get(engine, 0)) / 1e9 for engine, value in entry["gpu"].items()},
                                        threads={thread: share(value, start["threads"].get(thread, 0)) for thread, value in entry["threads"].items()})
        (folder / f"{name}.mkv").unlink(missing_ok=True)
        if clip := recording and recording.save(folder / f"{name}.mkv"):
            result["clipMbps"] = clip.stat().st_size * 8 / 1e6 / float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(clip)]))
            if kind != "still":
                result["continuity"] = continuity(clip)
    finally:
        if recording:
            recording.close()
        window.terminate()
        times = [at for at in json.loads(window.stdout.readline() or "[]")]
        stop(window)
    times = [at for at in times if began <= at <= ended]
    gaps = sorted(after - before for before, after in zip(times, times[1:]))
    if gaps:
        result["fps"], result["slowFrameMs"] = len(times) / elapsed, 1000 * gaps[int(0.99 * len(gaps))]
    return result


def summarize(results):
    def spread(values, digits=1):
        return f"{statistics.median(values):.{digits}f} ({min(values):.{digits}f} to {max(values):.{digits}f})" if values else "-"

    def acroclip(result, pick):
        return sum(pick(entry) for key, entry in result["roles"].items() if key == "recorder" or key.startswith("electron"))

    for kind in dict.fromkeys(result["scene"] for result in results):
        print(f"\n{kind}")
        for run in dict.fromkeys(result["run"] for result in results):
            rows = [result for result in results if (result["scene"], result["run"]) == (kind, run)]
            engine = lambda name, key=None: [acroclip(row, lambda entry: entry["gpu"].get(name, 0)) if key is None else row["roles"].get(key, dict(gpu={}))["gpu"].get(name, 0) for row in rows]
            print(f"  {run.split('=')[0]} [{', '.join(dict.fromkeys(row['encoder'] for row in rows if row['encoder']))}]")
            for label, values in {
                "scene fps": [row["fps"] for row in rows if "fps" in row],
                "scene 99% frame ms": [row["slowFrameMs"] for row in rows if "slowFrameMs" in row],
                "AcroClip CPU %": [acroclip(row, lambda entry: entry["cpu"]) for row in rows],
                "compositor CPU %": [row["roles"]["compositor"]["cpu"] for row in rows],
                "sound server CPU %": [row["roles"]["audio"]["cpu"] for row in rows],
                "scene CPU %": [row["roles"]["scene"]["cpu"] for row in rows],
                "other programs CPU %": [row["others"] for row in rows],
                "AcroClip GPU render %": engine("render"),
                "AcroClip GPU video %": engine("video"),
                "AcroClip GPU copy %": engine("copy"),
                "compositor GPU render %": engine("render", "compositor"),
                "GPU MHz": [row["clock"] for row in rows],
                "AcroClip memory MB": [row["pss"] for row in rows],
                "disk writes KB/s": [acroclip(row, lambda entry: entry["writtenKB"]) for row in rows],
                "clip Mbit/s": [row["clipMbps"] for row in rows if "clipMbps" in row],
                "clip repeated frames": [row["continuity"]["repeated"] for row in rows if "continuity" in row],
                "clip skipped frames": [row["continuity"]["skipped"] for row in rows if "continuity" in row],
            }.items():
                if any(values):
                    print(f"    {label:26}{spread(values)}")
            for key in dict.fromkeys(key for row in rows for key in row["roles"] if key == "recorder" or key.startswith("electron")):
                threads = {name: statistics.median(row["roles"].get(key, dict(threads={}))["threads"].get(name, 0) for row in rows) for row in rows for name in row["roles"].get(key, dict(threads={}))["threads"]}
                busiest = ", ".join(f"{name} {value:.1f}" for name, value in sorted(threads.items(), key=lambda item: -item[1])[:7] if value >= 0.2)
                print(f"    {key + ' CPU %':26}{spread([row['roles'][key]['cpu'] for row in rows if key in row['roles']])}  {busiest}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--seconds", type=float, default=8)
    parser.add_argument("--settle", type=float, default=3, help="seconds between the start of a recording and its measurement")
    parser.add_argument("--scenes", default="game,locked,still")
    parser.add_argument("--runs", default="off,app")
    parser.add_argument("--load", type=int, default=60, help="shader steps per pixel")
    parser.add_argument("--draw", help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.draw:
        return scene(options.draw, options.load)
    if os.environ.get("ACROCLIP_BENCHMARK_ISOLATED") != "1":
        print(f"Load before the run: {os.getloadavg()[0]:.2f}")
        inner = f'mount -t tmpfs -o mode=1777 none /tmp && mkdir -m 1777 /tmp/.X11-unix && ip link set lo up && exec unshare --user --map-user={os.getuid()} --map-group={os.getgid()} "$@"'
        os.environ.update(ACROCLIP_BENCHMARK_ISOLATED="1", TMPDIR="/tmp")
        os.execvp("unshare", ["unshare", "--user", "--map-root-user", "--mount", "--net", "sh", "-c", inner, "isolate", sys.executable, *sys.argv])
    folder = root / ".cache/benchmark-recording" / time.strftime("%Y%m%d-%H%M%S")
    folder.mkdir(parents=True)
    results = []
    desktop = Desktop(folder)
    try:
        for number in range(options.rounds):
            for kind in options.scenes.split(","):
                runs = options.runs.split(",")
                for run in runs if number % 2 == 0 else reversed(runs):
                    results.append(measure(desktop, folder, kind, run, options, f"{kind}-{run.split('=')[0]}-{number + 1}"))
    finally:
        desktop.close()
        (folder / "results.json").write_text(json.dumps(results, indent=1))
    summarize(results)
    print(f"\nSpread is lowest to highest of {options.rounds} rounds. Clips, logs and results.json: {folder}")


main()
