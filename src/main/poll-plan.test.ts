import { describe, expect, it } from "vitest";
import { POLL_TICK_MS, pollDue, type PollJob, type PollState } from "./poll-plan";

const flags = ["background", "fastStatus", "capturing", "searching", "following", "pendingAudio"] as const;
/** Every combination of states, including ones the app can't reach, so no rule is missed. */
const everyState: PollState[] = Array.from({ length: 2 ** flags.length }, (_, bits) => {
   const state = {} as Record<(typeof flags)[number], boolean>;
   flags.forEach((flag, index) => (state[flag] = (bits & (1 << index)) !== 0));
   return state;
});
const ticksPerMinute = 60_000 / POLL_TICK_MS;
/** Ticks in one simulated minute on which `job` runs. */
const ticksOf = (job: PollJob, state: PollState) => {
   const ticks: number[] = [];
   for (let tick = 0; tick < ticksPerMinute; tick++) if (pollDue(tick, state).includes(job)) ticks.push(tick);
   return ticks;
};

describe("poll plan", () => {
   it("samples the game in a desktop capture every five seconds, inside the 12 s gap the watch tolerates", () => {
      for (const state of everyState.filter((item) => item.capturing)) {
         const ticks = ticksOf("desktopGame", state);
         expect(ticks.length).toBe(12);
         for (let index = 1; index < ticks.length; index++) expect((ticks[index]! - ticks[index - 1]!) * POLL_TICK_MS).toBe(5000);
      }
   });
});
