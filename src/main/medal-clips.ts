import type { StoredClip } from "./collection-metadata";

const medalName = /^MedalTV(.*?)(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([01]\d|2[0-3])([0-5]\d)([0-5]\d)(\d{3})?(?!\d)/;
/** What Medal leaves of a game's name in a file name. */
const letters = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const spaced = (name: string) => name.replace(/(?<=\p{Ll})(?=[\p{Lu}\p{N}])|(?<=\p{N})(?=\p{L})|(?<=\p{Lu})(?=\p{Lu}\p{Ll}|\p{N})/gu, " ");

/** Full game names by the letters a Medal file name has of them. Of two spellings the last one wins. */
export const gameNames = (names: readonly string[]): Map<string, string> => new Map(names.map((name) => [letters(name), name]));

/**
 * The game and time in a Medal file name, like "MedalTVCounterStrike220260806174200123". Medal writes neither in the
 * video, and copying a library to another drive resets its file dates.
 */
export function medalClip(
   fileName: string,
   games: () => ReadonlyMap<string, string>
): (Pick<StoredClip, "createdAt" | "recorder"> & Partial<Pick<StoredClip, "source">>) | undefined {
   const match = medalName.exec(fileName);
   if (!match) return undefined;
   const game = match[1]!;
   const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, millisecond = 0] = match.slice(2).map((part) => Number(part ?? 0));
   const clip = { createdAt: new Date(year, month - 1, day, hour, minute, second, millisecond).getTime(), recorder: "Medal" } as const;
   if (!game) return clip;
   return { ...clip, source: game === "ScreenRecording" ? "Desktop" : (games().get(letters(game)) ?? spaced(game)) };
}
