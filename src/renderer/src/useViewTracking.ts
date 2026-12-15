import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { api } from "./desktop";
import type { JustWatched } from "./Library";
import { startWatch, watchEvent } from "./view-stats";
import type { WatchSession } from "./view-stats";

/**
 * Records how a shown clip is watched, marks it viewed and tells the library where playback stopped.
 * A clip counts as viewed once it is on screen, which keeps a later save from merging it away.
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
         const event = watch.current && watchEvent(watch.current);
         watch.current = null;
         if (event) void api.recordView(event).catch(() => undefined);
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
