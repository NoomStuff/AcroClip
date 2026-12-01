import { describe, expect, it } from "vitest";
import type { AdditionalAudioSource, GameCandidate } from "../shared/types";
import { missingAudioIssues, resolveAudioSources } from "./audio-sources";
import { requiresCaptureRestart } from "./preferences";
import { defaultPreferences } from "../shared/defaults";
import { preferencesSchema } from "../shared/validation";

const source: AdditionalAudioSource = {
   id: "extra-game",
   name: "Game",
   kind: "application",
   deviceId: "",
   sourceId: "window:old",
   executable: "Game.exe",
   enabled: true,
   volume: 1,
   muted: false,
   includeInMaster: false,
   filters: [],
};
const candidate: GameCandidate = { id: "window:new", name: "Game", executable: "Game.exe", pid: 42, foreground: true, fullscreen: false };
describe("additional audio bindings", () => {
   it("resolves a restarted application's current identity without mutating preferences", () => {
      expect(resolveAudioSources([source], [candidate])).toEqual({ sources: [{ ...source, sourceId: "window:new", pid: 42 }], missing: [] });
      expect(source.sourceId).toBe("window:old");
   });
   it("leaves a missing application silent instead of capturing another process or desktop", () => {
      expect(resolveAudioSources([source], [{ ...candidate, executable: "Other.exe" }])).toEqual({
         sources: [{ ...source, enabled: false }],
         missing: [source],
      });
      expect(resolveAudioSources([{ ...source, enabled: false }], [])).toEqual({ sources: [{ ...source, enabled: false }], missing: [] });
      expect(missingAudioIssues([{ id: "discord", name: "Discord" }])).toEqual({
         discord: "Discord isn't open, so the track stays silent. Restart capture after opening it.",
      });
      expect(
         missingAudioIssues(
            [
               { id: "discord", name: "Discord" },
               { id: "spotify", name: "Spotify" },
            ],
            true
         )
      ).toEqual({
         discord: "Discord isn't open. The track stays silent until it opens.",
         spotify: "Spotify isn't open. The track stays silent until it opens.",
      });
      expect(missingAudioIssues([])).toEqual({});
   });
   it("finds an app that an update moved to a new version folder, and nothing else", () => {
      const discord = { ...source, id: "discord", executable: "C:\\Users\\Noom\\AppData\\Local\\Discord\\app-1.0.9270\\Discord.exe" };
      const bind = (...executables: string[]) =>
         resolveAudioSources(
            [discord],
            executables.map((executable, index) => ({ ...candidate, id: `window:${index}`, executable, pid: index + 1, foreground: false }))
         ).sources[0]?.sourceId;
      const path = (folder: string, file = "Discord.exe") => `C:\\Users\\Noom\\AppData\\Local\\Discord\\${folder}\\${file}`;
      expect(bind(path("app-1.0.9271"))).toBe("window:0");
      expect(bind(path("app-1.0.9271"), path("app-1.0.9270"))).toBe("window:1");
      const missing = resolveAudioSources(
         [discord],
         [path("app-1.0.9271", "Update.exe"), path("canary")].map((executable) => ({ ...candidate, executable }))
      );
      expect(missing.missing).toEqual([discord]);
      const unnamed = resolveAudioSources([{ ...source, executable: "" }], [{ ...candidate, executable: "Game.exe" }]);
      expect(unnamed.missing).toHaveLength(1);
   });
   it("permits live gain and mute but requires stopping to change track layout or master inclusion", () => {
      const original = { ...defaultPreferences, collection: "test", audioSources: [source] };
      expect(requiresCaptureRestart(original, { ...original, audioSources: [{ ...source, volume: 0.5, muted: true }] })).toBe(false);
      expect(requiresCaptureRestart(original, { ...original, audioSources: [{ ...source, includeInMaster: true }] })).toBe(true);
      expect(requiresCaptureRestart(original, { ...original, audioSources: [] })).toBe(true);
   });
   it("limits isolated tracks and rejects duplicate or reserved source IDs at the IPC boundary", () => {
      expect(preferencesSchema.safeParse({ ...defaultPreferences, collection: "test", audioSources: [source, source] }).success).toBe(false);
      expect(preferencesSchema.safeParse({ ...defaultPreferences, collection: "test", audioSources: [{ ...source, id: "capture" }] }).success).toBe(false);
      expect(
         preferencesSchema.safeParse({
            ...defaultPreferences,
            collection: "test",
            audioSources: Array.from({ length: 6 }, (_, index) => ({ ...source, id: `source-${index}` })),
         }).success
      ).toBe(false);
   });
});
