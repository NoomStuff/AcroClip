import "./interactive-test-guard";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { windowsPowerShell } from "./windows-powershell";

// A UAC prompt or the lock screen takes the screen away by switching to another desktop. This does
// the same with a desktop of its own, and capture must come back showing the real screen. A clip
// saved afterwards was black when the recorder changed capture methods during the takeover.
if (process.platform !== "win32") throw new Error("The screen loss proof requires Windows");
const runtime = path.resolve("resources/recorder");
const folder = path.resolve(".cache/native-loss", `screen-${randomUUID()}`);
await mkdir(folder, { recursive: true });

interface Event {
   event: string;
   id?: string;
   requestId?: string;
   message?: string;
   waiting?: boolean;
   desktopCovered?: boolean;
   previousFootage?: boolean;
   availableSeconds?: number;
   audioIssues?: Record<string, string>;
}
const events: Event[] = [];
const logs: string[] = [];
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const powerShell = (script: string) =>
   spawn(windowsPowerShell, ["-NoProfile", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
   });
const cover = powerShell(
   "Add-Type -AssemblyName System.Windows.Forms; $form=New-Object System.Windows.Forms.Form; $form.FormBorderStyle='None'; $form.StartPosition='Manual'; $form.Bounds=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $form.BackColor=[System.Drawing.Color]::DodgerBlue; $form.TopMost=$true; [System.Windows.Forms.Application]::Run($form)"
);
/** Shows another desktop for a while, and the original again whatever happens in between. */
async function takeOver(seconds: number): Promise<void> {
   const child = powerShell(`
$ErrorActionPreference = 'Stop'
Add-Type 'using System; using System.Runtime.InteropServices; public static class Desktops {
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SwitchDesktop(IntPtr desktop);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
}'
$original = [Desktops]::OpenInputDesktop(0, $false, 0x0100)
$other = [Desktops]::CreateDesktopW('AcroClipTakeover', [IntPtr]::Zero, [IntPtr]::Zero, 0, 0x01FF, [IntPtr]::Zero)
if ($original -eq [IntPtr]::Zero -or $other -eq [IntPtr]::Zero) { throw 'The fixture desktops could not be opened' }
try {
  if (-not [Desktops]::SwitchDesktop($other)) { throw 'The fixture desktop could not be shown' }
  Start-Sleep -Seconds ${seconds}
} finally {
  [Desktops]::SwitchDesktop($original) | Out-Null
  [Desktops]::CloseDesktop($other) | Out-Null
}`);
   let failure = "";
   child.stderr.on("data", (value: Buffer) => (failure += value.toString()));
   const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
   assert.equal(code, 0, failure);
}
/** Suspends every thread of a process for a while. */
async function freeze(pid: number, seconds: number): Promise<void> {
   const child = powerShell(`
$ErrorActionPreference = 'Stop'
Add-Type 'using System; using System.Runtime.InteropServices; public static class Freeze {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr process);
}'
$process = [System.Diagnostics.Process]::GetProcessById(${pid})
if ([Freeze]::NtSuspendProcess($process.Handle) -ne 0) { throw 'The recorder could not be suspended' }
try { Start-Sleep -Seconds ${seconds} } finally { [Freeze]::NtResumeProcess($process.Handle) | Out-Null }`);
   let failure = "";
   child.stderr.on("data", (value: Buffer) => (failure += value.toString()));
   const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
   assert.equal(code, 0, failure);
}
const helper = spawn(path.join(runtime, "acroclip-recorder.exe"), [runtime], { cwd: runtime, windowsHide: true, stdio: "pipe" });
helper.stderr.on("data", (value: Buffer) => logs.push(value.toString()));
createInterface({ input: helper.stdout }).on("line", (line) => events.push(JSON.parse(line) as Event));
async function wait(predicate: (event: Event) => boolean, after = 0): Promise<Event> {
   const deadline = Date.now() + 20_000;
   while (Date.now() < deadline) {
      const found = events.slice(after).find(predicate);
      if (found) return found;
      if (helper.exitCode !== null) throw new Error(`Recorder exited ${helper.exitCode}`);
      await delay(20);
   }
   throw new Error(`Native event timed out: ${JSON.stringify(events.slice(-10))}`);
}
async function command(value: Record<string, unknown>): Promise<void> {
   const id = randomUUID();
   helper.stdin.write(`${JSON.stringify({ ...value, id })}\n`);
   const result = await wait((event) => event.id === id && ["response", "error"].includes(event.event));
   assert.equal(result.event, "response", result.message ?? "Native command failed");
}
async function status(): Promise<Event> {
   const after = events.length;
   await command({ action: "status" });
   return wait((event) => event.event === "status", after);
}
/** Polls like the app does, until there is a full clip of current footage. */
async function footage(seconds: number): Promise<void> {
   const deadline = Date.now() + seconds * 1000;
   let last: Event | undefined;
   while (Date.now() < deadline) {
      last = await status();
      if (!last.waiting && (last.availableSeconds ?? 0) >= 1.8) return;
      await delay(250);
   }
   throw new Error(`Capture did not come back within ${seconds} s: ${JSON.stringify(last)}`);
}
async function verify(name: string): Promise<void> {
   const file = path.join(folder, `${name}.mkv`);
   await command({ action: "save", requestId: name, requestedAt: Date.now(), path: file });
   const saved = await wait((event) => event.requestId === name && ["saved", "error"].includes(event.event));
   assert.equal(saved.event, "saved", saved.message ?? "");
   assert.equal(saved.previousFootage, false, `${name}: the clip must hold current footage`);
   const probe = spawnSync(
      path.resolve("resources/media/ffmpeg.exe"),
      ["-v", "error", "-i", file, "-vf", "fps=4,crop=2:2:iw/4:ih/4,signalstats,metadata=print:file=-", "-an", "-f", "null", "-"],
      { encoding: "utf8", windowsHide: true }
   );
   assert.equal(probe.status, 0, probe.stderr);
   const read = (key: string) => [...probe.stdout.matchAll(new RegExp(`lavfi.signalstats.${key}=([\\d.]+)`, "g"))].map((match) => Number(match[1]));
   const luma = read("YAVG"),
      blue = read("UAVG");
   assert.ok(luma.length >= 4, `${name}: too few frames to judge`);
   assert.ok(
      luma.every((value, index) => value > 40 && value < 170 && blue[index]! > 140),
      `${name}: every frame must show the blue screen, got luma ${luma.join()} and blue ${blue.join()}`
   );
}
try {
   await delay(1800);
   await wait((event) => event.event === "ready");
   await command({
      action: "start",
      sourceKind: "screen",
      resolvedKind: "screen",
      screenIndex: 0,
      sourceName: "Controlled screen",
      recordingSizeVersion: 2,
      resolutionLimit: 720,
      quality: "custom",
      customFPS: 30,
      customCQ: 23,
      clipSeconds: 2,
      captureAudio: false,
      microphone: false,
      automaticMaster: true,
      allowSoftwareEncoder: process.env["ACROCLIP_NATIVE_TEST_SOFTWARE"] === "1",
      // A microphone that isn't connected keeps a silent track and its own issue, and never stops capture.
      audioSources: [{ id: "unplugged", name: "Unplugged", kind: "input", deviceId: "{0.0.1.00000000}.{missing}", enabled: true, muted: false, volume: 1 }],
   });
   await footage(20);
   await verify("healthy");
   await delay(3500);
   assert.match((await status()).audioIssues?.["unplugged"] ?? "", /unavailable/i, "An unplugged microphone must say so on its own track");

   // Longer than three seconds, which used to be enough to switch capture methods for good.
   for (const [name, seconds] of [
      ["short", 1],
      ["long", 6],
   ] as const) {
      // Past the first seconds of capture, where a fallback is expected.
      await delay(3500);
      const mark = events.length;
      const taken = takeOver(seconds);
      let over = false;
      void taken.finally(() => (over = true)).catch(() => undefined);
      while (!over) {
         await status();
         await delay(250);
      }
      await taken;
      if (seconds > 1)
         assert.ok(
            events.slice(mark).some((event) => event.event === "status" && event.desktopCovered),
            "The takeover must be recognized while it lasts"
         );
      await footage(10);
      await verify(`after-${name}`);
      assert.equal((await status()).desktopCovered, false);
      assert.ok(!events.slice(mark).some((event) => event.event === "capture-method"), "A takeover must not change the capture method");
   }
   // A frozen process misses frames the way a sleeping computer does, and OBS encodes each of them
   // once it runs again. After a night's sleep that took longer than an hour.
   await delay(3500);
   const mark = logs.length;
   await freeze(helper.pid!, 8);
   await footage(10);
   assert.match(logs.slice(mark).join(""), /encoder fell behind real time/, "A frozen recorder must start its encoders again");
   await verify("after-freeze");
   await command({ action: "stop" });
   helper.stdin.end('{"action":"exit"}\n');
   await new Promise<void>((resolve, reject) => helper.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Native exit ${code}`)))));
   console.log(`Screen capture came back from desktop takeovers with real footage: ${folder}`);
} finally {
   if (helper.exitCode === null) helper.kill();
   cover.kill();
   await writeFile(path.join(folder, "events.json"), JSON.stringify(events, null, 2));
   await writeFile(path.join(folder, "native.log"), logs.join(""));
}
