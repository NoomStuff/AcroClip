import { watchedBuckets } from "../../shared/stats";
import type { ViewEvent } from "../../shared/stats-log";

export interface WatchSession {
   clipId: string;
   duration: number;
   seconds: number;
   watched: number[];
   last: number | null;
   bucket: number;
   completed: boolean;
   /** Playback was started at a picked moment, which says nothing about where people replay on their own. */
   guided: boolean;
}

export function startWatch(clipId: string, duration: number): WatchSession {
   return { clipId, duration, seconds: 0, watched: Array<number>(watchedBuckets).fill(0), last: null, bucket: -1, completed: false, guided: false };
}

const bucketAt = (session: WatchSession, time: number) => Math.min(watchedBuckets - 1, Math.max(0, Math.floor((time / session.duration) * watchedBuckets)));

// Only steady forward progress counts as watching, so time skipped by a seek is not credited.
export function watchTick(session: WatchSession, time: number): void {
   if (!(session.duration > 0) || !Number.isFinite(time)) return;
   const bucket = bucketAt(session, time);
   const delta = session.last === null ? Number.NaN : time - session.last;
   const mark = (index: number) => (session.watched[index] = Math.min(255, session.watched[index]! + 1));
   if (delta > 0 && delta < 2) {
      session.seconds += delta;
      // At high speed one tick can cross several slices; each one was played.
      for (let index = session.bucket + 1; index <= bucket; index++) mark(index);
      if (time >= session.duration * 0.95) session.completed = true;
      session.bucket = Math.max(session.bucket, bucket);
   } else if (delta !== 0) {
      mark(bucket);
      session.bucket = bucket;
   }
   session.last = time;
}

export function watchSeek(session: WatchSession): void {
   session.last = null;
   session.bucket = -1;
}

/** Takes what was watched since the last call. The session goes on from the same moment. */
export function takeWatched(session: WatchSession): ViewEvent | null {
   if (!session.seconds || session.seconds < Math.min(1, session.duration / 2)) return null;
   const event: ViewEvent = {
      type: "view",
      clipId: session.clipId,
      seconds: Math.round(session.seconds * 10) / 10,
      duration: Math.round(session.duration * 10) / 10,
      watched: session.guided ? session.watched.map(() => 0) : session.watched,
      completed: session.completed,
   };
   Object.assign(session, { seconds: 0, watched: session.watched.map(() => 0), completed: false });
   return event;
}
