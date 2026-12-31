// One 250 ms clock drives every job, so their ticks cannot drift into each other.
// Status reports and app listings never share a tick, and listing jobs share one so a listing serves them all.
export const POLL_TICK_MS = 250;

export interface PollState {
   background: boolean;
   fastStatus: boolean;
   capturing: boolean;
   searching: boolean;
   following: boolean;
   pendingAudio: boolean;
   /** Someone can see the replay memory fill up. */
   fillShown: boolean;
}

export type PollJob = "status" | "followGame" | "pendingAudio" | "desktopGame";

function pollEvery(job: PollJob, state: PollState): number | null {
   switch (job) {
      case "status":
         return state.fastStatus ? 1 : state.background && !state.fillShown ? 8 : 4;
      case "followGame":
         if (!state.capturing || !state.following) return null;
         // A newly opened game is footage at risk, so search stays at 1 s even while a game is in front.
         return state.searching || !state.background ? 4 : 8;
      case "pendingAudio":
         return state.capturing && state.pendingAudio ? 4 : null;
      case "desktopGame":
         // A steady 5 s keeps the samples comparable.
         return state.capturing ? 20 : null;
   }
}

const LISTING_TICK = 2;
const usesListing: Record<PollJob, boolean> = { status: false, followGame: true, pendingAudio: true, desktopGame: true };
const pollJobs: readonly PollJob[] = ["status", "followGame", "pendingAudio", "desktopGame"];

export function pollDue(tick: number, state: PollState): PollJob[] {
   return pollJobs.filter((job) => {
      const every = pollEvery(job, state);
      if (every === null) return false;
      if (usesListing[job]) return tick % every === LISTING_TICK % every;
      if (every === 1) return tick % 4 !== LISTING_TICK;
      return tick % every === 0;
   });
}
