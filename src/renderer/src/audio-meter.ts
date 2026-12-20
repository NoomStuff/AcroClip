export const gainDb = (gain: number): number => (gain > 0 ? 20 * Math.log10(gain) : -Infinity);
export const gainText = (gain: number): string => (gain <= 0 ? "Off" : gainDb(gain).toFixed(1));
// The volume only turns a source down. Boosts are a Gain filter, so they stay ahead of the limiter.
export const boundedGain = (gain: number): number => Math.round(Math.max(0, Math.min(1, gain)) * 10000) / 10000;
// A cubic taper puts -6 dB near 80% and -18 dB at half, so the fader moves in steps you hear as even.
export const faderGain = (position: number): number => boundedGain(Math.max(0, Math.min(1, position)) ** 3);
export const faderPosition = (gain: number): number => Math.cbrt(boundedGain(gain));
export function parseGain(text: string): number | null {
   if (/^(-?inf(inity)?|mute[ds]?|off)$/i.test(text.trim())) return 0;
   if (!text.trim() || !Number.isFinite(Number(text))) return null;
   return boundedGain(10 ** (Math.max(-80, Math.min(0, Number(text))) / 20));
}
/** Moves a volume by whole decibels, coming up from silence at -60 dB. */
export function stepGain(gain: number, db: number): number {
   if (gain <= 0) return db > 0 ? boundedGain(10 ** (-60 / 20)) : 0;
   const next = gainDb(gain) + db;
   return next < -60 ? 0 : boundedGain(10 ** (next / 20));
}
export interface MeterReading {
   level: number;
   peak: number;
   holdUntil: number;
   clipUntil: number;
}
export function advanceMeter(previous: MeterReading, target: number, now: number, elapsed: number): MeterReading {
   const input = Math.max(0, Math.min(100, target));
   const level = Math.max(input, previous.level - (elapsed * 40) / 1000);
   const rising = input >= previous.peak && input > 0;
   const holdUntil = rising ? now + 1500 : previous.holdUntil;
   const peak = rising
      ? input
      : now <= holdUntil
        ? previous.peak
        : Math.max(level, previous.peak - (Math.max(0, Math.min(elapsed, now - holdUntil)) * 20) / 1000);
   return { level, peak, holdUntil, clipUntil: input >= 100 ? now + 1500 : previous.clipUntil };
}
