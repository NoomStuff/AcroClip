import { describe, expect, it } from "vitest";
import {
   bufferedCaptureSource,
   captureSourceFor,
   portalScreenId,
   portalWindowId,
   screenNames,
   waylandSources,
   sourceChoices,
   selectedCaptureSource,
   previewCaptureSource,
} from "./capture-policy";
import { defaultPreferences, stoppedRecorder } from "./defaults";
import type { RecordingCapabilities } from "./types";

const ready: RecordingCapabilities = {
   supported: true,
   hardwareEncoders: [],
   recommended: "low",
   message: "",
   captureBackend: "wayland-portal",
   sourceKinds: ["screen"],
   portalPicker: true,
};
it("uses the buffered application for saves while the selected source changes or waits", () => {
   for (const sourceKind of ["app", "waiting"] as const) {
      expect(
         bufferedCaptureSource({
            ...stoppedRecorder,
            state: "waiting",
            sourceKind,
            sourceId: "window:next",
            sourceName: "Next application",
            bufferedSourceName: "Previous application",
            bufferedSourceId: "window:previous",
            bufferedSourceKind: "app",
         })
      ).toEqual({ name: "Previous application", id: "window:previous", kind: "app" });
   }
});
describe("system picker capture policy", () => {
   it("exposes only the native screen picker and prevents unsupported app or auto selection", () => {
      const sources = waylandSources(ready)!;
      expect(sources.map((source) => source.id)).toEqual([portalScreenId]);
      expect(
         sourceChoices(sources)
            .filter((choice) => !choice.disabled)
            .map((choice) => choice.value)
      ).toEqual(["screen"]);
   });
   it("does not advertise a picker unless the native backend confirms it is available", () => {
      expect(waylandSources({ ...ready, supported: false })).toEqual([]);
      expect(waylandSources({ ...ready, portalPicker: false })).toEqual([]);
      expect(waylandSources({ ...ready, sourceKinds: [] })).toEqual([]);
      expect(sourceChoices([], { ...ready, supported: false }).find((choice) => choice.value === "app")?.disabled).toBe(true);
   });
   it("preserves ordinary screen and exact application capture on other backends", () => {
      expect(waylandSources({ supported: true, hardwareEncoders: [], recommended: "low", message: "" })).toBeNull();
      expect(sourceChoices([]).every((choice) => !choice.disabled)).toBe(true);
   });
   it("offers XWayland applications only with the native connection and capability", () => {
      const capability: RecordingCapabilities = { ...ready, applicationBackend: "xwayland", sourceKinds: ["screen", "app", "auto"] };
      const candidates = [
         { id: "window:123:0", pid: 42, name: "Game", executable: "game.exe", foreground: true, fullscreen: false },
         { id: "portal:window", pid: 43, name: "Unverifiable selection", executable: "other", foreground: false, fullscreen: false },
         { id: "window:0:0", pid: 44, name: "Invalid", executable: "other", foreground: false, fullscreen: false },
      ];
      const sources = waylandSources(capability, candidates)!;
      expect(sources.map((source) => source.id)).toEqual([portalScreenId, "window:123:0"]);
      // The process lets a pause tell a closed application from a hidden window.
      expect(sources[1]?.processId).toBe(42);
      expect(sourceChoices(sources, capability).every((choice) => !choice.disabled)).toBe(true);
      expect(waylandSources(ready, candidates)!.map((source) => source.id)).toEqual([portalScreenId]);
      expect(waylandSources({ ...capability, sourceKinds: ["screen"] }, candidates)!.length).toBe(1);
   });
   it("keeps Auto available with no running XWayland game, without enabling it on screen-only sessions", () => {
      const capability: RecordingCapabilities = { ...ready, applicationBackend: "xwayland", sourceKinds: ["screen", "app", "auto"] };
      const sources = waylandSources(capability)!;
      expect(sourceChoices(sources, capability).find((choice) => choice.value === "auto")?.disabled).toBe(false);
      expect(sourceChoices(sources).find((choice) => choice.value === "auto")?.disabled).toBe(true);
      expect(sourceChoices(sources, { ...capability, sourceKinds: ["screen", "app"] }).find((choice) => choice.value === "auto")?.disabled).toBe(true);
   });
});

