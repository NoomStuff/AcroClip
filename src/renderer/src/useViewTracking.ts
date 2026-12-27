import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { api } from "./desktop";
import type { JustWatched } from "./Library";
import { startWatch, takeWatched, watchTick } from "./view-stats";
import type { WatchSession } from "./view-stats";

// A view reaches the log in parts, so quitting mid-clip loses seconds instead of the whole view. Stats join them again.
const reportSeconds = 30;

export function reportWatched(session: WatchSession): void {
   const event = takeWatched(session);
   if (event) void api.recordView(event).catch(() => undefined);
}

export function trackWatched(session: WatchSession, time: number): void {
   watchTick(session, time);
   if (session.seconds >= reportSeconds) reportWatched(session);
}

/**
 * Records how a shown clip is watched, marks it opened and tells the library where playback stopped.
 * A clip counts as opened once it is on screen, which keeps a later save from merging it away.
 */
export function useViewTracking(
   visible: boolean,
   clipId: string | undefined,
   duration: number,
   video: RefObject<HTMLVideoElement | null>,
   left: (watched: JustWatched) => void
): RefObject<WatchSession | null> {
   const watch = useRef<WatchSession | null>(null);
   useEffect(() => {
      if (!visible || !clipId) return;
      const finish = () => {
         if (watch.current) reportWatched(watch.current);
         watch.current = null;
      };
      watch.current = startWatch(clipId, duration);
      const hidden = () => {
         if (document.visibilityState !== "hidden") return;
         finish();
         watch.current = startWatch(clipId, duration);
      };
      document.addEventListener("visibilitychange", hidden);
      return () => {
         document.removeEventListener("visibilitychange", hidden);
         finish();
      };
   }, [visible, clipId, duration]);
   // Read when the player is left, since the video element can mount after this clip starts showing.
   const playedFraction = useCallback(() => {
      const media = video.current;
      return media && media.duration > 0 ? Math.min(1, media.currentTime / media.duration) : 0;
   }, [video]);
   useEffect(() => {
      if (!visible || !clipId) return;
      return () => left({ clipId, position: playedFraction() });
   }, [visible, clipId, left, playedFraction]);
   useEffect(() => {
      if (!visible || !clipId) return;
      const viewed = () => {
         if (document.visibilityState === "visible") void api.clipViewed(clipId).catch(() => undefined);
      };
      viewed();
      document.addEventListener("visibilitychange", viewed);
      return () => document.removeEventListener("visibilitychange", viewed);
   }, [visible, clipId]);
   return watch;
}
