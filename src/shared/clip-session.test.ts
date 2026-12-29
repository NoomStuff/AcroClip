import { expect, it } from "vitest";
import { latestSession } from "./clip-session";
import type { Clip } from "./types";

const hour = 3_600_000;
const clips = (...hours: number[]) => hours.map((at) => ({ id: `${at}h`, createdAt: at * hour }) as Clip);

it("keeps the clips since the last long break, newest first", () => {
   expect(latestSession(clips(1, 20, 24, 22, 10)).map((clip) => clip.id)).toEqual(["24h", "22h", "20h"]);
   expect(latestSession(clips(5)).map((clip) => clip.id)).toEqual(["5h"]);
   expect(latestSession([])).toEqual([]);
});
