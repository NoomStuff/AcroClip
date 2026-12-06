import { shareableTargetAllowed } from "../../shared/shareable-target";
import { useDirectionalContent } from "./useDirectionalContent";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
   Check,
   ChevronDown,
   Copy,
   CopyPlus,
   FastForward,
   FileWarning,
   Film,
   FolderOpen,
   LoaderCircle,
   MoreHorizontal,
   Pause,
   Play,
   Rewind,
   Save,
   Scissors,
   Share2,
   Volume1,
   Volume2,
   VolumeX,
   X,
} from "lucide-react";
import { dailyLine, emptyTitles } from "./empty-flavor";
import type { ReactNode, RefObject, WheelEvent } from "react";
import type { AppState, Category, Clip, SavingClip } from "../../shared/types";
import { api, describeError, fileDragProps, reportFeedback } from "./desktop";
import { clipFiles, copiedMessage } from "./clip-files";
import { Button, Empty, HeaderActions, IconButton, Menu, NumberInput, Segmented, Select } from "./ui";
import type { ContextMenuRequest } from "./ui";
import { formatSize, formatTime } from "./format";
import type { Run } from "./desktop";
import { DropdownSelect } from "./DropdownSelect";
import { Popover } from "./Popover";
import { ApplicationIcon } from "./ApplicationIcon";
import { ViewerTransport } from "./ViewerTransport";
import { PaneDivider, usePaneSize } from "./layout";
import type { Ask } from "./Dialog";
import { ClipActions } from "./ClipActions";
import { CategoryEditor, CategoryMark } from "./CategoryEditor";
import { categoryStyle } from "./category-color";
import { TagArrival, useNewTags } from "./tag-arrival";
import type { JustWatched } from "./Library";
import { usePlaybackFade } from "./usePlaybackFade";
import { mediaAudioTracks, nativeAudioTracks, selectAudioTracks } from "./audio-tracks";
import { restartThreshold } from "./play-queue";
import type { QueuePosition } from "./play-queue";
import { startWatch, watchEvent, watchSeek, watchTick } from "./view-stats";
import type { WatchSession } from "./view-stats";
import { lastKeptTime, trims } from "./trim-range";
import { SeekQueue } from "./seek-queue";
import { loadOpenWith } from "./open-with";
import { useKeyframeScrub } from "./useKeyframeScrub";
import type { TrimEdge, TrimRange } from "./trim-range";

/** A request to play a clip from a moment. `at` tells repeated requests apart. */
export interface StartRequest {
   clipId: string;
   time: number;
   play: boolean;
   at: number;
}

/** How long a press on the video waits before it counts as holding, which plays at double speed. */
const holdMs = 350;
/** Skips this close together add up in one indicator, like +10s for two presses. */
const skipStreakMs = 800;
/** Wheel travel per 5% volume step: one notch of a mouse wheel. */
const wheelStep = 100;

const autoAdvanceKey = "acroclip.player.autoAdvance";
function readAutoAdvance(): boolean {
   try {
      return localStorage.getItem(autoAdvanceKey) === "true";
   } catch {
      return false;
   }
}

