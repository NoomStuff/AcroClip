import type { PixelSize } from "./recording-presets";

// Keep these in step with historyByteLimit and bitrateCeilingKbps in
// native/recorder.cpp.
export const replayMemoryBounds = { min: 256, max: 16384 } as const;
const replayMemoryChoices = [512, 1024, 2048, 4096, 8192] as const;
const historyShare = 0.85;
const audioTrackKbps = 160;
const floorKbps = 15000;
const ceilingKbps = 100000;
const kbpsPerPixel = 0.4;
const busyShare = 0.75;

export function automaticReplayMemoryMB(totalBytes: number): number {
   const totalGB = Math.round(totalBytes / 2 ** 30);
   const share = Math.min(4096, Math.max(512, (totalGB * 1024) / 8));
   return 2 ** Math.floor(Math.log2(share));
}
// Round first: Windows reports slightly less than the installed amount.
export function replayMemoryChoicesFor(totalBytes: number): number[] {
   const limit = (Math.round(totalBytes / 2 ** 30) * 1024) / 4;
   return replayMemoryChoices.filter((megabytes) => megabytes <= limit);
}
export function resolveReplayMemoryMB(setting: number, totalBytes: number): number {
   if (setting === 0) return automaticReplayMemoryMB(totalBytes);
   return Math.min(replayMemoryBounds.max, Math.max(replayMemoryBounds.min, setting));
}
export function memoryLabel(megabytes: number): string {
   return megabytes >= 1024 ? `${Number((megabytes / 1024).toFixed(1))} GB` : `${megabytes} MB`;
}

function halfMinutes(seconds: number, round: (value: number) => number): number {
   return seconds < 30 ? Math.floor(seconds) : round(seconds / 30) * 30;
}
export interface ReplayCapacity {
   fullQualitySeconds: number;
   fittingSeconds: number;
}
export function replayCapacity(memoryMB: number, size: PixelSize, fps: number, audioTracks: number): ReplayCapacity {
   const historyKilobits = (historyShare * memoryMB * 1024 * 1024 * 8) / 1000;
   const audioKbps = audioTrackKbps * Math.max(1, audioTracks);
   const pixelKbps = Math.min(ceilingKbps, Math.max(floorKbps, (kbpsPerPixel * size.width * size.height * fps) / 1000));
   const busyKbps = Math.max(floorKbps, busyShare * pixelKbps);
   const fittingSeconds = halfMinutes(historyKilobits / (floorKbps + audioKbps), Math.floor);
   return {
      fullQualitySeconds: Math.min(fittingSeconds, halfMinutes(historyKilobits / (busyKbps + audioKbps), Math.round)),
      fittingSeconds,
   };
}
