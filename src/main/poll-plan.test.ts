import { describe, expect, it } from "vitest";
import { POLL_TICK_MS, pollDue, type PollJob, type PollState } from "./poll-plan";

const flags = ["background", "fastStatus", "capturing", "searching", "following", "pendingAudio", "fillShown"] as const;
const everyState: PollState[] = Array.from({ length: 2 ** flags.length }, (_, bits) => {
   const state = {} as Record<(typeof flags)[number], boolean>;
   flags.forEach((flag, index) => (state[flag] = (bits & (1 << index)) !== 0));
   return state;
});
const ticksPerMinute = 60_000 / POLL_TICK_MS;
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

   it("reads the replay memory every second while someone sees it fill in the background, and every two once it's full", () => {
      const filling: PollState = {
         background: true,
         fastStatus: false,
         capturing: true,
         searching: false,
         following: false,
         pendingAudio: false,
         fillShown: true,
      };
      expect(ticksOf("status", filling)).toHaveLength(60);
      expect(ticksOf("status", { ...filling, fillShown: false })).toHaveLength(30);
   });
});
