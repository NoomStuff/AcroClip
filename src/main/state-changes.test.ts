import { describe, expect, it } from "vitest";
import { StateChanges } from "./state-changes";
import { defaultPreferences, stoppedRecorder } from "../shared/defaults";
import { applyStatePatch } from "../shared/state-patch";
import type { AppEvent, AppState, Clip } from "../shared/types";

function snapshot(): AppState {
   return {
      windowVisible: true,
      background: false,
      storageWarning: "",
      preferences: structuredClone(defaultPreferences),
      clips: [],
      collectionStatus: { root: "/clips", phase: "ready" },
      folders: [],
      applicationIcons: {},
      categories: [],
      jobs: [],
      recorder: { ...stoppedRecorder },
      pendingPreferences: {},
      savingClips: [],
      update: { state: "idle", version: "", progress: 0, message: "" },
      version: "test",
      platform: "win32",
   };
}

describe("library changes", () => {
   const clip = (id: string, name = id): Clip => ({
      id,
      name,
      path: `/clips/${id}.mp4`,
      relativePath: `${id}.mp4`,
      source: "Game",
      size: 1,
      duration: 1,
      width: 1,
      height: 1,
      createdAt: 1,
      thumbnail: "",
      playbackUrl: "",
      tracks: [],
      categories: [],
      shareables: [],
   });
   it("sends only changed clips after a rescan and keeps unchanged renderer objects", () => {
      const changes = new StateChanges();
      const state = { ...snapshot(), clips: [clip("a"), clip("b"), clip("c")] };
      changes.event(state);
      let renderer: AppState = structuredClone(state);
      // A rescan builds new objects with the same content.
      expect(changes.event({ ...state, clips: state.clips.map((item) => ({ ...item })) })).toBeUndefined();
      const renamed = { ...state, clips: [clip("a"), clip("b", "Renamed"), clip("c")] };
      const event = changes.event(renamed);
      expect(event).toEqual({ type: "state-patch", patch: {}, clips: { upsert: [renamed.clips[1]] } });
      const before = renderer.clips;
      renderer = applyStatePatch(renderer, event as Extract<AppEvent, { type: "state-patch" }>)!;
      expect(renderer.clips[0]).toBe(before[0]);
      expect(renderer.clips[1]!.name).toBe("Renamed");
      const removed = changes.event({ ...renamed, clips: [renamed.clips[2]!, renamed.clips[0]!] });
      expect(removed).toEqual({ type: "state-patch", patch: {}, clips: { upsert: [], order: ["c", "a"] } });
      renderer = applyStatePatch(renderer, removed as Extract<AppEvent, { type: "state-patch" }>)!;
      expect(renderer.clips.map((item) => item.id)).toEqual(["c", "a"]);
   });
   it("asks for a reload when the renderer is missing a listed clip, and accepts full replacements", () => {
      const state = { ...snapshot(), clips: [clip("a")] };
      expect(applyStatePatch(state, { type: "state-patch", patch: {}, clips: { upsert: [], order: ["a", "b"] } })).toBeUndefined();
      expect(applyStatePatch(state, { type: "state-patch", patch: {}, clips: { upsert: [clip("b")] } })).toBeUndefined();
      expect(applyStatePatch(state, { type: "state-patch", patch: { clips: [clip("z")] } })?.clips.map((item) => item.id)).toEqual(["z"]);
   });
});
