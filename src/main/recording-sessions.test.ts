import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecorderState } from "../shared/types";
import { capturedSource, footageSource, RecordingSessions, type SessionSource } from "./recording-sessions";

const minute = 60_000;
const gta = "game:Grand Theft Auto V";
const knuckle = "game:White Knuckle";
let folder: string;
let path: string;
beforeEach(async () => {
   folder = await mkdtemp(join(tmpdir(), "acroclip-sessions-"));
   path = join(folder, "recording-session.json");
});
afterEach(() => rm(folder, { recursive: true, force: true }));
const open = () => new RecordingSessions(path, vi.fn());

/** Follows a source every minute like the app does. Returns the session at the end, in minutes. */
function capture(sessions: RecordingSessions, source: SessionSource | undefined, from: number, to: number): number | undefined {
   let session: number | undefined;
   for (let at = from; at <= to; at++) session = sessions.follow(source, at * minute);
   return session === undefined ? undefined : session / minute;
}

it("is one session from start to stop, however long, until it has a clip", () => {
   const sessions = open();
   expect(capture(sessions, "chosen", 0, 600)).toBe(0);
   expect(capture(sessions, undefined, 601, 601)).toBeUndefined();
});
it("ends six hours after its last clip", () => {
   const sessions = open();
   capture(sessions, "chosen", 0, 60);
   expect(sessions.saved("chosen", 60 * minute)).toBe(0);
   expect(capture(sessions, "chosen", 61, 300)).toBe(0);
   expect(sessions.saved("chosen", 300 * minute)).toBe(0);
   expect(capture(sessions, "chosen", 301, 660)).toBe(0);
   expect(capture(sessions, "chosen", 661, 700)).toBe(661);
   expect(sessions.saved("chosen", 700 * minute)).toBe(661 * minute);
});
it("continues after a short break and starts over after a long one", () => {
   const sessions = open();
   capture(sessions, "chosen", 0, 45);
   capture(sessions, undefined, 46, 46);
   expect(capture(sessions, "chosen", 75, 80)).toBe(0);
   capture(sessions, undefined, 81, 81);
   expect(capture(sessions, "chosen", 111, 111)).toBe(111);
});
it("gives each game its own session and picks one up again when its game is back within half an hour", () => {
   const sessions = open();
   capture(sessions, gta, 0, 60);
   expect(capture(sessions, knuckle, 61, 80)).toBe(61);
   expect(capture(sessions, gta, 81, 100)).toBe(0);
   expect(capture(sessions, knuckle, 101, 140)).toBe(61);
   expect(capture(sessions, gta, 141, 150)).toBe(141);
});
it("gives a clip saved after its game closed to that game's session", () => {
   const sessions = open();
   capture(sessions, gta, 0, 10);
   capture(sessions, undefined, 11, 12);
   expect(sessions.saved(gta, 12 * minute)).toBe(0);
   capture(sessions, undefined, 13, 50);
   expect(sessions.saved(gta, 50 * minute)).toBe(0);
   expect(capture(sessions, gta, 51, 51)).toBe(51);
});
it("counts the screen after a game as that game's session, until the game has been gone for half an hour", () => {
   const sessions = open();
   expect(capture(sessions, "fallback", 0, 10)).toBe(0);
   capture(sessions, gta, 11, 60);
   expect(capture(sessions, "fallback", 61, 90)).toBe(11);
   expect(sessions.saved("fallback", 90 * minute)).toBe(11 * minute);
   expect(capture(sessions, "fallback", 91, 100)).toBe(91);
   expect(capture(sessions, gta, 101, 101)).toBe(101);
});
it("remembers the sessions when AcroClip restarts, also when it was cut off", () => {
   const sessions = open();
   capture(sessions, gta, 0, 10);
   capture(sessions, knuckle, 11, 21);
   expect(open().follow(gta, 39 * minute)).toBe(0);
   expect(open().follow(knuckle, 40 * minute)).toBe(11 * minute);
   expect(open().follow(gta, 100 * minute)).toBe(100 * minute);
});
it("starts over when its file can't be read", async () => {
   for (const content of ["{", '{"session":1,"activeAt":1}']) {
      await writeFile(path, content);
      expect(open().follow("chosen", 5)).toBe(5);
   }
});
it("tells games apart only in auto mode", () => {
   const status = (state: RecorderState["state"], sourceKind: "app" | "screen" | "waiting", sourceName: string) =>
      ({ state, sourceKind, sourceName, sourceId: "window:1:0" }) as RecorderState;
   expect(capturedSource("auto", status("recording", "app", "White Knuckle"))).toBe(knuckle);
   expect(capturedSource("auto", status("recording", "screen", "Desktop"))).toBe("fallback");
   expect(capturedSource("auto", { ...status("waiting", "waiting", "Waiting for game"), bufferedSourceName: "White Knuckle", bufferedSourceKind: "app" })).toBe(
      undefined
   );
   expect(capturedSource("auto", { ...status("waiting", "app", "White Knuckle"), bufferedSourceName: "Desktop", bufferedSourceKind: "screen" })).toBe(knuckle);
   expect(capturedSource("app", status("waiting", "waiting", "Waiting for White Knuckle"))).toBe("chosen");
   expect(footageSource("auto", { name: "White Knuckle", id: "window:1:0", kind: "app" })).toBe(knuckle);
   expect(footageSource("screen", { name: "Desktop", id: "screen:0", kind: "screen" })).toBe("chosen");
});
