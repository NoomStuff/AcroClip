import { describe, expect, it } from "vitest";
import { audioFilterKinds, createAudioFilter, defaultAudioFilterSettings, maxAudioFilters } from "./audio-filters";
import { defaultPreferences } from "./defaults";
import { audioFilterChainSchema, preferencesSchema } from "./validation";

describe("audio filters", () => {
   it("accepts a chain of every filter kind at OBS's defaults", () => {
      const chain = audioFilterKinds.slice(0, maxAudioFilters).map((kind) => createAudioFilter(kind, kind));
      expect(audioFilterChainSchema.parse(chain)).toEqual(chain);
   });
   it("fills settings a stored chain predates with defaults", () => {
      const [filter] = audioFilterChainSchema.parse([{ id: "c", kind: "compressor", enabled: true, settings: { ratio: 4 } }]);
      expect(filter!.settings).toEqual({ ...defaultAudioFilterSettings("compressor"), ratio: 4 });
   });
   it.each([
      [{ id: "g", kind: "gain", enabled: true, settings: { db: 31 } }],
      [{ id: "n", kind: "noise-gate", enabled: true, settings: { attack_time: 2.5 } }],
      [{ id: "v", kind: "vst", enabled: true, settings: {} }],
   ])("rejects settings OBS would not accept: %j", (filter) => {
      expect(audioFilterChainSchema.safeParse([filter]).success).toBe(false);
   });
   it("loads sources saved before filters existed", () => {
      const legacy = {
         ...defaultPreferences,
         collection: "C:/Clips",
         audioSources: defaultPreferences.audioSources.map((source) => Object.fromEntries(Object.entries(source).filter(([key]) => key !== "filters"))),
      };
      expect(preferencesSchema.parse(legacy).audioSources.every((source) => source.filters.length === 0)).toBe(true);
   });
});
