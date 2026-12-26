import { describe, it, expect } from "vitest";
import { defaultPreferences } from "./defaults";
import { defaultAudioSources, migrateAudioSources, nativeAudioPreferences, synchronizeLegacyAudio, withMicrophoneFilters } from "./audio-model";
import { createAudioFilter } from "./audio-filters";
import { preferencesSchema } from "./validation";
describe("unified audio source preferences", () => {
   it("migrates source scope, gain, mute and the microphone device and retains custom source identities", () => {
      const extra = { ...defaultAudioSources()[1]!, id: "existing-input", deviceId: "usb-mic", enabled: true, volume: 0.4 };
      const result = migrateAudioSources(
         {
            ...defaultPreferences,
            captureAudio: false,
            captureMuted: true,
            captureVolume: 0.7,
            microphone: true,
            microphoneDevice: "chosen-mic",
            microphoneVolume: 0.2,
            microphoneMuted: true,
         },
         [extra]
      );
      expect(result[0]).toMatchObject({ kind: "source", enabled: false, muted: true, volume: 0.7 });
      expect(result[1]).toMatchObject({ kind: "input", enabled: true, deviceId: "chosen-mic", muted: true, volume: 0.2 });
      expect(result[2]).toEqual(extra);
   });
   it("keeps removed defaults removed, including when legacy fields later change", () => {
      const empty = { ...defaultPreferences, audioSources: [] };
      expect(nativeAudioPreferences(empty)).toMatchObject({ captureAudio: false, microphone: false, sourceAudioPresent: false, audioSources: [] });
      expect(synchronizeLegacyAudio(empty, { ...empty, captureAudio: true, microphone: true }).audioSources).toEqual([]);
   });
   it("migrates a disabled default microphone without unmuting it or changing other inputs", () => {
      const oldMic = { ...defaultAudioSources()[1]!, enabled: false, muted: false };
      const custom = { ...oldMic, id: "custom-microphone" };
      const parsed = preferencesSchema.parse({ ...defaultPreferences, collection: "clips", audioSources: [oldMic, custom] });
      expect(parsed.audioSources[0]).toMatchObject({ enabled: true, muted: true });
      expect(parsed.audioSources[1]).toEqual(custom);
      expect(nativeAudioPreferences({ ...defaultPreferences, audioSources: [oldMic] }).audioSources[0]).toMatchObject({ enabled: true, muted: true });
   });
   it("keeps the microphone chosen in the same change as its filters", () => {
      const filters = [createAudioFilter("limiter", "limiter")];
      const next = withMicrophoneFilters(defaultPreferences, { ...defaultPreferences, microphone: true, microphoneDevice: "usb-mic" }, filters);
      const saved = synchronizeLegacyAudio(defaultPreferences, next);
      expect(saved).toMatchObject({ microphone: true, microphoneDevice: "usb-mic", microphoneMuted: false });
      expect(saved.audioSources.map((source) => source.filters)).toEqual([[], filters]);
      expect(saved.audioSources[1]).toMatchObject({ deviceId: "usb-mic", muted: false });
   });
});
