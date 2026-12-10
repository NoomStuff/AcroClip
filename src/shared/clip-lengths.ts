import type { Preferences } from "./types";

export interface ClipLength {
   seconds: number;
   shortcut: string;
}
type LengthPreferences = Pick<Preferences, "clipSeconds" | "shortcut" | "extraClips">;
export const maxClipLengths = 4;
export function clipLengths(preferences: LengthPreferences): ClipLength[] {
   return [{ seconds: preferences.clipSeconds, shortcut: preferences.shortcut }, ...preferences.extraClips];
}
export function withClipLengths<T extends LengthPreferences>(preferences: T, lengths: readonly ClipLength[]): T {
   const [main, ...extra] = lengths;
   return { ...preferences, clipSeconds: main!.seconds, shortcut: main!.shortcut, extraClips: extra };
}
export function clipArgument(argv: readonly string[]): { seconds?: number } | null {
   const argument = argv.find((value) => value === "--clip" || value.startsWith("--clip="));
   if (!argument) return null;
   const match = /^--clip=(?:(\d+):)?(\d+)$/.exec(argument);
   const seconds = match ? Number(match[1] ?? 0) * 60 + Number(match[2]) : 0;
   return seconds >= 5 ? { seconds } : {};
}
export function nextClipLength(lengths: readonly ClipLength[]): ClipLength {
   return { seconds: Math.max(5, Math.round(lengths[0]!.seconds / 10) * 5), shortcut: "" };
}
