import { describe, expect, it } from "vitest";
import type { AdditionalAudioSource, GameCandidate } from "../shared/types";
import { resolveAudioSources } from "./audio-sources";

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
   it("leaves a missing application silent instead of capturing another process or desktop", () => {
      expect(resolveAudioSources([source], [{ ...candidate, executable: "Other.exe" }])).toEqual({
         sources: [{ ...source, enabled: false }],
         missing: [source],
      });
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
});
