import { useEffect, useRef, useState } from "react";
import type { Clip } from "../../../shared/types";
import { api } from "../desktop";
import { previewRange } from "./preview-range";

/** Quick scrolling has to rest this long before a clip opens its file. */
const settleMs = 180;

/** A preview starts at most this much earlier than planned to begin on a keyframe, in seconds. */
const longestLead = 3;

/** It stands still while its card moves away, then makes room for the thumbnail. Matches Overlay.css. */
export const previewLeaveMs = 500;

const nothing = () => undefined;

interface Stage {
   video: HTMLVideoElement;
   picture: HTMLCanvasElement;
   lastFrame: HTMLCanvasElement;
}

/** Loops the best part of a video on a canvas, starting at `from` when that's in there, until the returned function closes the file. */
function loop(
   { video, picture, lastFrame }: Stage,
   url: string,
   levels: readonly number[],
   keyframe: number | null,
   from: number | undefined,
   onFrame: () => void
): () => void {
   const listeners = new AbortController();
   const { signal } = listeners;
   let range = { start: 0, end: Infinity };
   let watching = 0;
   let drawing = 0;
   let found = false;
   // The last frame fades out over the first ones, so the loop has no hard cut.
   const rewind = (to = range.start) => {
      lastFrame.width = picture.width;
      lastFrame.height = picture.height;
      lastFrame.getContext("2d")?.drawImage(picture, 0, 0);
      lastFrame.dataset["holding"] = "";
      video.currentTime = to;
   };
   const watch = () => {
      if (found && !video.seeking && (video.ended || video.currentTime >= range.end)) rewind();
      watching = requestAnimationFrame(watch);
   };
   // The compositor shrinks a video without smoothing, which makes it shimmer as the card moves or zooms. A canvas of the card's size doesn't.
   const draw = () => {
      drawing = video.requestVideoFrameCallback(draw);
      if (!found || video.seeking) return;
      picture.getContext("2d")?.drawImage(video, 0, 0, picture.width, picture.height);
      delete lastFrame.dataset["holding"];
      onFrame();
   };
   video.addEventListener(
      "loadedmetadata",
      () => {
         range = previewRange(video.duration, levels);
         // Anywhere else, everything since the keyframe has to be decoded before the first frame shows.
         if (keyframe !== null && keyframe <= range.start && range.start - keyframe < longestLead) range.start = keyframe + 0.005;
         rewind(from !== undefined && from > range.start && from < range.end ? from : undefined);
         const [across, down] = [picture.offsetWidth / video.videoWidth, picture.offsetHeight / video.videoHeight];
         const fit = getComputedStyle(picture).objectFit === "contain" ? Math.min(across, down) : Math.max(across, down);
         const size = Math.min(1, fit * devicePixelRatio);
         picture.width = Math.round(video.videoWidth * size);
         picture.height = Math.round(video.videoHeight * size);
         const context = picture.getContext("2d");
         if (context) context.imageSmoothingQuality = "medium";
      },
      { signal }
   );
   video.addEventListener(
      "seeked",
      () => {
         found = true;
         void video.play().catch(nothing);
      },
      { signal }
   );
   watching = requestAnimationFrame(watch);
   drawing = video.requestVideoFrameCallback(draw);
   video.src = url;
   return () => {
      listeners.abort();
      cancelAnimationFrame(watching);
      video.cancelVideoFrameCallback(drawing);
      // An element that's only paused keeps its decoder and file until it's collected.
      video.removeAttribute("src");
      video.load();
   };
}

/** The best part of a clip, silent and on repeat. Its thumbnail stays when it can't play. */
export function ClipPreview({ clip, leaving, hurried }: { clip: Clip; leaving: boolean; hurried: boolean }) {
   const video = useRef<HTMLVideoElement>(null);
   const picture = useRef<HTMLCanvasElement>(null);
   const lastFrame = useRef<HTMLCanvasElement>(null);
   const path = clip.originalMissing ? clip.shareables.at(-1)?.path : clip.path;
   const { duration } = clip;
   // A renamed clip is another file, which goes on from here.
   const at = useRef<number>(undefined);
   const [playing, setPlaying] = useState(false);
   useEffect(() => {
      if (!path || leaving) return;
      let current = true;
      let close: () => void = nothing;
      const start = async () => {
         const levels = await api.loudness(path, true).catch(() => []);
         const [url, keyframe] = await Promise.all([api.playback(path), api.keyframe(path, previewRange(duration, levels).start).catch(() => null)]);
         if (!current || !url || !video.current || !picture.current || !lastFrame.current) return;
         close = loop({ video: video.current, picture: picture.current, lastFrame: lastFrame.current }, url, levels, keyframe, at.current, () => {
            at.current = video.current?.currentTime;
            setPlaying(true);
         });
      };
      const timer = setTimeout(() => void start().catch(nothing), hurried ? settleMs : 0);
      return () => {
         current = false;
         clearTimeout(timer);
         close();
      };
   }, [path, duration, hurried, leaving]);
   return (
      <span className="overlay-preview" data-playing={(playing && !leaving) || undefined} data-leaving={(playing && leaving) || undefined}>
         <video ref={video} muted playsInline preload="metadata" />
         <canvas ref={picture} />
         <canvas ref={lastFrame} />
      </span>
   );
}
