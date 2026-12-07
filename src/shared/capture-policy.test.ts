import { describe, expect, it } from "vitest";
import { bufferedCaptureSource, captureSourceFor, portalScreenId, waylandSources, selectedCaptureSource, previewCaptureSource } from "./capture-policy";
import { stoppedRecorder } from "./defaults";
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
      // Anything else unknown stays unselected.
      expect(choose(numbered, "screen:gone")).toBeUndefined();
      // An unplugged screen is a lost choice. Another screen never takes its place.
      expect(choose(named, "screen:HDMI-A-1")).toBeUndefined();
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
   it("does not substitute another source for a stale saved ID", () => {
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "window:gone:0" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "screen:gone" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "app", sourceId: "" })).toBeUndefined();
      expect(selectedCaptureSource(sources, { sourceKind: "screen", sourceId: "" })).toBe(sources[0]);
   });
});
