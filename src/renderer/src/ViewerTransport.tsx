import { ChevronDown, Gauge, Headphones, ListVideo, Maximize, Minimize, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { loudnessCurve } from "./loudness-curve";
import { restartThreshold } from "./play-queue";
import { useKeyframeScrub } from "./useKeyframeScrub";
import type { CSSProperties, RefObject } from "react";
import type { AudioTrack, Clip } from "../../shared/types";
import { DropdownSelect } from "./DropdownSelect";
import { formatTime } from "./format";
import { IconButton } from "./ui";
import { ViewerVolume } from "./ViewerVolume";
import { TrimHandles } from "./TrimHandles";
import { markShortcut } from "./keyboard-mode";
import type { SeekQueue } from "./seek-queue";
import { useSmoothValue } from "./useSmoothValue";
import type { TrimControls } from "./TrimHandles";
import type { TrimEdge } from "./trim-range";
export function ViewerTransport({
   time: initialTime,
   video,
   visible,
   duration,
   playing,
   volume,
   muted,
   tracks,
   track,
   tracksPending,
   speed,
   onSpeed,
   disabled,
   fullscreen,
   previousTitle,
   nextTitle,
   queueLabel,
   stripOpen,
   onStripOpen,
   autoAdvance,
   onAutoAdvance,
   onPrevious,
   onNext,
   loudness,
   streakAt,
   preview,
   scrubPreview,
   onSeek,
   onToggle,
   onVolume,
   onMute,
   onTrack,
   onFullscreen,
   trim,
   seeker,
   mediaKey,
}: {
   time: number;
   video: RefObject<HTMLVideoElement | null>;
   visible: boolean;
   duration: number;
   playing: boolean;
   volume: number;
   muted: boolean;
   tracks: Pick<AudioTrack, "index" | "title">[];
   track: number[];
   tracksPending: boolean;
   speed: number;
   onSpeed: (value: number) => void;
   disabled: boolean;
   fullscreen: boolean;
   previousTitle: string | undefined;
   nextTitle: string | undefined;
   queueLabel: string;
   stripOpen: boolean;
   onStripOpen: (open: boolean) => void;
   autoAdvance: boolean;
   onAutoAdvance: (value: boolean) => void;
   onPrevious: () => void;
   onNext: () => void;
   loudness: readonly number[] | undefined;
   /** Where the best run of kills starts, when one was recognized. */
   streakAt: number | undefined;
   preview: Pick<Clip, "id" | "thumbnail" | "width" | "height" | "frameRate">;
   /** False while the player shows footage the preview strip doesn't cover. */
   scrubPreview: boolean;
   onSeek: (value: number) => void;
   onToggle: () => void;
   onVolume: (value: number, restore: number) => void;
   onMute: () => void;
   onTrack: (value: number[]) => void;
   onFullscreen: () => void;
   trim: TrimControls | undefined;
   seeker: SeekQueue;
   mediaKey: string;
}) {
   // The playback clock updates only transport controls, so other UI does not redraw every frame.
   const [liveTime, setTime] = useState(initialTime);
   const [trimDrag, setTrimDrag] = useState<TrimEdge | "playhead" | null>(null);
   // Read from the range itself while an edge moves, or the playhead shows up a frame after the handle.
   const edgeTime = trim && (trimDrag === "start" || trimDrag === "end") ? trim.range[trimDrag] : undefined;
   const time = edgeTime ?? (disabled ? initialTime : liveTime);
   useEffect(() => {
      const media = video.current;
      if (!media || !visible || disabled) return;
      let frame = 0;
      const update = () => {
         // A swapped source reads 0 until its metadata loads, which would drag the playhead back and forth.
         if (media.readyState >= HTMLMediaElement.HAVE_METADATA) setTime(seeker.pendingTime() ?? media.currentTime);
      };
      const tick = () => {
         update();
         frame = requestAnimationFrame(tick);
      };
      update();
      media.addEventListener("timeupdate", update);
      media.addEventListener("seeked", update);
      if (playing) frame = requestAnimationFrame(tick);
      return () => {
         cancelAnimationFrame(frame);
         media.removeEventListener("timeupdate", update);
         media.removeEventListener("seeked", update);
      };
   }, [video, visible, playing, initialTime, disabled, seeker]);
   const seekTo = (value: number) => {
      const next = trim ? Math.min(trim.range.end, Math.max(trim.range.start, value)) : value;
      // Set the range during the input event, before the media element's async seek events.
      setTime(next);
      onSeek(next);
   };
   const curve = useMemo(() => (loudness ? loudnessCurve(loudness) : null), [loudness]);
   const [scrubbing, setScrubbing] = useState(false);
   useEffect(() => {
      if (!scrubbing) return;
      const release = () => setScrubbing(false);
      window.addEventListener("pointerup", release);
      window.addEventListener("pointercancel", release);
      return () => {
         window.removeEventListener("pointerup", release);
         window.removeEventListener("pointercancel", release);
      };
   }, [scrubbing]);
   const frameStep = 1 / (preview.frameRate && preview.frameRate > 0 ? preview.frameRate : 30);
   const arrival = useRef({ key: mediaKey, disabled, until: 0 });
   useLayoutEffect(() => {
      const previous = arrival.current;
      const arrived = previous.key !== mediaKey || (previous.disabled && !disabled);
      arrival.current = { key: mediaKey, disabled, until: arrived ? performance.now() + 600 : previous.until };
   }, [mediaKey, disabled]);
   // The press itself can land far from the playhead and glides there. Moves after it stick to the pointer.
   const pressed = useRef(false);
   const drawnTime = useSmoothValue(time, {
      settleMs: 45,
      jump: Math.max(frameStep * 1.5, 0.05),
      held: () => {
         if (disabled || performance.now() < arrival.current.until) return true;
         const glides = pressed.current;
         pressed.current = false;
         return !glides && (scrubbing || trimDrag !== null);
      },
      key: mediaKey,
   });
   const fraction = duration > 0 ? Math.min(1, Math.max(0, drawnTime / duration)) : 0;
   const scrub = useKeyframeScrub(preview, scrubPreview && visible && !disabled && duration > 0, { eager: true });
   const [bar, setBar] = useState(0);
   const gradient = useId();
   const previewSize =
      preview.height > preview.width
         ? { width: Math.round((150 * preview.width) / preview.height), height: 150 }
         : { width: 176, height: Math.round((176 * preview.height) / Math.max(1, preview.width)) };
   const previewLeft = Math.min(Math.max((scrub.position ?? 0) * bar, previewSize.width / 2), Math.max(previewSize.width / 2, bar - previewSize.width / 2));
   const previewCovered =
      !!trim &&
      scrub.position !== null &&
      duration > 0 &&
      Math.abs(previewLeft - (Math.min(trim.range.end, Math.max(trim.range.start, time)) / duration) * bar) < 30;
   const audioLabel = !tracks.length
      ? "None"
      : track.length === tracks.length
        ? "All"
        : track.length === 1
          ? String(tracks.findIndex((item) => item.index === track[0]) + 1)
          : `${track.length}/${tracks.length}`;
   return (
      <div className="player-controls">
         <label
            className="player-progress"
            style={
               {
                  "--played": `${fraction * 100}%`,
                  "--hovered": `${(scrub.position ?? 0) * 100}%`,
                  ...(trim && duration > 0
                     ? { "--trim-start": `${(trim.range.start / duration) * 100}%`, "--trim-end": `${(trim.range.end / duration) * 100}%` }
                     : {}),
               } as CSSProperties
            }
            data-hovering={scrub.position !== null || undefined}
            data-trimming={trim ? true : undefined}
            onPointerMove={(event) => {
               if (event.pointerType === "touch") return;
               const bounds = event.currentTarget.getBoundingClientRect();
               setBar(bounds.width);
               scrub.setPosition(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)));
            }}
            onPointerLeave={() => scrub.setPosition(null)}
         >
            {curve && (
               <span className="player-loudness" aria-hidden="true">
                  <svg viewBox="0 0 1000 100" preserveAspectRatio="none">
                     <defs>
                        <linearGradient id={`${gradient}-rest`} x1="0" y1="0" x2="0" y2="1">
                           <stop offset="0" stopColor="var(--loudness-rest)" stopOpacity="0.22" />
                           <stop offset="1" stopColor="var(--loudness-rest)" stopOpacity="0.03" />
                        </linearGradient>
                        <linearGradient id={`${gradient}-played`} x1="0" y1="0" x2="0" y2="1">
                           <stop offset="0" stopColor="var(--accent)" stopOpacity="0.34" />
                           <stop offset="1" stopColor="var(--accent)" stopOpacity="0.04" />
                        </linearGradient>
                     </defs>
                     <path d={curve.path} fill={`url(#${gradient}-rest)`} />
                     <path className="player-loudness-line" d={curve.line} />
                  </svg>
                  <svg className="played" viewBox="0 0 1000 100" preserveAspectRatio="none">
                     <path d={curve.path} fill={`url(#${gradient}-played)`} />
                     <path className="player-loudness-line" d={curve.line} />
                  </svg>
               </span>
            )}
            {scrub.position !== null && (
               <span
                  className="player-preview"
                  aria-hidden="true"
                  data-ready={scrub.shown || undefined}
                  style={{
                     left: `${previewLeft}px`,
                  }}
               >
                  <canvas ref={scrub.canvas} style={{ width: previewSize.width, height: previewSize.height }} />
                  <time className="tabular" data-covered={previewCovered || undefined}>
                     {formatTime(scrub.position * duration)}
                  </time>
               </span>
            )}
            <span className="player-progress-track" />
            <span className="player-progress-hover" />
            <span className="player-progress-fill" />
            {streakAt !== undefined && duration > 0 && streakAt <= duration && (
               <span className="player-streak" aria-hidden="true" style={{ left: `${(streakAt / duration) * 100}%` }} />
            )}
            <i aria-hidden="true" />
            {trim && (
               <>
                  <span className="player-trim-range" aria-hidden="true" />
                  <TrimHandles
                     {...trim}
                     duration={duration}
                     time={time}
                     shownTime={drawnTime}
                     onSeek={seekTo}
                     onDrag={(target) => {
                        pressed.current = target !== null;
                        setTrimDrag(target);
                     }}
                  />
               </>
            )}
            <input
               type="range"
               aria-label="Playback position"
               {...(trim ? { tabIndex: -1, "aria-hidden": true } : {})}
               min={0}
               max={duration || 1}
               step={0.01}
               value={Math.min(time, duration || 0)}
               disabled={disabled}
               onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  pressed.current = true;
                  setScrubbing(true);
               }}
               onChange={(event) => seekTo(Number(event.target.value))}
               onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey) return;
                  // Arrows after a click run the player's 5 second shortcuts; only tabbed focus steps the bar in seconds.
                  const arrows = { ArrowLeft: "seekBack", ArrowRight: "seekForward", ArrowUp: "volumeUp", ArrowDown: "volumeDown" } as const;
                  const shortcut = arrows[event.key as keyof typeof arrows];
                  if (shortcut && !document.documentElement.hasAttribute("data-keyboard")) {
                     event.preventDefault();
                     event.stopPropagation();
                     markShortcut(event.nativeEvent);
                     window.dispatchEvent(new CustomEvent("acroclip-shortcut", { detail: shortcut }));
                     return;
                  }
                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                     event.preventDefault();
                     event.stopPropagation();
                     seekTo(Math.min(duration, Math.max(0, time + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 5 : 1))));
                  }
               }}
            />
         </label>
         <div className="player-control-row">
            <span className="player-time tabular">
               <time>{formatTime(time)}</time>
               <span>/</span>
               <time>{formatTime(duration)}</time>
               {queueLabel &&
                  (fullscreen ? (
                     <span className="player-queue truncate">{queueLabel}</span>
                  ) : (
                     <button
                        className="player-queue"
                        aria-expanded={stripOpen}
                        data-tooltip={stripOpen ? "Hide next up" : "Show next up"}
                        onClick={() => onStripOpen(!stripOpen)}
                     >
                        <span className="truncate">{queueLabel}</span>
                        <ChevronDown size={14} aria-hidden="true" />
                     </button>
                  ))}
            </span>
            <div className="player-playback">
               <IconButton label={time > restartThreshold || !previousTitle ? "Restart" : "Previous"} disabled={disabled} onClick={onPrevious}>
                  <SkipBack size={15} fill="currentColor" />
               </IconButton>
               <IconButton
                  label={playing ? "Pause" : "Play"}
                  disabled={disabled}
                  className="player-play-button"
                  data-playing={playing || undefined}
                  onClick={onToggle}
               >
                  {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
               </IconButton>
               <IconButton label="Next" disabled={!nextTitle} onClick={onNext}>
                  <SkipForward size={15} fill="currentColor" />
               </IconButton>
            </div>
            <div className="player-options">
               <IconButton label="Autoplay" aria-pressed={autoAdvance} onClick={() => onAutoAdvance(!autoAdvance)}>
                  <ListVideo size={16} />
               </IconButton>
               <DropdownSelect
                  label="Playback speed"
                  menuWidth={112}
                  iconOnly
                  triggerContent={
                     <>
                        <Gauge size={16} />
                        {speed}
                        {"\u00d7"}
                     </>
                  }
                  placement="up"
                  options={[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2].map((value) => ({ value: String(value), label: `${value}\u00d7` }))}
                  value={String(speed)}
                  disabled={disabled}
                  onChange={(value) => onSpeed(Number(value))}
               />
               <DropdownSelect
                  label="Audio tracks"
                  iconOnly
                  placement="up"
                  options={tracks.map((item, index) => ({ value: String(item.index), label: item.title || `Track ${index + 1}` }))}
                  value={track.map(String)}
                  multiple
                  soloClick
                  required
                  disabled={tracks.length <= 1}
                  onChange={(values) => onTrack(values.map(Number))}
                  triggerContent={
                     <>
                        <Headphones size={14} aria-busy={tracksPending || undefined} />
                        {audioLabel}
                     </>
                  }
               />
               <ViewerVolume volume={volume} muted={muted} onVolume={onVolume} onMute={onMute} disabled={disabled} />
               <hr />
               <IconButton label={fullscreen ? "Exit fullscreen" : "Fullscreen"} disabled={disabled} onClick={onFullscreen}>
                  {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
               </IconButton>
            </div>
         </div>
      </div>
   );
}
