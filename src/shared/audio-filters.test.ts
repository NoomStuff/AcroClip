import { describe, expect, it } from "vitest";
import {
   audioFilterDefinitions,
   audioFilterKinds,
   createAudioFilter,
   defaultAudioFilterSettings,
   mergeAudioFilterPreset,
   moveVolumeBoost,
   withGainBoost,
   simpleAudioFilterSettings,
   simpleCoversAudioFilter,
   updateSimpleSetting,
} from "./audio-filters";
import { defaultPreferences } from "./defaults";
import { audioFilterChainSchema, preferencesSchema } from "./validation";

describe("audio filters", () => {
   it("accepts a chain of every filter kind at OBS's defaults", () => {
      const chain = audioFilterKinds.map((kind) => createAudioFilter(kind, kind));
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
      [{ id: "s", kind: "noise-suppression", enabled: true, settings: { engine: "gpu" } }],
   ])("rejects settings OBS would not accept: %j", (filter) => {
      expect(audioFilterChainSchema.safeParse([filter]).success).toBe(false);
   });
   it("starts every kind with defaults the simple view fully describes", () => {
      for (const kind of audioFilterKinds) expect(simpleCoversAudioFilter(kind, defaultAudioFilterSettings(kind)), kind).toBe(true);
   });
   it("keeps advanced offsets while a simple control moves", () => {
      let gate: Record<string, number | string> = { ...defaultAudioFilterSettings("noise-gate"), close_threshold: -36 };
      gate = updateSimpleSetting("noise-gate", gate, "open_threshold", -20);
      expect(gate).toMatchObject({ open_threshold: -20, close_threshold: -30 });
      let compressor: Record<string, number | string> = { ...defaultAudioFilterSettings("compressor"), attack_time: 30 };
      for (const threshold of [-31.7, -12.3, -20]) compressor = updateSimpleSetting("compressor", compressor, "threshold", threshold);
      expect(compressor["attack_time"]).toBe(30);
      expect(simpleCoversAudioFilter("compressor", compressor)).toBe(false);
      expect(simpleAudioFilterSettings("compressor", compressor)).toEqual(defaultAudioFilterSettings("compressor"));
      const legacy = simpleAudioFilterSettings("compressor", { ...compressor, ratio: 10 });
      expect(legacy["ratio"]).toBe(8);
      expect(simpleCoversAudioFilter("compressor", legacy)).toBe(true);
   });
   it("moves a saved output gain into a Gain filter right after its filter", () => {
      const parsed = audioFilterChainSchema.parse([
         { id: "c", kind: "compressor", enabled: false, settings: { threshold: -18, output_gain: 6 } },
         { id: "e", kind: "expander", enabled: true, settings: { output_gain: 0 } },
         { id: "l", kind: "limiter", enabled: true, settings: {} },
      ]);
      expect(parsed.map((filter) => [filter.kind, filter.enabled])).toEqual([
         ["compressor", false],
         ["gain", false],
         ["expander", true],
         ["limiter", true],
      ]);
      expect(parsed[1]!.settings).toEqual({ db: 6 });
      expect(parsed.every((filter) => !("output_gain" in filter.settings))).toBe(true);
   });
   it("turns a typed volume boost into a Gain before the limiter, reusing one that exists", () => {
      const chain = [createAudioFilter("compressor", "c"), createAudioFilter("limiter", "l")];
      const added = withGainBoost(chain, 6, "g");
      expect(added.filters.map((filter) => filter.id)).toEqual(["c", "g", "l"]);
      expect(added.filters[1]!.settings).toEqual({ db: 6 });
      expect(added.selected).toBe("g");
      const raised = withGainBoost([...added.filters.slice(0, 1), { ...added.filters[1]!, enabled: false }, added.filters[2]!], 40, "other");
      expect(raised.filters.map((filter) => [filter.id, filter.enabled])).toEqual([
         ["c", true],
         ["g", true],
         ["l", true],
      ]);
      expect(raised.filters[1]!.settings).toEqual({ db: 30 });
   });
   it("adds only the filters a chain lacks, before its limiter, keeping its order and settings", () => {
      const gain = { ...createAudioFilter("gain", "g"), settings: { db: 4 } };
      const compressor = { ...createAudioFilter("compressor", "c"), settings: { ...createAudioFilter("compressor", "c").settings, ratio: 8 } };
      let next = 0;
      const merged = mergeAudioFilterPreset([gain, compressor], ["high-pass", "compressor", "limiter"], () => `new${next++}`);
      expect(merged.map((filter) => filter.id)).toEqual(["g", "c", "new0", "new1"]);
      expect(merged[1]).toBe(compressor);
      const limited = mergeAudioFilterPreset([createAudioFilter("limiter", "l")], ["high-pass", "limiter"], () => "hp");
      expect(limited.map((filter) => filter.id)).toEqual(["hp", "l"]);
   });
   it("moves a saved volume boost into a Gain filter before the limiter", () => {
      const moved = moveVolumeBoost({ id: "mic", volume: 2, filters: [{ id: "l", kind: "limiter", enabled: true, settings: {} }] }) as {
         volume: number;
         filters: unknown[];
      };
      expect(moved.volume).toBe(1);
      const chain = audioFilterChainSchema.parse(moved.filters);
      expect(chain.map((filter) => filter.kind)).toEqual(["gain", "limiter"]);
      expect(chain[0]!.settings).toEqual({ db: 6 });
      expect(moveVolumeBoost({ id: "mic", volume: 0.5, filters: [] })).toEqual({ id: "mic", volume: 0.5, filters: [] });
   });
   it("opens stored chains in the simple view only when it shows everything they change", () => {
      const parsed = audioFilterChainSchema.parse([
         { id: "a", kind: "limiter", enabled: true, settings: { threshold: -4 } },
         { id: "b", kind: "compressor", enabled: true, settings: { ratio: 10, threshold: -18 } },
         { id: "c", kind: "compressor", enabled: true, view: "simple", settings: { ratio: 10 } },
      ]);
      expect(parsed.map((filter) => filter.view)).toEqual(["simple", "advanced", "simple"]);
   });
   it("only lets simple controls reach real parameters", () => {
      for (const definition of Object.values(audioFilterDefinitions))
         for (const control of definition.simple?.controls ?? []) expect(definition.parameters.map((item) => item.key)).toContain(control.key);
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
