import { describe, expect, it } from "vitest";
import {
   bufferedCaptureSource,
   windowsScreenNames,
   captureSourceFor,
   describeCaptureSource,
   portalScreenId,
   screenPlacement,
   waylandSources,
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
      expect(choose(numbered, "screen:gone")).toBeUndefined();
      expect(choose(named, "screen:HDMI-A-1")).toBeUndefined();
   });
});

describe("Windows screen names", () => {
   const left = { x: 0, y: 0, width: 1920, height: 1080 },
      right = { x: 1920, y: 0, width: 2560, height: 1440 };
   const sources = [
      { id: "screen:1:0", kind: "screen" as const, name: "Screen 1", thumbnail: "", bounds: left },
      { id: "screen:2:0", kind: "screen" as const, name: "Screen 2", thumbnail: "", bounds: right },
      { id: "window:3:0", kind: "app" as const, name: "Game", thumbnail: "" },
   ];
   const monitor = (id: string, bounds: typeof left) => ({ id, name: "", ...bounds });
   it("uses the Windows display number instead of Chromium's enumeration order", () => {
      const named = windowsScreenNames(sources, [monitor("\\\\.\\DISPLAY2", left), monitor("\\\\.\\DISPLAY1", { ...right, x: 1921 })]);
      expect(named.map((source) => source.name)).toEqual(["Screen 2", "Screen 1", "Game"]);
   });
   it("numbers screens 1 to N when display numbers have gaps", () => {
      const third = { id: "screen:3:0", kind: "screen" as const, name: "Screen 3", thumbnail: "", bounds: { x: -1080, y: 0, width: 1080, height: 1920 } };
      const named = windowsScreenNames(
         [...sources, third],
         [monitor("\\\\.\\DISPLAY1", left), monitor("\\\\.\\DISPLAY5", right), monitor("\\\\.\\DISPLAY2", third.bounds)]
      );
      expect(named.map((source) => source.name)).toEqual(["Screen 1", "Screen 3", "Game", "Screen 2"]);
   });
   it("keeps Chromium's names when a screen has no unique display number", () => {
      expect(windowsScreenNames(sources, [monitor("\\\\.\\DISPLAY1", left)])).toBe(sources);
      expect(windowsScreenNames(sources, [monitor("\\\\.\\DISPLAY1", left), monitor("\\\\.\\DISPLAY1", right)])).toBe(sources);
      expect(windowsScreenNames(sources.slice(0, 1), [monitor("\\\\.\\DISPLAY2", left)])).toEqual(sources.slice(0, 1));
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
      expect(captureSourceFor([...sources, { ...sources[1]!, id: "window:10:0" }], saved)?.id).toBe("window:10:0");
      expect(captureSourceFor(sources, { ...saved, sourceApplicationId: "editor" })).toBeUndefined();
      expect(captureSourceFor(sources, { ...saved, sourceApplicationId: "" })).toBeUndefined();
      expect(captureSourceFor(sources, { sourceKind: "screen", sourceId: "screen:9:0", sourceApplicationId: "game" })).toBeUndefined();
      expect(previewCaptureSource(sources, { ...saved, desktopFallback: false }, stoppedRecorder)?.id).toBe("window:20:0");
   });
   it("records the screen just chosen as Auto's fallback, not the one before it", () => {
      const sources = [0, 1920].map((x, index) => ({
         id: `screen:${index + 1}:0`,
         kind: "screen" as const,
         name: `Screen ${index + 1}`,
         thumbnail: "",
         bounds: { x, y: 0, width: 1920, height: 1080 },
      }));
      const before = { ...defaultPreferences, sourceKind: "auto" as const, sourceId: "screen:2:0", sourceScreen: screenPlacement(sources[1]!) };
      const after = describeCaptureSource({ ...before, sourceId: "screen:1:0" }, before, sources);
      expect(captureSourceFor(sources, { ...after, sourceKind: "screen" })?.id).toBe("screen:1:0");
      expect(describeCaptureSource({ ...before, sourceKind: "screen" }, before, [])).toMatchObject({ sourceScreen: before.sourceScreen });
   });
   it("finds a saved screen by its place on the desktop after the numbered IDs swap", () => {
      const left = { x: 0, y: 0, width: 1920, height: 1080 },
         right = { x: 1920, y: 0, width: 1920, height: 1080 };
      const sources = [
         { id: "screen:1:0", kind: "screen" as const, name: "Screen 1", thumbnail: "", bounds: right },
         { id: "screen:2:0", kind: "screen" as const, name: "Screen 2", thumbnail: "", bounds: left },
      ];
      const saved = {
         sourceKind: "screen" as const,
         sourceId: "screen:1:0",
         sourceApplicationId: "",
         sourceScreen: screenPlacement({ kind: "screen", bounds: left }),
      };
      expect(captureSourceFor(sources, saved)?.id).toBe("screen:2:0");
      expect(captureSourceFor(sources, { ...saved, sourceScreen: "" })?.id).toBe("screen:1:0");
      expect(captureSourceFor(sources, { ...saved, sourceScreen: "5,5,800,600" })?.id).toBe("screen:1:0");
      expect(
         captureSourceFor([sources[0]!, { ...sources[1]!, bounds: right }], { ...saved, sourceScreen: screenPlacement({ kind: "screen", bounds: right }) })?.id
      ).toBe("screen:1:0");
   });
   const sources = [
      { id: "screen:0", kind: "screen" as const, name: "Screen", thumbnail: "" },
      { id: "window:1:0", kind: "app" as const, name: "App", thumbnail: "" },
   ];
   it("does not substitute another source for a stale saved ID", () => {
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "window:gone:0" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "screen:gone" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "" })).toBe(sources[0]);
   });
});
