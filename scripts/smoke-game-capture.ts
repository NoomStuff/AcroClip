import "./interactive-test-guard";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertBlueFixture, assertDecodes, delay, startRecorder } from "./native-recorder";

if (process.platform !== "win32") throw new Error("This real game-hook proof requires Windows");
const folder = path.resolve(".cache/native-game", randomUUID());
await mkdir(folder, { recursive: true });
const fixture = spawn(path.resolve(".cache/native-tests/Release/acroclip-d3d-fixture.exe"), ["997", "--acroclip-catalog-proof"], { stdio: "pipe" });
let handle = "";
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
const { helper, events, logs, send, wait } = startRecorder<Event>();
try {
   await wait((value) => value.event === "ready");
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
      sourceKind: "auto",
      resolvedKind: "app",
      sourceId: candidate.id,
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
   for (let i = 0; i < 24; i++) {
      const before = events.length;
      send({ action: "status", id: `status-${i}` });
      await wait((value) => value.id === `status-${i}`);
      active = events.slice(before).find((value) => value.event === "status");
      if ((active?.availableSeconds ?? 0) >= 2) break;
      await delay(250);
   }
   assert.equal(active?.waiting, false);
   assert.equal(active?.captureMethod, "game", "The Direct3D fixture must prove a real hook, not window fallback");
   const file = path.join(folder, "game.mkv");
   send({ action: "save", requestId: "game", requestedAt: Date.now(), path: file });
   const saved = await wait((value) => value.requestId === "game" && ["saved", "error"].includes(value.event));
   assert.equal(saved.event, "saved", saved.message ?? "Could not save game capture");
   assertDecodes(file);
   assertBlueFixture(file);
   send({ action: "stop" });
   send({ action: "exit" });
   await new Promise<void>((resolve) => helper.once("exit", () => resolve()));
   assert.equal(helper.exitCode, 0);
   console.log(`Exact HWND/PID game hook, animated D3D pixels and full decoding passed. Proof: ${folder}`);
} finally {
   if (helper.exitCode === null) helper.kill();
   fixture.kill();
   await writeFile(path.join(folder, "events.json"), JSON.stringify(events, null, 2));
   await writeFile(path.join(folder, "native.log"), logs.join(""));
}
