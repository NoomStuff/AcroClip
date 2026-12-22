import "./interactive-test-guard";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertBlueFixture, assertDecodes, delay, middlePixels, startRecorder } from "./native-recorder";

if (process.platform !== "win32") throw new Error("This real fullscreen proof requires Windows");
const mode = process.argv[2] ?? "app";
assert(["app", "screen", "transition", "auto"].includes(mode), "Expected app, screen, transition or auto");
const folder = path.resolve(".cache/native-fullscreen", randomUUID());
await mkdir(folder, { recursive: true });
const runtime = path.resolve(process.env["ACROCLIP_FULLSCREEN_RUNTIME"] ?? "resources/recorder");
const fixture = spawn(
   path.resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"),
   ["AcroClip fullscreen regression", "997", "--acroclip-catalog-proof", mode === "transition" ? "--fullscreen-after" : "--fullscreen"],
   { stdio: "pipe" }
);
let handle = "";
let fixtureLog = "";
fixture.stderr.on("data", (value: Buffer) => {
   fixtureLog += value.toString();
});
fixture.stdout.once("data", (value: Buffer) => {
   handle = value.toString().trim();
});
interface Event {
   event: string;
   message?: string;
   captureMethod?: string;
   availableSeconds?: number;
   waiting?: boolean;
   requestId?: string;
   id?: string;
   windows?: Array<{ id: string; executable: string; pid: number; arguments?: string }>;
}
const { helper, events, logs, send, wait } = startRecorder<Event>({ runtime });
try {
   await wait((value) => value.event === "ready");
   const fixtureDeadline = Date.now() + 5000;
   while (!handle && Date.now() < fixtureDeadline) await delay(20);
   if (mode !== "transition") assert(fixtureLog.includes("fullscreen:"), "Actual DXGI fullscreen was not established");
   assert(
      !logs.join("").match(/update_hook_file: source graphics-hook(?:32|64)\.dll missing/),
      "OBS hook setup must find shipped assets without relying on cached hook files"
   );
   assert(handle);
   send({ action: "candidates" });
   const candidates = await wait((value) => value.event === "candidates");
   const candidate = candidates.windows?.find((value) => value.id === `window:${handle}:0`);
   assert(candidate, "Exact fixture HWND absent from candidates");
   assert.equal(candidate.pid, fixture.pid);
   assert(
      candidate.arguments?.includes("--acroclip-catalog-proof"),
      "Verified process arguments must support catalog entries that distinguish games sharing a runtime executable"
   );
   send({
      action: "start",
      id: "start",
      sourceKind: mode === "screen" ? "screen" : mode === "auto" ? "auto" : "app",
      resolvedKind: "app",
      sourceId: mode === "screen" ? "screen:fixture" : candidate.id,
      ...(mode === "screen"
         ? {
              bounds: (() => {
                 const match = /fullscreen:(-?\d+):(-?\d+):(\d+):(\d+)/.exec(fixtureLog);
                 assert(match, "The fullscreen fixture must identify its exact monitor");
                 return { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) };
              })(),
           }
         : {}),
      sourceName: "D3D fixture",
      pid: candidate.pid,
      clipSeconds: 2,
      quality: "custom",
      customWidth: 640,
      customHeight: 360,
      customFPS: 30,
      customCQ: 23,
      captureAudio: true,
      microphone: false,
      allowSoftwareEncoder: process.env["ACROCLIP_NATIVE_TEST_SOFTWARE"] === "1",
   });
   const start = await wait((value) => value.id === "start");
   assert.equal(start.event, "response", start.message ?? "Could not start game capture");
   let active: Event | undefined;
   let requestedFullscreen = false;
   for (let i = 0; i < 80; i++) {
      const before = events.length;
      send({ action: "status", id: `status-${i}` });
      await wait((value) => value.id === `status-${i}`);
      active = events.slice(before).find((value) => value.event === "status");
      if (mode === "transition" && !requestedFullscreen && active?.waiting === false && (active.availableSeconds ?? 0) >= 1) {
         assert.equal(active.captureMethod, "window");
         fixture.stdin.write("fullscreen\n");
         requestedFullscreen = true;
      }
      if ((active?.availableSeconds ?? 0) >= 2 && fixtureLog.includes("fullscreen:") && (mode === "screen" || active?.captureMethod === "game")) break;
      await delay(250);
   }
   assert.equal(active?.waiting, false);
   assert(fixtureLog.includes("fullscreen:"), "Actual DXGI fullscreen was not established");
   if (mode === "transition") {
      assert(
         events.some((event) => event.event === "status" && event.captureMethod === "window" && event.waiting === false),
         "The transition must first deliver windowed capture before switching methods"
      );
   }
   if (mode !== "screen") assert.equal(active?.captureMethod, "game", "Fullscreen App and Auto must capture the exact Direct3D target");
   else assert.equal(active?.waiting, false, "The selected monitor must deliver an image");
   const file = path.join(folder, "game.mkv");
   send({ action: "save", requestId: "game", requestedAt: Date.now(), path: file });
   const saved = await wait((value) => value.requestId === "game" && ["saved", "error"].includes(value.event));
   assert.equal(saved.event, "saved", saved.message ?? "Could not save game capture");
   assertDecodes(file);
   assertBlueFixture(file);
   const { luma: lumas } = middlePixels(file);
   assert(lumas.length >= 30 && Math.max(...lumas) - Math.min(...lumas) > 5, "Saved fullscreen footage must contain moving frames");
   assert(Math.min(...lumas) > 25, "Missing capture images must not enter the saved history as black frames");
   await writeFile(path.join(folder, "proof.json"), JSON.stringify({ mode, active, fixtureLog, fullDecode: true, movingFrames: lumas.length }, null, 2));
   send({ action: "stop" });
   send({ action: "exit" });
   await new Promise<void>((resolve) => helper.once("exit", () => resolve()));
   assert.equal(helper.exitCode, 0);
   console.log(`Actual fullscreen ${mode} capture, animated pixels and full decoding passed. Proof: ${folder}`);
} finally {
   if (helper.exitCode === null) helper.kill();
   fixture.kill();
   await writeFile(path.join(folder, "events.json"), JSON.stringify(events, null, 2));
   await writeFile(path.join(folder, "native.log"), logs.join(""));
}
