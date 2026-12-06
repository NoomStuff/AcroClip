import { audioTopology } from "./audio-model";
import type { Preferences } from "./types";

/** Whether capture has to stop and start again to take this change. */
export function requiresCaptureRestart(a: Preferences, b: Preferences): boolean {
   return (
      a.clipSeconds !== b.clipSeconds ||
      a.quality !== b.quality ||
      a.resolutionLimit !== b.resolutionLimit ||
      a.customWidth !== b.customWidth ||
      a.customHeight !== b.customHeight ||
      a.customFPS !== b.customFPS ||
      a.customCQ !== b.customCQ ||
      a.allowSoftwareEncoder !== b.allowSoftwareEncoder ||
      a.systemPicker !== b.systemPicker ||
      a.replayMemoryMB !== b.replayMemoryMB ||
      a.microphoneDevice !== b.microphoneDevice ||
      a.captureAudio !== b.captureAudio ||
      (a.overlapClips === "trim") !== (b.overlapClips === "trim") ||
      audioTopology(a) !== audioTopology(b)
   );
}