describe("the desktop's own screens and windows", () => {
   const direct: RecordingCapabilities = {
      supported: true,
      hardwareEncoders: [],
      recommended: "low",
      message: "",
      captureBackend: "wayland-direct",
      applicationBackend: "wayland",
      sourceKinds: ["screen", "app", "auto"],
      portalPicker: false,
   };
   const screen = (id: string, name = "") => ({ id, name, x: 0, y: 0, width: 2560, height: 1440 });
   const window = { id: "window:4905480565390064:0", pid: 42, name: "Game", executable: "game", foreground: true, fullscreen: false };
   it("lists every screen and window without a picker", () => {
      const sources = waylandSources(direct, [window], [screen("DP-1", "DELL U2720Q"), screen("eDP-1")])!;
      expect(sources.map(({ id, name, kind }) => ({ id, name, kind }))).toEqual([
         { id: "screen:DP-1", name: "DELL U2720Q", kind: "screen" },
         { id: "screen:eDP-1", name: "Built-in screen", kind: "screen" },
         { id: "window:4905480565390064:0", name: "Game", kind: "app" },
      ]);
      expect(sources.every((source) => !source.picker)).toBe(true);
      expect(sources[0]!.pixelSize).toEqual({ width: 2560, height: 1440 });
      expect(sourceChoices(sources, direct).every((choice) => !choice.disabled)).toBe(true);
   });
   it("names screens by what people recognize", () => {
      expect(screenNames([screen("HEADLESS-1")])).toEqual(["Desktop"]);
      expect(screenNames([screen("DP-1", "0x0000")])).toEqual(["Desktop"]);
      expect(screenNames([screen("eDP-1", "0x1234")])).toEqual(["Built-in screen"]);
      const named = (name: string) => screenNames([screen("DP-1", name)])[0];
      expect(named("Dell Inc. DELL U2720Q")).toBe("DELL U2720Q");
      expect(named("Samsung Electric Company LS27A600U")).toBe("Samsung LS27A600U");
      expect(named("LG Electronics LG ULTRAGEAR")).toBe("LG ULTRAGEAR");
      expect(named("ASUSTek COMPUTER INC VG27A")).toBe("ASUSTek VG27A");
      expect(named("AOC 24G2W1G4")).toBe("AOC 24G2W1G4");
      expect(named("Unknown 0x1234")).toBe("Desktop");
      expect(screenNames([screen("DP-1", "LG ULTRAGEAR"), screen("DP-2", "LG ULTRAGEAR"), screen("HDMI-A-1")])).toEqual([
         "LG ULTRAGEAR (DP-1)",
         "LG ULTRAGEAR (DP-2)",
         "Screen 3",
      ]);
   });
   it("treats a screen saved in another kind of session as no choice", () => {
      const named = waylandSources(direct, [], [screen("DP-1"), screen("DP-2")])!;
      const picked = waylandSources(ready)!;
      const numbered = [{ id: "screen:5:0", kind: "screen" as const, name: "Screen 1", thumbnail: "" }];
      const choose = (sources: typeof named, sourceId: string) => selectedCaptureSource(sources, { sourceKind: "screen", sourceId })?.id;
      expect(choose(named, portalScreenId)).toBe("screen:DP-1");
      expect(choose(named, "screen:5:0")).toBe("screen:DP-1");
      expect(choose(named, "screen:DP-2")).toBe("screen:DP-2");
      expect(choose(picked, "screen:DP-2")).toBe(portalScreenId);
      expect(choose(numbered, "screen:DP-2")).toBe("screen:5:0");
      for (const id of ["eDP-1", "HDMI-A-1", "DVI-I-1", "HEADLESS-1", "Virtual-1", "WL-1"]) expect(choose(numbered, `screen:${id}`)).toBe("screen:5:0");
      // Anything else unknown stays unselected.
      expect(choose(numbered, "screen:gone")).toBeUndefined();
      // An unplugged screen is a lost choice. Another screen never takes its place.
      expect(choose(named, "screen:HDMI-A-1")).toBeUndefined();
   });
   it("offers the picker for single windows where the desktop shares them, after any apps it can list", () => {
      const capability: RecordingCapabilities = { ...ready, portalWindows: true, applicationBackend: "xwayland", sourceKinds: ["screen", "app", "auto"] };
      const sources = waylandSources(capability, [window], [], { screen: "remembered", app: "choose" })!;
      expect(sources.map(({ id, name, picker }) => ({ id, name, picker }))).toEqual([
         { id: portalScreenId, name: "Shared screen", picker: "remembered" },
         { id: window.id, name: "Game", picker: undefined },
         { id: portalWindowId, name: "Choose another window", picker: "choose" },
      ]);
      // Without XWayland the picker is the only way to a window, and Auto has nothing to look through.
      const alone: RecordingCapabilities = { ...ready, portalWindows: true, sourceKinds: ["screen", "app"] };
      expect(waylandSources(alone)!.map((source) => source.name)).toEqual(["Choose a screen", "Choose a window"]);
      expect(sourceChoices(waylandSources(alone)!, alone).map((choice) => !!choice.disabled)).toEqual([false, false, true]);
   });
});

