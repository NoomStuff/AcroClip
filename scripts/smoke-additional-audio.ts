import "./interactive-test-guard";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertDecodes, delay, startRecorder, toneLevels } from "./native-recorder";

if (process.platform !== "win32") throw new Error("This application-audio proof requires Windows");
const folder = path.resolve(".cache/native-extra-audio", randomUUID());
await mkdir(folder, { recursive: true });
const fixtures = [997, 577, 1234].map((frequency) => {
   const child = spawn(
      path.resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"),
      [`AcroClip private tone ${frequency} ${randomUUID()}`, String(frequency)],
      { stdio: "pipe" }
   );
   const handle = new Promise<string>((resolve) => child.stdout.once("data", (value: Buffer) => resolve(value.toString().trim())));
   return { child, handle };
});
const { helper, events, logs, wait, command, pollStatus } = startRecorder<Event>();
interface Event {
   event: string;
   id?: string;
   requestId?: string;
   message?: string;
   waiting?: boolean;
   active?: boolean;
   audioWarning?: string;
   audioIssues?: Record<string, string>;
   additional?: Record<string, number>;
}
const decoder = process.env["ACROCLIP_TEST_FFMPEG"] ?? process.env["FFMPEG_PATH"] ?? path.resolve("resources/media/ffmpeg.exe");
const levels = (file: string, track: number) => toneLevels(file, track, [997, 577, 1234], decoder);
let statusTimer: ReturnType<typeof setInterval> | undefined;
try {
   await wait((event) => event.event === "ready");
   // Match the app's status polling, which advances capture readiness and recovery.
   statusTimer = pollStatus();
   const handles = await Promise.all(fixtures.map((value) => value.handle));
   await command({
      action: "start",
      allowSoftwareEncoder: process.env["ACROCLIP_NATIVE_TEST_SOFTWARE"] === "1",
      sourceKind: "app",
      sourceId: `window:${handles[0]}:0`,
      pid: fixtures[0]!.child.pid,
      sourceName: "Private fixture",
      quality: "custom",
      customWidth: 640,
      customHeight: 360,
      customFPS: 24,
      customCQ: 28,
      clipSeconds: 2,
      captureAudio: false,
      microphone: false,
      audioSources: [
         {
            id: "tone-a",
            name: "Selected A",
            kind: "application",
            sourceId: `window:${handles[0]}:0`,
            pid: fixtures[0]!.child.pid,
            enabled: true,
            includeInMaster: false,
            volume: 1,
            muted: false,
         },
         {
            id: "tone-b",
            name: "Selected B",
            kind: "application",
            sourceId: `window:${handles[1]}:0`,
            pid: fixtures[1]!.child.pid,
            enabled: true,
            includeInMaster: true,
            volume: 1,
            muted: false,
         },
      ],
   });
   const measured: Record<string, Array<Record<string, number>>> = {};
   for (const phase of ["full", "half", "muted"] as const) {
      if (phase !== "full") await command({ action: "audio", source: "tone-a", volume: phase === "half" ? 0.5 : 1, muted: phase === "muted" });
      await delay(4000);
      const file = path.join(folder, `${phase}.mkv`);
      await command({ action: "save", path: file, requestId: phase, requestedAt: Date.now() });
      await wait((event) => event.event === "saved" && event.requestId === phase);
      measured[phase] = [0, 1, 2, 3].map((track) => levels(file, track));
   }
   const full = measured["full"]!;
   assert(full[0]!["577"]! > -45 && full[0]!["997"]! < -60, JSON.stringify(measured));
   assert(full[2]!["997"]! > -45 && full[2]!["577"]! < -60, JSON.stringify(measured));
   assert(full[3]!["577"]! > -45 && full[3]!["997"]! < -60, JSON.stringify(measured));
   assert(
      full.every((track) => track["1234"]! < -60),
      "Unrelated application audio leaked"
   );
   assert(Math.abs(full[2]!["997"]! - measured["half"]![2]!["997"]! - 6.02) < 1, JSON.stringify(measured));
   assert(measured["muted"]![2]!["997"]! < -70, JSON.stringify(measured));
   assert(
      events.some((event) => (event.additional?.["tone-a"] ?? 0) > 0.05),
      "Missing measured extra A levels"
   );
   assert(
      events.some((event) => (event.additional?.["tone-b"] ?? 0) > 0.05),
      "Missing measured extra B levels"
   );
   fixtures[1]!.child.kill();
   await delay(1600);
   const before = events.length;
   await command({ action: "status" });
   await delay(1400);
   await command({ action: "status" });
   assert(
      events.slice(before).some((event) => event.event === "status" && event.active && !event.waiting && event.audioIssues?.["tone-b"]),
      "A lost audio source must warn while video keeps recording"
   );
   await delay(3000);
   const lossFile = path.join(folder, "audio-source-lost.mkv");
   await command({ action: "save", path: lossFile, requestId: "audio-source-lost", requestedAt: Date.now() });
   await wait((event) => event.event === "saved" && event.requestId === "audio-source-lost");
   assert(levels(lossFile, 3)["577"]! < -70, "The unavailable source's track must be silent");
   assertDecodes(lossFile, decoder);
   await command({ action: "stop" });
   if (statusTimer) clearInterval(statusTimer);
   helper.stdin.write('{"action":"exit"}\n');
   await new Promise<void>((resolve) => helper.once("exit", () => resolve()));
   assert.equal(helper.exitCode, 0);
   await writeFile(path.join(folder, "measurements.json"), JSON.stringify(measured, null, 2));
   console.log("Actual Windows application audio, isolated tracks, master exclusion, gain/mute, meters and lost-source state passed", folder);
} finally {
   if (statusTimer) clearInterval(statusTimer);
   for (const fixture of fixtures) fixture.child.kill();
   if (helper.exitCode === null) helper.kill();
   await writeFile(path.join(folder, "native.log"), logs.join(""));
   await writeFile(path.join(folder, "events.json"), JSON.stringify(events, null, 2));
}
