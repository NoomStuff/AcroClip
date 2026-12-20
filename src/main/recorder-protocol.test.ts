import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nativeAudioPreferences } from "../shared/audio-model";
import { defaultPreferences } from "../shared/defaults";
import { parseRecorderLine, type NativeAudioSource, type RecorderCommand, type SourceConfiguration } from "./recorder-protocol";

const filter = { id: "f", kind: "gain", enabled: true, view: "simple", settings: { db: 0 } } as const;
const noise = { id: "n", kind: "noise-suppression", enabled: true, view: "advanced", settings: { strength: 1, engine: "nvidia", method: "denoiser" } } as const;
const audioSource: Required<NativeAudioSource> = {
   id: "a",
   name: "App",
   kind: "application",
   deviceId: "",
   sourceId: "window:1:0",
   executable: "game.exe",
   enabled: true,
   volume: 1,
   muted: false,
   includeInMaster: true,
   filters: [filter, noise],
   pid: 1,
};
const configuration: Required<SourceConfiguration> = {
   ...nativeAudioPreferences(defaultPreferences),
   audioSources: [audioSource],
   resolvedKind: "app",
   sourceId: "window:1:0",
   sourceName: "Game",
   pid: 1,
   pixelSize: { width: 1, height: 1 },
   preferGameCapture: true,
   bounds: { x: 0, y: 0, width: 1, height: 1 },
   displayId: "1",
   screenIndex: 0,
   window: "",
   portalChoose: false,
};
// Every command with every optional field set, so a renamed field fails to compile here.
const commands: RecorderCommand[] = [
   { action: "start", ...configuration, replayMemoryMB: 512, applicationPid: 1 },
   { action: "source", ...configuration },
   { action: "stop" },
   { action: "exit" },
   { action: "status" },
   { action: "windows" },
   { action: "candidates" },
   { action: "screens" },
   { action: "audio-devices", kind: "input" },
   { action: "meters", shown: true },
   { action: "filter-meters", filters: ["f"] },
   { action: "preview", shown: true, target: { sourceKind: "app", sourceId: "window:1:0", pid: 1 } },
   { action: "portal-choose", window: true, restoreToken: "t", silent: true },
   { action: "portal-release" },
   { action: "audio", source: "capture", volume: 1, muted: false, filters: [filter] },
   { action: "attach-audio", settings: audioSource },
   { action: "listen-audio", source: "capture", deviceId: "default" },
   { action: "monitor-audio", enabled: false },
   {
      action: "monitor-audio",
      enabled: true,
      applicationPid: 1,
      audioSources: [
         audioSource,
         { id: "monitor-capture", name: "Source audio", kind: "output", deviceId: "default", sourceId: "", pid: 1, volume: 1, muted: false, filters: [] },
      ],
   },
   { action: "save", path: "/clip.mp4", requestId: "r", requestedAt: 1, requestAgeMs: 0, tag: "{}", seconds: 30 },
];
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
   if (Array.isArray(value)) for (const item of value) keysOf(item, into);
   else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) {
         into.add(key);
         keysOf(item, into);
      }
   return into;
}
// Keys of JSON the recorder builds for itself, or reads from tags, diagnostics and test commands.
const nativeOnly = new Set(["captureMethod", "multiAdapter", "hookFallback", "testEncoderFailure", "desktop", "id", "requestId", "action"]);

describe("recorder protocol", () => {
   it("only reads fields the app sends", () => {
      const sent = keysOf(commands);
      const sources = ["native/recorder.cpp", "native/audio-filters.cpp", "native/macos/platform.mm"].map((path) => readFileSync(path, "utf8")).join("\n");
      const read = new Set(
         Array.from(
            sources.matchAll(
               /\b(?:c|config|configuration|sessionConfiguration|settings|extra|item|previewTarget|b|bounds|wanted)(?:\.(?:value|at|contains)\(|\[)"([A-Za-z]+)"/g
            ),
            (match) => match[1]!
         )
      );
      expect(read.size).toBeGreaterThan(40);
      expect([...read].filter((key) => !sent.has(key) && !nativeOnly.has(key)).sort()).toEqual([]);
   });
   it("rejects events that drift from the app's shape and keeps valid items of a listing", () => {
      expect(parseRecorderLine('{"event":"status","active":true}')).toMatchObject({ kind: "invalid" });
      expect(parseRecorderLine('{"event":"renamed"}')).toMatchObject({ kind: "invalid" });
      expect(parseRecorderLine('{"event":"capture-method","method":"game"}')).toEqual({ kind: "ignored" });
      expect(parseRecorderLine("Using muxer settings")).toEqual({ kind: "output" });
      const listing = parseRecorderLine(
         JSON.stringify({ event: "screens", screens: [{ id: "DP-1", name: "LG", x: 0, y: 0, width: 2560, height: 1440 }, { id: "" }, null, { name: "no id" }] })
      );
      expect(listing).toEqual({ kind: "event", event: { event: "screens", screens: [{ id: "DP-1", name: "LG", x: 0, y: 0, width: 2560, height: 1440 }] } });
   });
});