describe("saved capture selection", () => {
   it("finds an app source's application in a new window once the saved window is gone", () => {
      const sources = [
         { id: "screen:1:0", kind: "screen" as const, name: "Screen 1", thumbnail: "" },
         { id: "window:20:0", kind: "app" as const, name: "Game", thumbnail: "", applicationId: "game" },
         { id: "window:30:0", kind: "app" as const, name: "Chat", thumbnail: "", applicationId: "chat" },
      ];
      const saved = { sourceKind: "app" as const, sourceId: "window:10:0", sourceApplicationId: "game" };
      expect(captureSourceFor(sources, saved)?.id).toBe("window:20:0");
      // The saved window still wins while it's open, even beside another window of the same app.
      expect(captureSourceFor([...sources, { ...sources[1]!, id: "window:10:0" }], saved)?.id).toBe("window:10:0");
      expect(captureSourceFor(sources, { ...saved, sourceApplicationId: "editor" })).toBeUndefined();
      // Without a saved application only the exact window matches, as before.
      expect(captureSourceFor(sources, { ...saved, sourceApplicationId: "" })).toBeUndefined();
      expect(captureSourceFor(sources, { sourceKind: "screen", sourceId: "screen:9:0", sourceApplicationId: "game" })).toBeUndefined();
      expect(previewCaptureSource(sources, { ...saved, desktopFallback: false }, stoppedRecorder)?.id).toBe("window:20:0");
   });
   const sources = [
      { id: "screen:0", kind: "screen" as const, name: "Screen", thumbnail: "" },
      { id: "window:1:0", kind: "app" as const, name: "App", thumbnail: "" },
   ];
   it("previews only the current auto capture, allowing a screen only with desktop fallback", () => {
      const preferences = { ...defaultPreferences, sourceKind: "auto" as const, desktopFallback: false };
      const recorder = { ...stoppedRecorder, state: "recording" as const, sourceKind: "app" as const, sourceId: "window:1:99" };
      expect(previewCaptureSource(sources, preferences, recorder)).toBe(sources[1]);
      expect(previewCaptureSource(sources, preferences, { ...recorder, state: "stopped" })).toBeUndefined();
      expect(previewCaptureSource(sources, preferences, { ...recorder, sourceId: "window:gone:0" })).toBeUndefined();
      const screen = { ...recorder, sourceKind: "screen" as const, sourceId: "screen:0" };
      expect(previewCaptureSource(sources, preferences, screen)).toBeUndefined();
      expect(previewCaptureSource(sources, { ...preferences, desktopFallback: true }, screen)).toBe(sources[0]);
      expect(previewCaptureSource(sources, { ...preferences, sourceKind: "app", sourceId: "window:1:0" }, stoppedRecorder)).toBe(sources[1]);
   });
   it("requires both the selected ID and capture mode to match", () => {
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "screen:0" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "window:1:0" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "window:1:0" })).toBe(sources[1]);
   });
   it("does not substitute another source for a stale saved ID", () => {
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "window:gone:0" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "screen:gone" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "" })).toBe(sources[0]);
   });
});

it("uses Desktop for every screen save, including buffered footage during a source switch", () => {
   expect(bufferedCaptureSource({ ...stoppedRecorder, sourceKind: "screen", sourceId: "screen:2:0", sourceName: "Screen 3" })).toEqual({
      kind: "screen",
      id: "screen:2:0",
      name: "Desktop",
   });
   expect(
      bufferedCaptureSource({
         ...stoppedRecorder,
         sourceKind: "app",
         sourceName: "Next app",
         bufferedSourceKind: "screen",
         bufferedSourceName: "Portal-selected screen",
         bufferedSourceId: "portal:screen",
      })
   ).toEqual({ kind: "screen", id: "portal:screen", name: "Desktop" });
});