export function Viewer({
   state,
   clip,
   saving,
   queue,
   autoplay,
   stepClip,
   visible,
   run,
   ask,
   trimRequest,
   startRequest,
   showClip,
   left,
   openLibrary,
}: {
   state: Pick<AppState, "applicationIcons" | "jobs" | "preferences" | "categories">;
   clip: Clip | undefined;
   /** A clip opened while it was still saving, shown until it lands. */
   saving: { saving: SavingClip; lost: boolean } | null;
   queue: QueuePosition | null;
   autoplay: boolean;
   stepClip: (clip: Clip, play: boolean) => void;
   visible: boolean;
   run: Run;
   ask: Ask;
   // Asks the player to start trimming this clip, such as from a library card's menu.
   trimRequest: { clipId: string; at: number } | null;
   // Asks the player to play this clip from a moment, such as Play (0:42) in a library card's menu.
   startRequest: StartRequest | null;
   // Shows another clip in the player, such as a trimmed copy just saved, optionally from a moment.
   showClip: (id: string, start?: { time: number; play: boolean }) => void;
   // Told which clip was showing, and how far into it, whenever the player stops showing it.
   left: (watched: JustWatched) => void;
   /** Called once the open clip itself is deleted, since there's nothing left here to play. */
   openLibrary: () => void;
}) {
   const layout = useRef<HTMLDivElement>(null);
   const sidebar = usePaneSize(layout, { key: "viewer.sidebar", initial: 300, min: 230, max: 420, reserve: 440, axis: "x" });
   const [contextMenu, setContextMenu] = useState<ContextMenuRequest | null>(null);
   useEffect(() => setContextMenu(null), [visible, clip?.id]);
   const [selectedVersion, setVersion] = useState<"original" | "shareable">("original");
   const version = clip?.originalMissing ? "shareable" : selectedVersion;
   const versionContent = useRef<HTMLDivElement>(null);
   const versionActions = useRef<HTMLDivElement>(null);
   useDirectionalContent(versionContent, version, version === "original" ? 0 : 1, visible, clip?.id ?? "");
   useDirectionalContent(versionActions, version, version === "original" ? 0 : 1, visible, clip?.id ?? "");
   const [shareId, setShareId] = useState("");
   const [url, setUrl] = useState("");
   // The clip that asked for a new tag, which gets it once it exists.
   const [creatingTagFor, setCreatingTagFor] = useState<string | null>(null);
   const [urlOwner, setUrlOwner] = useState("");
   const [urlGeneration, setUrlGeneration] = useState(0);
   const [loading, setLoading] = useState(false);
   const [playing, setPlaying] = useState(false);
   const [time, setTime] = useState(0);
   const [duration, setDuration] = useState(0);
   const [volume, setVolume] = useState(1);
   const [muted, setMuted] = useState(false);
   const toggleMute = useCallback(() => setMuted((current) => !current), []);
   const [fullscreen, setFullscreen] = useState(false);
   const [controlsShown, setControlsShown] = useState(true);
   const controlsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
   const [track, setTrack] = useState<number[] | undefined>(undefined);
   // The tracks the loaded file plays: undefined for a file that holds every track, which the
   // element switches between itself, or the selection a prepared copy carries as one mix.
   const [loadedTracks, setLoadedTracks] = useState<number[] | undefined>(undefined);
   // A different mix is being prepared while the current file keeps playing.
   const [mixing, setMixing] = useState(false);
   // What the listener hears right now, so a mix that fails can put the picker back.
   const audible = useRef<number[] | undefined>(undefined);
   const [speed, setSpeed] = useState(1);
   // A new clip starts from nothing in the same render that shows it. Reset in an effect, the previous
   // clip's position showed against the new clip's length for a frame.
   const [shownClip, setShownClip] = useState(clip?.id);
   if (shownClip !== clip?.id) {
      setShownClip(clip?.id);
      setTime(0);
      setDuration(0);
      if (clip && visible) setLoading(true);
   }
   // The part to keep while trimming, and whether saving makes a copy or replaces the clip.
   const [trim, setTrim] = useState<TrimRange | null>(null);
   const [trimMode, setTrimMode] = useState<"copy" | "replace">("copy");
   const trimRef = useRef(trim);
   useLayoutEffect(() => {
      trimRef.current = trim;
   }, [trim]);
   // A trim that replaced the file keeps its path, so the player reloads it by revision.
   const [revision, setRevision] = useState(0);
   const [target, setTarget] = useState(state.preferences.shareSizeMB);
   const [override, setOverride] = useState(false);
   const createRow = useRef<HTMLDivElement>(null);
   const [mediaError, setMediaError] = useState("");
   const video = useRef<HTMLVideoElement>(null);
   // Seeks from the player's controls wait for the previous one to show, so dragging never freezes the picture.
   const [seeker] = useState(() => new SeekQueue());
   const player = useRef<HTMLDivElement>(null);
   const stage = useRef<HTMLDivElement>(null);
   const frame = useRef<HTMLDivElement>(null);
   const sidebarContent = useRef<HTMLDivElement>(null);
   const seek = useRef(0);
   const switching = useRef(false);
   const currentUrl = useRef("");
   const resume = useRef(false);
   const previousClip = useRef<string | undefined>(undefined);
   const autoplayRef = useRef(autoplay);
   useLayoutEffect(() => {
      autoplayRef.current = autoplay;
   }, [autoplay]);
   const [autoAdvance, setAutoAdvance] = useState(readAutoAdvance);
   const changeAutoAdvance = useCallback((value: boolean) => {
      setAutoAdvance(value);
      try {
         localStorage.setItem(autoAdvanceKey, String(value));
      } catch {
         /* The toggle still works for this session. */
      }
   }, []);
   // Playback stopped by reaching the end, not by a pause. Moving the playhead from there plays again, like a video site.
   const reachedEnd = useRef(false);
   // Which way the queue last stepped, so the next clip slides in from that side. Zero for a clip opened directly.
   const stepDirection = useRef<-1 | 0 | 1>(0);
   // Previous restarts a clip that has been playing for a moment, like a music player.
   // While trimming, the queue stays put: previous restarts at the start handle and next does nothing.
   const stepBack = useCallback(() => {
      const media = video.current;
      const range = trimRef.current;
      if (media && (range || media.currentTime > restartThreshold || !queue?.previous)) {
         const start = range?.start ?? 0;
         seeker.seek(start);
         seek.current = start;
         setTime(start);
         // Restarting a clip that played to its end plays it again.
         if (reachedEnd.current && media.paused) {
            reachedEnd.current = false;
            void media.play().catch(() => undefined);
         }
         return;
      }
      if (queue?.previous) {
         stepDirection.current = -1;
         stepClip(queue.previous, !!media && !media.paused);
      }
   }, [queue?.previous, stepClip, seeker]);
   const stepForward = useCallback(() => {
      if (!queue?.next || trimRef.current) return;
      stepDirection.current = 1;
      stepClip(queue.next, !!video.current && !video.current.paused);
   }, [queue?.next, stepClip]);
   const trimming = !!trim;
   // Media keys step through the queue too, while this player has the media session.
   useEffect(() => {
      if (!visible || !("mediaSession" in navigator)) return;
      const session = navigator.mediaSession;
      session.setActionHandler("previoustrack", stepBack);
      session.setActionHandler("nexttrack", queue?.next && !trimming ? stepForward : null);
      return () => {
         session.setActionHandler("previoustrack", null);
         session.setActionHandler("nexttrack", null);
      };
   }, [visible, stepBack, stepForward, queue?.next, trimming]);
   // One watch session per clip while the player shows it, recorded when it ends.
   const watch = useRef<WatchSession | null>(null);
   const watchedClip = clip?.id;
   const watchedDuration = clip?.duration ?? 0;
   useEffect(() => {
      if (!visible || !watchedClip) return;
      const finish = () => {
         const event = watch.current && watchEvent(watch.current);
         watch.current = null;
         if (event) void api.recordView(event).catch(() => undefined);
      };
      watch.current = startWatch(watchedClip, watchedDuration);
      const hidden = () => {
         if (document.visibilityState !== "hidden") return;
         finish();
         watch.current = startWatch(watchedClip, watchedDuration);
      };
      document.addEventListener("visibilitychange", hidden);
      return () => {
         document.removeEventListener("visibilitychange", hidden);
         finish();
      };
   }, [visible, watchedClip, watchedDuration]);
   // Read when the player is left, since the video element can mount after this clip starts showing.
   const playedFraction = useCallback(() => {
      const media = video.current;
      return media && media.duration > 0 ? Math.min(1, media.currentTime / media.duration) : 0;
   }, []);
   useEffect(() => {
      if (!visible || !watchedClip) return;
      return () => left({ clipId: watchedClip, position: playedFraction() });
   }, [visible, watchedClip, left, playedFraction]);
   const shareable = clip?.shareables.find((item) => item.id === shareId) ?? clip?.shareables.at(-1);
   const path = version === "shareable" ? shareable?.path : clip?.path;
   // Files the player failed to decode, and files whose audio tracks it can't toggle. Both
   // fall back to copies the main process prepares, once per file for this session.
   const [compatiblePaths, setCompatiblePaths] = useState<ReadonlySet<string>>(() => new Set());
   const [trackCopyPaths, setTrackCopyPaths] = useState<ReadonlySet<string>>(() => new Set());
   const compatible = !!path && compatiblePaths.has(path);
   const nativeTrackSelection = nativeAudioTracks && !!path && !trackCopyPaths.has(path);
   // Chromium plays one audio track at a time and switches it in place. A mix of several
   // tracks plays from a prepared copy, requested once the selection settles, so adding tracks
   // one by one doesn't start conversions that are immediately replaced. Until the copy is
   // ready, the current file keeps playing with the first chosen track.
   const mixTracks = version === "original" && track && (track.length > 1 || !nativeTrackSelection) ? track : undefined;
   const [settledMix, setSettledMix] = useState<number[] | undefined>(undefined);
   useEffect(() => {
      if (!mixTracks) {
         setSettledMix(undefined);
         return;
      }
      const timer = setTimeout(() => setSettledMix(mixTracks), 350);
      return () => clearTimeout(timer);
   }, [mixTracks]);
   // While a new mix settles, the previous one stays requested, so the file playing doesn't change twice.
   const requestedTrack = mixTracks ? settledMix : undefined;
   const mixSettling = !!mixTracks && settledMix !== mixTracks;
   const singleTrack = !mixTracks;
   const selectedTracks = track ?? clip?.tracks.slice(0, 1).map((item) => item.index) ?? [];
   // The tracks the element itself enables: the selection, or its first track while a mix prepares.
   const nativeTracks = singleTrack ? selectedTracks : selectedTracks.slice(0, 1);
   // Which file plays. The audio selection isn't part of it, so a new mix swaps in without
   // the player giving up the file that is showing meanwhile.
   const playbackIdentity = JSON.stringify([clip?.id, path, version, compatible, revision]);
   const loaded = useRef({ identity: "", url: "" });
   const currentPlayback = useRef({ identity: playbackIdentity, generation: urlGeneration });
   useLayoutEffect(() => {
      currentPlayback.current = { identity: playbackIdentity, generation: urlGeneration };
   }, [playbackIdentity, urlGeneration]);
   const ownsMedia = (media: HTMLVideoElement) =>
      visible && urlOwner === currentPlayback.current.identity && urlGeneration === currentPlayback.current.generation && media.currentSrc === url;
   // The envelope describes the original's first track, which every version shares in shape.
   const [loudness, setLoudness] = useState<{ path: string; revision: number; levels: number[] } | null>(null);
   const clipPath = clip?.originalMissing ? undefined : clip?.path;
   const loudnessCurrent = !!loudness && loudness.path === clipPath && loudness.revision === revision;
   useEffect(() => {
      if (!clipPath || !visible || loudnessCurrent) return;
      let current = true;
      void api.loudness(clipPath).then(
         (levels) => current && setLoudness({ path: clipPath, revision, levels }),
         () => current && setLoudness({ path: clipPath, revision, levels: [] })
      );
      return () => {
         current = false;
      };
   }, [clipPath, visible, loudnessCurrent, revision]);
   const fade = usePlaybackFade(video, playbackIdentity, url, urlOwner === playbackIdentity, visible, urlGeneration);
   const shareTarget = override ? target : state.preferences.shareSizeMB;
   const targetAllowed = shareableTargetAllowed(clip?.size ?? 0, shareTarget);
   const job = state.jobs.find((item) => item.clipId === clip?.id && item.kind === "shareable" && ["queued", "running"].includes(item.state));
   const trimJob = state.jobs.find((item) => item.clipId === clip?.id && item.kind === "trim" && ["queued", "running"].includes(item.state));
   useEffect(() => {
      if (previousClip.current !== clip?.id) {
         previousClip.current = clip?.id;
         seek.current = 0;
         // The length shows the clip's own until its file reports one.
         setDuration(0);
         // Stepping through a queue while playing keeps playing.
         resume.current = autoplayRef.current;
         setTime(0);
         setVersion(clip?.originalMissing ? "shareable" : "original");
         setTrack(undefined);
         audible.current = undefined;
         setShareId("");
         setTrim(null);
         setOverride(false);
         setTarget(state.preferences.shareSizeMB);
      }
   }, [clip?.id, clip?.originalMissing, state.preferences.shareSizeMB]);
   // While a file loads, the player shows the keyframe of the moment it will start at: the first frame
   // for a new clip, or where Play (0:42), previous and next, or a saved trim pick up. The clip's
   // thumbnail is often a frame from elsewhere, and cutting from it to the video suggested a jump.
   // The keyframe previews are usually made already, so this draws from one decoded image.
   const placeholder = useKeyframeScrub(clip ?? { id: "", thumbnail: "", width: 0, height: 0 }, visible && !!clip && clip.duration > 0, {
      eager: true,
      fit: "contain",
   });
   const { setPosition: placeAt } = placeholder;
   const clipLength = clip?.duration ?? 0;
   useEffect(() => placeAt(clipLength > 0 ? Math.min(1, Math.max(0, time / clipLength)) : null), [placeAt, time, clipLength]);
   // The file menu's Open with apps, ready before the menu opens.
   useEffect(() => {
      if (visible && path) void loadOpenWith(path).catch(() => undefined);
   }, [visible, path]);
   // Runs after the reset above, so a clip opened from a moment starts there instead of at zero.
   const handledStart = useRef<number | undefined>(undefined);
   useEffect(() => {
      if (!visible || !startRequest || handledStart.current === startRequest.at || clip?.id !== startRequest.clipId) return;
      handledStart.current = startRequest.at;
      const time = Math.max(0, startRequest.time);
      seek.current = time;
      resume.current = startRequest.play;
      setTime(time);
      // The clip already showing doesn't load again, so it moves there now.
      const media = video.current;
      if (media && loaded.current.identity === currentPlayback.current.identity && media.readyState >= HTMLMediaElement.HAVE_METADATA) {
         seeker.seekNow(time);
         if (startRequest.play) void media.play().catch(() => undefined);
      }
      // The seeker is stable, and the rest are refs.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [visible, startRequest, clip?.id]);
   useEffect(() => {
      if (clip?.originalMissing) setVersion("shareable");
   }, [clip?.originalMissing]);
   useEffect(() => {
      if (!visible) {
         // A hidden player gives up its file, so showing it again loads it in full instead of swapping.
         loaded.current = { identity: "", url: "" };
         setPlaying(false);
         setUrlOwner("");
         video.current?.pause();
         if (document.fullscreenElement === player.current) void document.exitFullscreen().catch(() => undefined);
         resume.current = false;
         return;
      }
      if (!path) {
         loaded.current = { identity: "", url: "" };
         setUrl("");
         setUrlOwner("");
         setLoading(false);
         setMediaError("");
         return;
      }
      let disposed = false;
      const requestId = crypto.randomUUID();
      // The same file with a different audio selection swaps in place. It keeps playing,
      // and stays controllable, until the prepared copy is ready.
      const swap = loaded.current.identity === playbackIdentity && !!loaded.current.url;
      if (swap) setMixing(true);
      else {
         switching.current = true;
         setPlaying(false);
         video.current?.pause();
         setLoading(true);
      }
      setMediaError("");
      void (async () => {
         try {
            const prepared = await api.playback(path, requestedTrack, requestId, compatible ? { compatible: true } : undefined);
            if (prepared === null) return;
            // The same file path after a trim replaced it. A new address keeps the old footage from being reused.
            const result = revision ? `${prepared}?revision=${revision}` : prepared;
            if (disposed) return;
            setMediaError("");
            if (currentUrl.current === result) {
               switching.current = false;
               // The file already playing carries this selection, so nothing reloads or blinks.
               if (swap) {
                  if (requestedTrack) audible.current = requestedTrack;
                  setLoadedTracks(requestedTrack);
                  setUrlOwner(playbackIdentity);
                  return;
               }
               // The file is still loaded, so a moment asked for meanwhile, like Play (0:42) in the library, is a seek.
               const media = video.current;
               if (media && media.readyState >= HTMLMediaElement.HAVE_METADATA && Math.abs(media.currentTime - seek.current) > 0.25)
                  seeker.seekNow(seek.current);
               if (resume.current) void video.current?.play().catch(() => undefined);
            } else if (swap) {
               // Continue from the same moment, and cover the reload with the frame showing now.
               rememberPlayback();
               fade.hold();
               switching.current = true;
            }
            currentUrl.current = result;
            loaded.current = { identity: playbackIdentity, url: result };
            if (requestedTrack) audible.current = requestedTrack;
            setLoadedTracks(requestedTrack);
            setUrl(result);
            setUrlOwner(playbackIdentity);
            setUrlGeneration((value) => value + 1);
         } catch (error) {
            if (disposed) return;
            if (swap) {
               // The file that is playing stays, and the picker goes back to what it plays.
               reportFeedback({ kind: "notice", message: `Couldn't switch audio tracks. ${describeError(error)}`, error: true });
               setTrack(audible.current);
               return;
            }
            loaded.current = { identity: "", url: "" };
            setUrl("");
            setUrlOwner("");
            setMediaError(describeError(error));
         } finally {
            if (!disposed) {
               setLoading(false);
               setMixing(false);
            }
         }
      })();
      return () => {
         disposed = true;
         setMixing(false);
         void api.cancelPlayback(requestId).catch(() => undefined);
      };
      // rememberPlayback, fade.hold and the seeker read refs only.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [path, requestedTrack, compatible, visible, playbackIdentity, revision]);
   // Track changes apply to the playing element without reloading it.
   useEffect(() => {
      const media = video.current;
      // The previous clip stays loaded until this one's metadata arrives, which applies the tracks.
      if (
         !media ||
         !clip ||
         version !== "original" ||
         !nativeTrackSelection ||
         loadedTracks ||
         media.readyState < HTMLMediaElement.HAVE_METADATA ||
         !ownsMedia(media)
      )
         return;
      if (selectAudioTracks(mediaAudioTracks(media), clip.tracks, nativeTracks)) audible.current = nativeTracks;
      else if (path) setTrackCopyPaths((paths) => new Set(paths).add(path));
      // nativeTracks follows track and clip.tracks, and ownsMedia follows the url state.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [track, clip?.tracks, url, urlOwner, urlGeneration, version, nativeTrackSelection, singleTrack, loadedTracks, path]);

   const rememberPlayback = () => {
      if (!switching.current) {
         seek.current = video.current?.currentTime ?? time;
         resume.current = !!video.current && !video.current.paused;
      }
   };
   const changeVersion = (next: "original" | "shareable") => {
      rememberPlayback();
      setVersion(next);
   };
   const changeTrack = (value: number[]) => setTrack(value);
   // While trimming, playback stays between the handles. Playing from the end starts over at the start handle.
   // A pending seek may still be catching up when play is pressed, so judge by where the playhead is headed.
   const play = useCallback(
      (media: HTMLVideoElement) => {
         const range = trimRef.current;
         const position = seeker.pendingTime() ?? media.currentTime;
         // Playing right after setting currentTime plays from the new position, so there's no seek to wait for.
         if (range && (position >= lastKeptTime(range) - 0.01 || position < range.start)) seeker.seekNow(range.start);
         return media.play();
      },
      [seeker]
   );
   // Moves the playhead and answers where it went, which a trim's handles can hold it short of.
   const seekTo = useCallback(
      (value: number): number => {
         const range = trimRef.current;
         const next = range ? Math.min(lastKeptTime(range), Math.max(range.start, value)) : value;
         seeker.seek(next);
         seek.current = next;
         setTime(next);
         const media = video.current;
         const end = range ? lastKeptTime(range) : (media?.duration ?? 0);
         if (media && reachedEnd.current && media.paused && next < end - 0.05) {
            reachedEnd.current = false;
            void play(media).catch(() => undefined);
         }
         return next;
      },
      [seeker, play]
   );
   useEffect(() => {
      const media = video.current;
      return media ? seeker.attach(media) : undefined;
   }, [seeker, url]);
   const toggle = () => {
      const media = video.current;
      if (!media) return;
      if (media.paused) void run(() => play(media));
      else media.pause();
   };
   useEffect(() => {
      const media = video.current;
      if (!trim || !media || !playing) return;
      let frame = 0;
      const watch = () => {
         if (media.currentTime >= trim.end - 0.001) {
            media.pause();
            reachedEnd.current = true;
            media.currentTime = lastKeptTime(trim);
         } else frame = requestAnimationFrame(watch);
      };
      frame = requestAnimationFrame(watch);
      return () => cancelAnimationFrame(frame);
   }, [trim, playing, url]);
   const clipDuration = duration || clip?.duration || 0;
   // One export per clip at a time, so a clip making a shareable can't be trimmed, and the other way round.
   const trimAvailable = !!clip && !clip.originalMissing && clipDuration > 0 && !trimJob && !job;
   // The trim actions rise in from the bottom when trimming starts. The usual buttons drop back in from the top when it ends.
   const trimLayer = !!trim || !!trimJob;
   const bottomLayer = useRef<HTMLDivElement>(null);
   const shownLayer = useRef({ trimLayer, clip: clip?.id });
   useLayoutEffect(() => {
      const before = shownLayer.current;
      shownLayer.current = { trimLayer, clip: clip?.id };
      const node = bottomLayer.current;
      if (!node || !visible || before.trimLayer === trimLayer || before.clip !== clip?.id || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const animation = node.animate(
         [
            { opacity: 0, transform: `translateY(${trimLayer ? 18 : -18}px)` },
            { opacity: 1, transform: "translateY(0)" },
         ],
         { duration: 300, easing: "cubic-bezier(.22,.8,.3,1)" }
      );
      return () => animation.cancel();
   }, [trimLayer, clip?.id, visible]);
   const startTrim = useCallback(() => {
      if (!clip || clip.originalMissing) return;
      rememberPlayback();
      setVersion("original");
      setTrim({ start: 0, end: video.current && version === "original" && Number.isFinite(video.current.duration) ? video.current.duration : clip.duration });
      // rememberPlayback reads refs only. The trim always starts from the whole original.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [clip, version]);
   const stopTrim = () => setTrim(null);
   // A request from a library card arrives with the clip it names. Each request starts trimming once.
   const handledTrimRequest = useRef<number | undefined>(undefined);
   useEffect(() => {
      if (!visible || !trimRequest || handledTrimRequest.current === trimRequest.at || clip?.id !== trimRequest.clipId) return;
      handledTrimRequest.current = trimRequest.at;
      startTrim();
   }, [visible, trimRequest, clip?.id, startTrim]);
   const changeTrimRange = (next: TrimRange, edge: TrimEdge) => {
      setTrim(next);
      const media = video.current;
      if (!media) return;
      // The player shows the frame under the handle being dragged.
      media.pause();
      reachedEnd.current = false;
      const shown = edge === "start" ? next.start : lastKeptTime(next);
      seeker.seek(shown);
      seek.current = shown;
      setTime(shown);
   };
   const currentClip = useRef(clip?.id);
   useLayoutEffect(() => {
      currentClip.current = clip?.id;
   }, [clip?.id]);
   const saveTrim = () => {
      if (!clip || !trim || trimJob || !trims(trim, clipDuration, clip.frameRate)) return;
      const clipId = clip.id,
         range = trim,
         mode = trimMode;
      // Playback carries on between the handles while the trim saves.
      void run(async () => {
         const result = await api.trimClip(clipId, range.start, range.end, mode);
         // A failed or cancelled trim keeps the handles, and main reports why.
         if (!result || currentClip.current !== clipId) return;
         // The trimmed clip opens on the frame that was showing, and keeps playing if it was.
         const media = video.current;
         const at = Math.min(range.end - range.start, Math.max(0, (media?.currentTime ?? seek.current) - range.start));
         const playing = !!media && !media.paused;
         setTrim(null);
         if (mode === "copy") showClip(result, { time: at, play: playing });
         else {
            seek.current = at;
            resume.current = playing;
            setTime(at);
            setRevision((value) => value + 1);
            reportFeedback({ kind: "notice", message: "Clip trimmed. The original is in the trash.", error: false });
         }
      });
   };
   // Copies the file on show: the clip, or the chosen shareable. The shortcut reports it in a notice,
   // the button with its own checkmark. Resolves to whether the file was copied.
   const copyShown = useCallback(
      (notify: boolean): Promise<boolean> => {
         if (!clip) return Promise.resolve(false);
         const files = clipFiles(clip);
         const file = version === "shareable" && shareable ? files.shareables[clip.shareables.indexOf(shareable)] : files.original;
         if (!file?.available) return Promise.resolve(false);
         return run(async () => {
            await api.copyFile(file.path);
            if (notify) reportFeedback({ kind: "notice", message: copiedMessage(file), error: false });
         });
      },
      [clip, version, shareable, run]
   );
   // Feedback over the video for what a click or key just did: play or pause, a skip, and double speed while held.
   const [flash, setFlash] = useState<{ id: number; playing: boolean } | null>(null);
   const [skip, setSkip] = useState<{ id: number; seconds: number } | null>(null);
   const skipStreak = useRef({ seconds: 0, at: 0 });
   const showSkip = useCallback((seconds: number) => {
      const now = performance.now();
      const streak = skipStreak.current;
      const total = now - streak.at < skipStreakMs && Math.sign(streak.seconds) === Math.sign(seconds) ? streak.seconds + seconds : seconds;
      skipStreak.current = { seconds: total, at: now };
      setSkip({ id: now, seconds: total });
   }, []);
   const toggleWithFlash = () => {
      const media = video.current;
      if (!media) return;
      setFlash({ id: performance.now(), playing: media.paused });
      toggle();
   };
   // The arrow keys step volume by 5%, like a video site, and the new level shows over the video.
   // Stepping down past the bottom mutes and keeps the last level, which the next step up comes back to.
   const [level, setLevel] = useState<{ id: number; percent: number } | null>(null);
   // Read from a ref, so steps faster than a render, like a held key, each build on the last.
   const audio = useRef({ volume, muted });
   useLayoutEffect(() => {
      audio.current = { volume, muted };
   }, [volume, muted]);
   const changeVolume = useCallback((step: number) => {
      const current = audio.current;
      const next = current.muted ? (step > 0 ? current.volume : 0) : Math.round(Math.min(1, Math.max(0, current.volume + step)) * 100) / 100;
      audio.current = next <= 0 ? { ...current, muted: true } : { volume: next, muted: false };
      // Already at the top, or already muted at the bottom: nothing changed, so nothing shows.
      if (audio.current.volume === current.volume && audio.current.muted === current.muted) return;
      setVolume(audio.current.volume);
      setMuted(audio.current.muted);
      setLevel({ id: performance.now(), percent: Math.round(next * 100) });
   }, []);
   // The wheel over the video steps volume too, as desktop players do. The player page doesn't scroll,
   // so the wheel has no other job there. A trackpad's many small deltas add up to a step.
   const wheel = useRef(0);
   const wheelVolume = (event: WheelEvent<HTMLDivElement>) => {
      if (event.ctrlKey || !url || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      wheel.current += event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
      // Reversing direction starts over, so a step never needs undoing first.
      if (Math.sign(wheel.current) !== Math.sign(event.deltaY)) wheel.current = event.deltaY;
      while (Math.abs(wheel.current) >= wheelStep) {
         changeVolume(wheel.current < 0 ? 0.05 : -0.05);
         wheel.current -= Math.sign(wheel.current) * wheelStep;
      }
   };
   const [boosted, setBoosted] = useState(false);
   const hold = useRef<{ timer: number | undefined; boosted: boolean; swallowClick: boolean }>({ timer: undefined, boosted: false, swallowClick: false });
   const endHold = useCallback(() => {
      window.clearTimeout(hold.current.timer);
      hold.current.timer = undefined;
      if (!hold.current.boosted) return false;
      hold.current.boosted = false;
      setBoosted(false);
      if (video.current) video.current.playbackRate = speed;
      return true;
   }, [speed]);
   useEffect(() => () => void endHold(), [endHold, url]);
   // The second click of a double-click that opened this clip from the library lands on the video. It isn't meant for it.
   const press = useRef({ at: 0, paired: false });
   // Escape stops trimming, unless it closes a menu or dialog first.
   useEffect(() => {
      if (!visible || !trim || trimJob) return;
      const key = (event: KeyboardEvent) => {
         if (event.key !== "Escape" || event.defaultPrevented || document.querySelector(".select-menu,.floating-menu,[role=dialog]")) return;
         if (document.fullscreenElement) return;
         setTrim(null);
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
   }, [visible, trim, trimJob]);
   useEffect(() => {
      if (!visible) return;
      const command = (event: Event) => {
         const id = (event as CustomEvent<string>).detail,
            node = video.current;
         if (!clip || !node) return;
         if (id === "playPause") {
            setFlash({ id: performance.now(), playing: node.paused });
            if (node.paused) void run(() => play(node));
            else node.pause();
         } else if (id === "seekBack" || (id === "seekForward" && Number.isFinite(node.duration))) {
            // The indicator says how far the playhead actually went, and nothing when it couldn't move,
            // like back at 0:00 or forward at the end.
            const from = seeker.pendingTime() ?? node.currentTime;
            const moved = seekTo(id === "seekBack" ? Math.max(0, from - 5) : Math.min(node.duration, from + 5)) - from;
            if (Math.abs(moved) >= 0.05) showSkip(moved);
         } else if (id === "volumeUp" || id === "volumeDown") changeVolume(id === "volumeUp" ? 0.05 : -0.05);
         else if (id === "mutePlayback") toggleMute();
         else if (id === "previousClip") stepBack();
         else if (id === "nextClip") stepForward();
         else if (id === "fullscreen" && player.current)
            void run(() => (document.fullscreenElement ? document.exitFullscreen() : player.current!.requestFullscreen()));
         else if (id === "createShareable" && targetAllowed && !clip.originalMissing && !job && !trimJob && !trimRef.current)
            void run(() => api.createShareable(clip.id, override ? target : undefined));
         else if (id === "showFile" && path) void run(() => api.reveal(path));
         else if (id === "copyFile" && path && !window.getSelection()?.toString()) void copyShown(true);
      };
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, [
      visible,
      clip,
      override,
      target,
      path,
      run,
      targetAllowed,
      job,
      trimJob,
      toggleMute,
      stepBack,
      stepForward,
      play,
      seekTo,
      copyShown,
      seeker,
      showSkip,
      changeVolume,
   ]);
   // A clip counts as viewed once it is on screen, which keeps a later save from merging it away.
   const clipId = clip?.id;
   useEffect(() => {
      if (!visible || !clipId) return;
      const viewed = () => {
         if (document.visibilityState === "visible") void api.clipViewed(clipId).catch(() => undefined);
      };
      viewed();
      document.addEventListener("visibilitychange", viewed);
      return () => document.removeEventListener("visibilitychange", viewed);
   }, [visible, clipId]);
   useEffect(() => {
      const changed = () => setFullscreen(document.fullscreenElement === player.current);
      document.addEventListener("fullscreenchange", changed);
      return () => document.removeEventListener("fullscreenchange", changed);
   }, []);
   useEffect(() => {
      if (video.current) {
         video.current.volume = volume;
         video.current.muted = muted;
      }
   }, [volume, muted, url]);
   useEffect(() => {
      if (video.current) {
         video.current.defaultPlaybackRate = speed;
         video.current.playbackRate = speed;
         video.current.preservesPitch = true;
      }
   }, [speed, url]);
   const wakeControls = useCallback(() => {
      clearTimeout(controlsTimer.current);
      setControlsShown(true);
      if (fullscreen && playing)
         controlsTimer.current = setTimeout(() => {
            const root = player.current;
            const keyboardFocus =
               document.documentElement.hasAttribute("data-keyboard") && root?.querySelector(".player-controls")?.contains(document.activeElement);
            const popup = root?.querySelector(".select-menu,.floating-menu,[role=dialog],.player-volume-control[data-open]");
            if (!keyboardFocus && !popup) setControlsShown(false);
         }, 2200);
   }, [fullscreen, playing]);
   useEffect(() => {
      wakeControls();
      return () => clearTimeout(controlsTimer.current);
   }, [wakeControls]);
   // Previous and next push the clips past each other, like a carousel: the frame that was showing
   // leaves one side while the new clip comes in from the other, both opaque, clipped by the stage.
   // Blending them as they passed made a double exposure. The sidebar's details and its clip actions
   // nudge in from the same side, like the app's other directional changes. The player's own controls
   // stay still, since they belong to the player rather than the clip.
   const steppedClip = useRef(clip?.id);
   useLayoutEffect(() => {
      if (steppedClip.current === clip?.id) return;
      steppedClip.current = clip?.id;
      const direction = stepDirection.current;
      stepDirection.current = 0;
      if (!direction || !visible || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const easing = "cubic-bezier(.22,.8,.3,1)";
      const push = { duration: 320, easing };
      const nudge = (node: Element | null | undefined) =>
         node?.animate(
            [
               { opacity: 0, transform: `translateX(${direction * 16}px)` },
               { opacity: 1, transform: "none" },
            ],
            { duration: 280, easing }
         );
      const animations = [
         // Opacity holds the old frame solid over its own fade, which would otherwise blend it away mid-push.
         fade.outgoing.current?.animate(
            [
               { opacity: 1, transform: "none" },
               { opacity: 1, transform: `translateX(${-direction * 100}%)` },
            ],
            push
         ),
         frame.current?.animate([{ transform: `translateX(${direction * 100}%)` }, { transform: "none" }], push),
         nudge(sidebarContent.current),
         nudge(versionActions.current),
      ];
      return () => {
         for (const animation of animations) animation?.cancel();
      };
      // fade.outgoing is a ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [clip?.id, visible]);
   const create = () => {
      if (clip && targetAllowed && !clip.originalMissing && !job && !trimJob && !trim)
         void run(() => api.createShareable(clip.id, override ? target : undefined));
   };
   const remove = async (shareableId?: string, scope?: "shareables") => {
      if (!clip) return;
      await run(async () => {
         await api.deleteClip(clip.id, shareableId, scope);
         const latest = await api.state();
         // Cancelling the confirmation keeps the clip, so only a clip that's really gone leaves the player.
         if (!latest.clips.some((item) => item.id === clip.id)) {
            openLibrary();
            return;
         }
         if (!latest.clips.find((item) => item.id === clip.id)?.shareables.some((item) => item.id === shareable?.id)) setVersion("original");
      });
   };
   if (!clip && saving)
      return (
         <div className="viewer-page viewer-saving" ref={layout}>
            <aside className="viewer-sidebar" style={{ width: sidebar.size }} aria-busy={!saving.lost}>
               <div className="viewer-sidebar-scroll">
                  <header className="viewer-title">
                     <h1>{saving.saving.name || "New clip"}</h1>
                     <div className="viewer-metadata">
                        {saving.saving.icon && <ApplicationIcon src={saving.saving.icon} size={14} />}
                        <time dateTime={new Date(saving.saving.requestedAt).toISOString()}>
                           {new Date(saving.saving.requestedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                        </time>
                     </div>
                  </header>
                  {!saving.lost && (
                     <div className="version-info" aria-hidden="true">
                        {["File size", "Resolution", "Duration", "Audio tracks"].map((label) => (
                           <div key={label}>
                              <span>{label}</span>
                              <span className="viewer-saving-value skeleton" />
                           </div>
                        ))}
                     </div>
                  )}
               </div>
            </aside>
            <PaneDivider label="Player sidebar width" pane={sidebar} />
            <div className="viewer-main">
               <div className="video-stage">
                  {saving.saving.thumbnail && !saving.lost && <img className="viewer-saving-picture" src={saving.saving.thumbnail} alt="" />}
                  {saving.lost ? (
                     <Empty
                        icon={<FileWarning size={36} />}
                        title="This clip didn't save"
                        detail="The notification has the details. Footage still in capture can be saved again."
                     >
                        <Button onClick={openLibrary}>Back to library</Button>
                     </Empty>
                  ) : (
                     <div className="viewer-saving-status" role="status">
                        <LoaderCircle size={28} className="spin" aria-hidden="true" />
                        <span>Saving your clip</span>
                        <small>It plays here as soon as it's ready.</small>
                     </div>
                  )}
               </div>
               <div className="viewer-saving-controls" aria-hidden="true">
                  <span className="skeleton" />
               </div>
            </div>
         </div>
      );
   if (!clip)
      return (
         <div className="viewer-page" ref={layout}>
            <Empty icon={<Film size={40} />} title={dailyLine(emptyTitles.player, "player")} detail="Open a clip from the library to play it here." />
         </div>
      );
   return (
      <div className="viewer-page" ref={layout}>
         <aside className="viewer-sidebar" style={{ width: sidebar.size }}>
            <div className="viewer-sidebar-scroll" ref={sidebarContent}>
               <header className="viewer-title action-header">
                  <h1>{clip.name}</h1>
                  <HeaderActions>
                     <Menu
                        label="File actions"
                        trigger={<MoreHorizontal size={17} />}
                        contextRequest={contextMenu ?? undefined}
                        onContextClose={() => setContextMenu(null)}
                     >
                        <ClipActions
                           createTag={() => setCreatingTagFor(clip.id)}
                           clip={clip}
                           categories={state.categories}
                           busy={!!job || !!trimJob}
                           canCreate={targetAllowed && !trim}
                           ask={ask}
                           run={run}
                           create={create}
                           trim={trimAvailable && !trim ? startTrim : undefined}
                           openPath={path}
                           remove={(shareableId, scope) => void remove(shareableId, scope)}
                        />
                     </Menu>
                  </HeaderActions>
                  <div className="viewer-metadata">
                     {clip.applicationId && state.applicationIcons[clip.applicationId] && (
                        <ApplicationIcon src={state.applicationIcons[clip.applicationId]} size={14} />
                     )}
                     {clip.source.trim() && clip.source.trim().toLowerCase() !== "unknown" && (
                        <span className="source-label" data-tooltip={clip.source} data-tooltip-overflow="">
                           {clip.source}
                        </span>
                     )}
                     <time dateTime={new Date(clip.createdAt).toISOString()}>
                        {new Date(clip.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                     </time>
                  </div>
               </header>
               <section className="viewer-file" aria-label="Displayed file">
                  <Segmented
                     label="Clip version"
                     value={version}
                     onChange={changeVersion}
                     values={[
                        { value: "original", label: "Clip", disabled: !!clip.originalMissing },
                        { value: "shareable", label: "Shareable", disabled: !!trim },
                     ]}
                  />
                  {clip.originalMissing && (
                     <p className="permission-note" role="status">
                        Clip missing or changed. Your shareables are still available.
                     </p>
                  )}
                  <div ref={versionContent}>
                     <div className="version-info">
                        {version === "original" ? (
                           <>
                              <div>
                                 <span>File size</span>
                                 <strong>{clip.availability && !clip.size ? "Checking" : formatSize(clip.size)}</strong>
                              </div>
                              <div>
                                 <span>Resolution</span>
                                 <strong>
                                    {clip.width} × {clip.height}
                                 </strong>
                              </div>
                              <div>
                                 <span>Duration</span>
                                 <strong>{clip.availability && !clip.duration ? "Checking" : formatTime(clip.duration)}</strong>
                              </div>
                              <div>
                                 <span>Audio tracks</span>
                                 <strong>{clip.availability && !clip.tracks.length ? "Checking" : clip.tracks.length || "None"}</strong>
                              </div>
                              {clip.mergedFrom && (
                                 <div>
                                    <span>Extended from</span>
                                    <strong>{clip.mergedFrom} saves</strong>
                                 </div>
                              )}
                           </>
                        ) : shareable ? (
                           <>
                              {clip.shareables.length > 1 && (
                                 <div className="select-wrap version-select">
                                    <Select
                                       label="Choose shareable"
                                       value={shareable.id}
                                       onChange={(value) => {
                                          rememberPlayback();
                                          setShareId(value);
                                       }}
                                    >
                                       {clip.shareables.map((item) => (
                                          <option key={item.id} value={item.id}>
                                             Shareable {clip.shareables.indexOf(item) + 1} · {formatSize(item.size)}
                                          </option>
                                       ))}
                                    </Select>
                                 </div>
                              )}
                              <div>
                                 <span>File size</span>
                                 <strong>{formatSize(shareable.size)}</strong>
                              </div>
                              <div>
                                 <span>Size target</span>
                                 <strong>{shareable.targetMB} MB</strong>
                              </div>
                           </>
                        ) : (
                           <p className="muted">No shareables.</p>
                        )}
                     </div>
                     {/* Keyed by clip, so switching clips shows their tags in place instead of popping them in. */}
                     <ViewerTags key={clip.id} tags={state.categories.filter((category) => clip.categories.includes(category.id))} />
                  </div>
               </section>
            </div>
            <div className="viewer-sidebar-bottom" ref={versionActions}>
               {/* A trim keeps showing its progress after the player moved away from it and back. */}
               <div className="viewer-bottom-layer" ref={bottomLayer}>
                  {trimLayer ? (
                     <TrimActions
                        trimmed={!trim || trims(trim, clipDuration, clip.frameRate)}
                        mode={trimMode}
                        onMode={setTrimMode}
                        job={trimJob}
                        onSave={saveTrim}
                        onCancel={stopTrim}
                        onCancelJob={(id) => void run(() => api.cancelJob(id))}
                     />
                  ) : (
                     <>
                        <div className="reveal-row">
                           <ConfirmButton
                              label={version === "shareable" ? "Show shareable in folder" : "Show clip in folder"}
                              icon={<FolderOpen size={16} />}
                              disabled={!path}
                              action={() => (path ? run(() => api.reveal(path)) : Promise.resolve(false))}
                           />
                           <ConfirmButton
                              label={version === "shareable" ? "Copy shareable" : "Copy clip"}
                              icon={<Copy size={16} />}
                              disabled={!path}
                              action={() => copyShown(false)}
                           />
                        </div>
                        <div className="reveal-row">
                           <Button className="wide" onClick={startTrim} disabled={!trimAvailable}>
                              <Scissors size={16} />
                              Trim clip
                           </Button>
                        </div>
                        <div className="viewer-create-row" ref={createRow}>
                           <div className="viewer-create-main">
                              <Button
                                 className="primary wide"
                                 onClick={create}
                                 disabled={!!clip.originalMissing || !targetAllowed}
                                 data-tooltip={!targetAllowed ? "Choose a size target no larger than the clip" : undefined}
                                 busy={!!job}
                                 busyIndicator="content"
                                 {...(job ? { progress: job.progress } : {})}
                                 aria-label={
                                    job
                                       ? `${job.state === "queued" ? "Waiting to create shareable" : "Creating shareable"}, ${Math.round(job.progress * 100)} percent`
                                       : undefined
                                 }
                              >
                                 {job ? (
                                    <>
                                       <LoaderCircle size={17} className="spin" />
                                       <span role="status">{Math.round(job.progress * 100)}%</span>
                                    </>
                                 ) : (
                                    <>
                                       <Share2 size={17} />
                                       Create shareable
                                       {override && <span className="viewer-create-size">({target} MB)</span>}
                                    </>
                                 )}
                              </Button>
                              {job && (
                                 <IconButton className="viewer-cancel-export" label="Cancel shareable" onClick={() => void run(() => api.cancelJob(job.id))}>
                                    <X size={15} />
                                 </IconButton>
                              )}
                           </div>
                           <ShareSizePicker
                              defaultTarget={state.preferences.shareSizeMB}
                              target={target}
                              override={override}
                              disabled={!!clip.originalMissing || !!job}
                              onOverride={setOverride}
                              onTarget={setTarget}
                              anchor={createRow}
                           />
                        </div>
                     </>
                  )}
               </div>
            </div>
         </aside>
         <PaneDivider label="Player sidebar width" pane={sidebar} />
         <div
            className="viewer-main"
            ref={player}
            data-controls-hidden={(fullscreen && !controlsShown) || undefined}
            onPointerMove={wakeControls}
            onFocus={wakeControls}
         >
            <div
               className="video-stage"
               ref={stage}
               onContextMenu={(event) => {
                  event.preventDefault();
                  setContextMenu({ left: event.clientX, top: event.clientY, restoreFocus: video.current ?? event.currentTarget });
                  wakeControls();
               }}
               // The whole stage answers, letterboxing included: a click plays or pauses, a double-click
               // goes fullscreen, and holding plays at double speed until released.
               onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  const now = performance.now();
                  press.current = { at: now, paired: now - press.current.at < 500 };
                  hold.current.swallowClick = false;
                  const media = video.current;
                  if (!media || media.paused || !url) return;
                  window.clearTimeout(hold.current.timer);
                  hold.current.timer = window.setTimeout(() => {
                     hold.current.timer = undefined;
                     if (media.paused) return;
                     hold.current.boosted = true;
                     media.playbackRate = Math.max(2, speed);
                     setBoosted(true);
                  }, holdMs);
               }}
               onPointerUp={() => {
                  if (endHold()) hold.current.swallowClick = true;
               }}
               onPointerCancel={endHold}
               onPointerLeave={endHold}
               onDragStart={endHold}
               onWheel={wheelVolume}
               onClick={(event) => {
                  if (hold.current.swallowClick) {
                     hold.current.swallowClick = false;
                     return;
                  }
                  if (!url || !video.current || (event.target instanceof Element && event.target.closest(".playback-error"))) return;
                  // The first click of this double-click landed somewhere else, like the library card that opened the clip.
                  if (event.detail > 1 && !press.current.paired) return;
                  if (fullscreen && !controlsShown) wakeControls();
                  else toggleWithFlash();
               }}
               onDoubleClick={() => {
                  if (!url || !press.current.paired) return;
                  void run(() => (document.fullscreenElement ? document.exitFullscreen() : player.current!.requestFullscreen()));
               }}
            >
               <canvas ref={fade.outgoing} className="player-outgoing" aria-hidden="true" hidden={!path || !!mediaError} />
               {/* What this clip shows, from placeholder to video, in one layer, so previous and next move it as one. */}
               <div className="player-frame" ref={frame}>
                  {/* A new clip's thumbnail mounts fresh, so the previous one never stands in while it loads.
                   It leaves once the video shows, so its slightly different edges never peek out. */}
                  {path && !mediaError && clip.thumbnail && (
                     <img
                        key={clip.thumbnail}
                        className="player-poster"
                        data-covered={fade.ready || undefined}
                        src={clip.thumbnail}
                        alt=""
                        aria-hidden="true"
                     />
                  )}
                  <canvas
                     ref={placeholder.canvas}
                     className="player-keyframe"
                     data-shown={(placeholder.shown && !!path && !mediaError) || undefined}
                     data-covered={fade.ready || undefined}
                     aria-hidden="true"
                  />
                  {url ? (
                     <video
                        ref={video}
                        className={`player-video ${fade.ready ? "ready" : ""}`}
                        tabIndex={0}
                        {...fileDragProps(path)}
                        src={url}
                        onLoadedMetadata={(event) => {
                           const media = event.currentTarget;
                           if (!ownsMedia(media)) return;
                           // Chromium drops a video stream it can't decode, such as HEVC without
                           // a platform decoder, and keeps playing the audio. Convert it instead.
                           if (!media.videoWidth && path && !compatible) {
                              setCompatiblePaths((paths) => new Set(paths).add(path));
                              return;
                           }
                           // A prepared mix carries one track. Otherwise the element holds all of them.
                           // When the element can't switch them, its first track plays until a prepared
                           // copy carries the selection, which then swaps in at the same moment.
                           const tracks = version === "original" && nativeTrackSelection && !loadedTracks ? mediaAudioTracks(media) : undefined;
                           if (tracks) {
                              if (selectAudioTracks(tracks, clip.tracks, nativeTracks)) audible.current = nativeTracks;
                              else if (path) setTrackCopyPaths((paths) => new Set(paths).add(path));
                           }
                           setDuration(media.duration);
                           media.currentTime = Math.min(seek.current, media.duration || 0);
                           setTime(media.currentTime);
                           switching.current = false;
                           media.playbackRate = speed;
                           media.defaultPlaybackRate = speed;
                           media.preservesPitch = true;
                           media.volume = volume;
                           media.muted = muted;
                           if (resume.current) void media.play().catch(() => undefined);
                        }}
                        onTimeUpdate={(event) => {
                           if (switching.current || !ownsMedia(event.currentTarget)) return;
                           seek.current = event.currentTarget.currentTime;
                           if (watch.current && !event.currentTarget.paused) watchTick(watch.current, event.currentTarget.currentTime);
                        }}
                        onSeeking={() => watch.current && watchSeek(watch.current)}
                        onPlay={(event) => {
                           reachedEnd.current = false;
                           if (ownsMedia(event.currentTarget)) setPlaying(true);
                        }}
                        onPause={(event) => {
                           if (ownsMedia(event.currentTarget)) setPlaying(false);
                        }}
                        onEnded={(event) => {
                           if (!ownsMedia(event.currentTarget)) return;
                           if (watch.current) watchTick(watch.current, event.currentTarget.currentTime);
                           resume.current = false;
                           reachedEnd.current = true;
                           setPlaying(false);
                           // Trimming keeps this clip open, even with autoplay on.
                           if (autoAdvance && queue?.next && !trimRef.current) {
                              stepDirection.current = 1;
                              stepClip(queue.next, true);
                           }
                        }}
                        onError={(event) => {
                           if (!ownsMedia(event.currentTarget)) return;
                           if (event.currentTarget.error && path && !compatible) setCompatiblePaths((paths) => new Set(paths).add(path));
                           else setMediaError("Couldn't play this video. Try Open in default app from the clip's menu.");
                        }}
                     />
                  ) : (
                     !loading && (
                        <Empty
                           icon={<Share2 size={38} />}
                           title={mediaError ? "Playback unavailable" : clip.originalMissing && !shareable ? "Clip unavailable" : "No shareable yet"}
                           detail={
                              mediaError ||
                              (clip.originalMissing && !shareable
                                 ? "The clip is missing or changed. Locate it in your collection folder."
                                 : targetAllowed
                                   ? `A smaller copy of the whole clip, under ${shareTarget} MB, for chats with upload limits.`
                                   : `This clip is already under ${shareTarget} MB, so you can share it as it is.`)
                           }
                        />
                     )
                  )}
               </div>
               {flash && (
                  <span key={flash.id} className="player-flash" aria-hidden="true" onAnimationEnd={() => setFlash(null)}>
                     {flash.playing ? <Play size={30} fill="currentColor" /> : <Pause size={30} fill="currentColor" />}
                  </span>
               )}
               {skip && (
                  <span
                     key={skip.id}
                     className="player-skip"
                     data-side={skip.seconds < 0 ? "back" : "forward"}
                     aria-hidden="true"
                     onAnimationEnd={(event) => event.target === event.currentTarget && setSkip(null)}
                  >
                     {skip.seconds < 0 ? <Rewind size={18} fill="currentColor" /> : <FastForward size={18} fill="currentColor" />}
                     <span className="tabular">
                        {skip.seconds < 0 ? "−" : "+"}
                        {Math.max(1, Math.round(Math.abs(skip.seconds)))}s
                     </span>
                  </span>
               )}
               {level && !boosted && (
                  <span key={level.id} className="player-badge player-level" aria-hidden="true" onAnimationEnd={() => setLevel(null)}>
                     {level.percent === 0 ? (
                        <VolumeX size={15} aria-hidden="true" />
                     ) : level.percent < 50 ? (
                        <Volume1 size={15} aria-hidden="true" />
                     ) : (
                        <Volume2 size={15} aria-hidden="true" />
                     )}
                     <span className="tabular">{level.percent}%</span>
                  </span>
               )}
               {boosted && (
                  <span className="player-badge" role="status">
                     <FastForward size={14} fill="currentColor" aria-hidden="true" />
                     {Math.max(2, speed)}× speed
                  </span>
               )}
               {mediaError && url && (
                  <div className="playback-error" role="alert">
                     {mediaError}
                  </div>
               )}
            </div>
            <ViewerTransport
               time={time}
               video={video}
               visible={visible}
               duration={duration || clip.duration}
               playing={playing}
               volume={volume}
               muted={muted}
               tracks={version === "original" ? clip.tracks : clip.tracks.length ? [{ index: -1, title: "Master" }] : []}
               track={version === "original" ? selectedTracks : clip.tracks.length ? [-1] : []}
               tracksPending={version === "original" && (mixing || mixSettling)}
               speed={speed}
               onSpeed={setSpeed}
               disabled={!url || loading}
               fullscreen={fullscreen}
               onToggle={toggle}
               // While trimming, previous restarts at the start handle and next is off.
               previousTitle={trim ? undefined : queue?.previous?.name}
               nextTitle={trim ? undefined : queue?.next?.name}
               queueLabel={queue && queue.total > 1 ? `${queue.label} · ${queue.index + 1} of ${queue.total}` : ""}
               autoAdvance={autoAdvance}
               onAutoAdvance={changeAutoAdvance}
               onPrevious={stepBack}
               onNext={stepForward}
               loudness={loudnessCurrent ? loudness.levels : undefined}
               preview={clip}
               onSeek={seekTo}
               seeker={seeker}
               mediaKey={playbackIdentity}
               onVolume={(next, restore) => {
                  setVolume(next === 0 ? (restore > 0 ? restore : 1) : next);
                  setMuted(next === 0);
               }}
               onMute={toggleMute}
               onTrack={changeTrack}
               onFullscreen={() => void run(() => (document.fullscreenElement ? document.exitFullscreen() : player.current!.requestFullscreen()))}
               trim={trim ? { range: trim, frameRate: clip.frameRate, disabled: !!trimJob, onRange: changeTrimRange } : undefined}
            />
         </div>
         {creatingTagFor !== null && <CategoryEditor clipId={creatingTagFor} close={() => setCreatingTagFor(null)} run={run} />}
      </div>
   );
}

function ShareSizePicker({
   defaultTarget,
   target,
   override,
   disabled,
   onOverride,
   onTarget,
   anchor,
}: {
   defaultTarget: number;
   target: number;
   override: boolean;
   disabled: boolean;
   onOverride: (value: boolean) => void;
   onTarget: (value: number) => void;
   // The whole split button, so the custom size popover lines up with it.
   anchor: RefObject<HTMLDivElement | null>;
}) {
   const [custom, setCustom] = useState(false);
   const [editing, setEditing] = useState(false);
   const [draft, setDraft] = useState("");
   const trigger = useRef<HTMLButtonElement>(null);
   const input = useRef<HTMLInputElement>(null);
   const popover = useRef<HTMLDivElement>(null);
   const valid = draft.trim() !== "" && Number.isInteger(Number(draft)) && Number(draft) >= 1 && Number(draft) <= 2000;
   const commit = () => {
      if (!valid) return false;
      onTarget(Number(draft));
      onOverride(true);
      setCustom(true);
      return true;
   };
   const close = () => {
      setEditing(false);
      trigger.current?.focus();
   };
   useEffect(() => {
      if (!editing) return;
      input.current?.focus();
      input.current?.select();
   }, [editing]);
   return (
      <div
         className="viewer-size-picker"
         onPointerDown={(event) => {
            if (event.target instanceof Element && event.target.closest(".select-trigger")) setEditing(false);
         }}
         onBlur={(event) => {
            // The popover is portaled, so focus moving into it is not leaving the picker.
            if (editing && !event.currentTarget.contains(event.relatedTarget) && !popover.current?.contains(event.relatedTarget as Node | null)) {
               commit();
               setEditing(false);
            }
         }}
         onKeyDown={(event) => {
            if (!editing || !["Escape", "Enter"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            // Escape discards the draft. Enter and leaving the field commit a valid value.
            if (event.key === "Escape" || commit()) close();
         }}
      >
         <DropdownSelect
            triggerRef={trigger}
            label={`Shareable size: ${override ? target : defaultTarget} MB${override ? "" : " (default)"}`}
            disabled={disabled}
            iconOnly
            placement="up"
            className="viewer-size-select"
            triggerContent={<ChevronDown size={16} />}
            value={custom && override ? "custom" : String(override ? target : defaultTarget)}
            options={[
               ...Array.from(new Set([10, 20, 50, 100, defaultTarget]))
                  .sort((a, b) => a - b)
                  .map((size) => ({ value: String(size), label: `${size} MB${size === defaultTarget ? " (default)" : ""}` })),
               { value: "custom", label: "Custom" },
            ]}
            onChange={(value) => {
               if (value === "custom") {
                  setDraft(String(override ? target : defaultTarget));
                  setEditing(true);
               } else {
                  setCustom(false);
                  setEditing(false);
                  onOverride(Number(value) !== defaultTarget);
                  onTarget(Number(value));
               }
            }}
         />
         <Popover
            open={editing}
            anchor={anchor}
            onClose={() => setEditing(false)}
            label="Custom shareable size"
            panelRef={popover}
            className="viewer-size-popover"
         >
            <label className="popover-title" htmlFor="viewer-custom-size">
               Custom size
            </label>
            <NumberInput
               inputRef={input}
               id="viewer-custom-size"
               min={1}
               max={2000}
               step={1}
               value={draft.trim() === "" ? NaN : Number(draft)}
               unit="MB"
               aria-label="Shareable size target in MB"
               aria-describedby="viewer-size-range"
               aria-invalid={!valid}
               onValueChange={(next) => setDraft(Number.isNaN(next) ? "" : String(next))}
            />
            <p id="viewer-size-range" hidden={valid} className="popover-note" data-tone="error">
               Enter a whole number, 1 to 2000 MB.
            </p>
         </Popover>
      </div>
   );
}

/** Saving a trim takes the place of creating a shareable: one split button, with Cancel above it. */
function TrimActions({
   trimmed,
   mode,
   onMode,
   job,
   onSave,
   onCancel,
   onCancelJob,
}: {
   trimmed: boolean;
   mode: "copy" | "replace";
   onMode: (mode: "copy" | "replace") => void;
   job: AppState["jobs"][number] | undefined;
   onSave: () => void;
   onCancel: () => void;
   onCancelJob: (id: string) => void;
}) {
   const percent = job ? Math.round(job.progress * 100) : 0;
   return (
      <>
         <div className="reveal-row">
            <Button className="wide" onClick={onCancel} disabled={!!job}>
               <X size={16} />
               Cancel trim
            </Button>
         </div>
         <div className="viewer-create-row">
            <div className="viewer-create-main">
               <Button
                  className="primary wide"
                  onClick={onSave}
                  disabled={!trimmed}
                  busy={!!job}
                  busyIndicator="content"
                  {...(job ? { progress: job.progress } : {})}
                  aria-label={job ? `${job.state === "queued" ? "Waiting to trim" : "Trimming"}, ${percent} percent` : undefined}
               >
                  {job ? (
                     <>
                        <LoaderCircle size={17} className="spin" />
                        <span role="status">{percent}%</span>
                     </>
                  ) : mode === "copy" ? (
                     <>
                        <CopyPlus size={17} />
                        Save as copy
                     </>
                  ) : (
                     <>
                        <Save size={17} />
                        Save
                     </>
                  )}
               </Button>
               {job && (
                  <IconButton className="viewer-cancel-export" label="Cancel trim" onClick={() => onCancelJob(job.id)}>
                     <X size={15} />
                  </IconButton>
               )}
            </div>
            <div className="viewer-size-picker">
               <DropdownSelect
                  label={mode === "copy" ? "Save options: Save as copy" : "Save options: Save"}
                  disabled={!!job}
                  iconOnly
                  placement="up"
                  className="viewer-size-select"
                  triggerContent={<ChevronDown size={16} />}
                  value={mode}
                  options={[
                     { value: "copy", label: "Save as copy" },
                     { value: "replace", label: "Save" },
                  ]}
                  onChange={(value) => onMode(value === "replace" ? "replace" : "copy")}
               />
            </div>
         </div>
      </>
   );
}

/** An icon button that answers a finished action with a checkmark, then its own icon, each bouncing in. */
function ConfirmButton({ label, icon, disabled, action }: { label: string; icon: ReactNode; disabled: boolean; action: () => Promise<boolean> }) {
   // Each change of icon remounts it, which plays the bounce. The first icon shows without one.
   const [phase, setPhase] = useState<"rest" | "working" | "done" | "back">("rest");
   const timer = useRef<number | undefined>(undefined);
   const pending = useRef(false);
   useEffect(() => () => window.clearTimeout(timer.current), []);
   return (
      <Button
         className="wide confirm-button"
         aria-label={label}
         aria-busy={phase === "working" || undefined}
         data-tooltip={label}
         disabled={disabled}
         onClick={() => {
            if (pending.current) return;
            pending.current = true;
            window.clearTimeout(timer.current);
            // A quick action goes straight to its checkmark. A slow one, like copying a large file, spins until it's done.
            timer.current = window.setTimeout(() => setPhase("working"), 150);
            void action().then((done) => {
               pending.current = false;
               window.clearTimeout(timer.current);
               if (!done) {
                  setPhase((current) => (current === "working" ? "back" : current));
                  return;
               }
               setPhase("done");
               timer.current = window.setTimeout(() => setPhase("back"), 1100);
            });
         }}
      >
         <span key={phase} className="confirm-icon" data-bounce={phase === "rest" || phase === "working" ? undefined : true} aria-hidden="true">
            {phase === "done" ? <Check size={16} /> : phase === "working" ? <LoaderCircle size={16} className="spin" /> : icon}
         </span>
      </Button>
   );
}

/** The clip's tags in the sidebar. A tag added while the clip is showing pops in. */
function ViewerTags({ tags }: { tags: Category[] }) {
   const fresh = useNewTags(tags.map((category) => category.id));
   if (!tags.length) return null;
   return (
      <div className="viewer-categories" aria-label="Tags">
         {tags.map((category) => (
            <TagArrival key={category.id} className="viewer-category" style={categoryStyle(category.color)} fresh={fresh.has(category.id)}>
               <CategoryMark category={category} size={13} />
               <span>{category.name}</span>
            </TagArrival>
         ))}
      </div>
   );
}
