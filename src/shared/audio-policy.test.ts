import { describe, expect, it } from "vitest";
import { needsMicrophonePermission } from "./audio-policy";

describe("microphone permission for recording", () => {
   it("requires permission for an enabled additional input when the primary microphone is off", () => {
      expect(needsMicrophonePermission({ microphone: false, audioSources: [{ kind: "input", enabled: true }] })).toBe(true);
   });
});
