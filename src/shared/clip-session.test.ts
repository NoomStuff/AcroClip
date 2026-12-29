import { expect, it } from "vitest";
import { clipSessions, sessionClips } from "./clip-session";
import type { Clip } from "./types";

const hour = 3_600_000;
const clip = (at: number, session?: number) =>
   ({ id: `${at}h`, createdAt: at * hour, ...(session === undefined ? {} : { capture: { mode: "auto", session } }) }) as Clip;
const names = (clips: readonly Clip[]) => clips.map(({ id }) => id);

it("groups clips by recording session, however far apart they are", () => {
   expect(clipSessions([clip(9, 1), clip(1, 1), clip(9.5, 2), clip(10, 2)]).map(names)).toEqual([
      ["1h", "9h"],
      ["9.5h", "10h"],
   ]);
});
it("keeps sessions apart that overlap because two games took turns", () => {
   const clips = [clip(1, 1), clip(2, 2), clip(3, 1), clip(3.5), clip(4, 2)];
   expect(clipSessions(clips).map(names)).toEqual([
      ["1h", "3h", "3.5h"],
      ["2h", "4h"],
   ]);
   expect(names(sessionClips(clips, 1, 4 * hour))).toEqual(["3.5h", "3h", "1h"]);
   expect(names(sessionClips(clips, undefined, 4 * hour))).toEqual(["4h", "2h"]);
});
it("falls back to breaks of six hours for clips that don't know their session", () => {
   expect(clipSessions([clip(1), clip(6), clip(13), clip(15, 3), clip(16), clip(17, 4)]).map(names)).toEqual([["1h", "6h"], ["13h", "15h", "16h"], ["17h"]]);
});
it("shows only the running session while recording, and the latest one otherwise", () => {
   const clips = [clip(1, 1), clip(2, 1), clip(3, 2), clip(4, 2)];
   expect(names(sessionClips(clips, 2, 20 * hour))).toEqual(["4h", "3h"]);
   expect(names(sessionClips(clips, 3, 5 * hour))).toEqual([]);
   expect(names(sessionClips(clips, undefined, 90 * hour))).toEqual(["4h", "3h"]);
   expect(sessionClips([], 3, hour)).toEqual([]);
});
it("counts recent clips that don't know their session as part of the running one", () => {
   expect(names(sessionClips([clip(1), clip(2)], 9, 7 * hour))).toEqual(["2h", "1h"]);
   expect(names(sessionClips([clip(1), clip(2)], 9, 9 * hour))).toEqual([]);
});
