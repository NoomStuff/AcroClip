import { capturedApplicationName } from "../../shared/application-label";
import { shareableTargetAllowed } from "../../shared/shareable-target";
import type { AppState, Clip, SavingClip } from "../../shared/types";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WheelEvent } from "react";
import { Film, MoreHorizontal, FileWarning } from "lucide-react";
import { mediaAudioTracks, nativeAudioTracks, selectAudioTracks } from "./audio-tracks";
import { CategoryEditor } from "./CategoryEditor";
import { ClipActions } from "./ClipActions";
import { ClipName } from "./ClipName";
import { clipFiles, copiedMessage, readyToSend } from "./clip-files";
import { api, describeError, fileDragProps, reportFeedback } from "./desktop";
import type { Run } from "./desktop";
import type { Ask } from "./Dialog";
import { emptyTitles } from "./empty-flavor";
import { markShortcut } from "./keyboard-mode";
import { ApplicationIcon } from "./ApplicationIcon";
import { PaneDivider, usePaneSize } from "./layout";
import type { JustWatched } from "./Library";
import { loadOpenWith } from "./open-with";
import { restartThreshold } from "./play-queue";
import type { QueuePosition } from "./play-queue";
import { PlayerCues, usePlayerCues } from "./PlayerCues";
import { SeekQueue } from "./seek-queue";
import { useStoredState } from "./stored-state";
import { lastKeptTime, trimChanged, trimNotice } from "./trim-range";
import type { TrimEdge, TrimRange } from "./trim-range";
import { Empty } from "./ui";
import { Menu } from "./Menu";
import type { ContextMenuRequest } from "./Menu";
import { useExitValue } from "./useExitValue";
import { useKeyframeScrub } from "./useKeyframeScrub";
import { usePlaybackFade } from "./usePlaybackFade";
import { usePlayerFullscreen } from "./usePlayerFullscreen";
import { useTrimSources } from "./useTrimSources";
import { reportWatched, trackWatched, useViewTracking } from "./useViewTracking";
import { watchSeek } from "./view-stats";
import { ClipStrip } from "./ClipStrip";
import { formatSize } from "./format";
import type { TrimMode } from "./ViewerPanels";
import { TrimActions, ViewerFileActions, ViewerNotes, ViewerPreview, ViewerSaving, ViewerTags } from "./ViewerPanels";
import { TrimSources } from "./TrimSources";
import { ViewerTransport } from "./ViewerTransport";

export interface StartRequest {
   clipId: string;
   time: number;
   play: boolean;
   at: number;
}

const holdMs = 350;
const nothingLoaded = { identity: "", url: "", clipVersion: "", path: "" };
const wheelStep = 100;

const autoAdvanceKey = "acroclip.player.autoAdvance";
const parseSwitch = (raw: string | null) => raw === "true";
const parseVolume = (raw: string | null) => {
   const volume = Number(raw ?? 1);
   return volume > 0 && volume <= 1 ? volume : 1;
};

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
   saving: { saving: SavingClip; lost: boolean } | null;
   queue: QueuePosition | null;
   autoplay: boolean;
   stepClip: (clip: Clip, play: boolean) => void;
   visible: boolean;
   run: Run;
   ask: Ask;
   trimRequest: { clipId: string; at: number } | null;
   startRequest: StartRequest | null;
   showClip: (id: string, start?: { time: number; play: boolean }) => void;
   left: (watched: JustWatched) => void;
   openLibrary: () => void;
}) {
   const layout = useRef<HTMLDivElement>(null);
   const sidebar = usePaneSize(layout, { key: "viewer.sidebar", initial: 300, min: 230, max: 420, reserve: 440, axis: "x" });
   const [contextMenu, setContextMenu] = useState<ContextMenuRequest | null>(null);
   useEffect(() => setContextMenu(null), [visible, clip?.id]);
   const [selectedVersion, setVersion] = useState<"original" | "shareable">("original");
   const version = clip?.originalMissing ? "shareable" : clip?.shareables.length ? selectedVersion : "original";
   const [shareId, setShareId] = useState("");
   const [url, setUrl] = useState("");
   const [creatingTagFor, setCreatingTagFor] = useState<string | null>(null);
   const [urlOwner, setUrlOwner] = useState("");
   const [urlGeneration, setUrlGeneration] = useState(0);
   const [loading, setLoading] = useState(false);
   const [playing, setPlaying] = useState(false);
   const [time, setTime] = useState(0);
   const [duration, setDuration] = useState(0);
   const [volume, setVolume] = useStoredState("acroclip.player.volume", parseVolume, String);
   const [muted, setMuted] = useStoredState("acroclip.player.muted", parseSwitch, String);
   const toggleMute = useCallback(() => setMuted((current) => !current), [setMuted]);
   const [controlsShown, setControlsShown] = useState(true);
   const controlsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
   const [track, setTrack] = useState<number[] | undefined>(undefined);
   const [loadedTracks, setLoadedTracks] = useState<number[] | undefined>(undefined);
   const [mixing, setMixing] = useState(false);
   const audible = useRef<number[] | undefined>(undefined);
   const [speed, setSpeed] = useState(1);
   // Reset during render, not in an effect, or the old position shows against the new length for a frame.
   const [shownClip, setShownClip] = useState(clip?.id);
   if (shownClip !== clip?.id) {
      setShownClip(clip?.id);
      setTime(0);
      setDuration(0);
      if (clip && visible) setLoading(true);
   }
   const [trim, setTrim] = useState<TrimRange | null>(null);
   const [trimMode, setTrimMode] = useState<TrimMode>("replace");
   // Keeps playing what was on screen while a trim saves, since the collection can report the new files before the trim returns.
   const [savingTrim, setSavingTrim] = useState<{ clipId: string; path: string } | null>(null);
   // Clicks can land before the state above renders, so a ref stops the second one.
   const savingRef = useRef(false);
   const trimRef = useRef(trim);
   useLayoutEffect(() => {
      trimRef.current = trim;
   }, [trim]);
   const trimSources = useTrimSources(clip, !!trim);
   const [revision, setRevision] = useState(0);
   const [target, setTarget] = useState(state.preferences.shareSizeMB);
   const [override, setOverride] = useState(false);
   const [mediaError, setMediaError] = useState("");
   const video = useRef<HTMLVideoElement>(null);
   const [seeker] = useState(() => new SeekQueue());
   const player = useRef<HTMLDivElement>(null);
   const fullscreen = usePlayerFullscreen(player);
   const stage = useRef<HTMLDivElement>(null);
   const frame = useRef<HTMLDivElement>(null);
   const details = useRef<HTMLDivElement>(null);
   const seek = useRef(0);
   const switching = useRef(false);
   const currentUrl = useRef("");
   const resume = useRef(false);
   const previousClip = useRef<string | undefined>(undefined);
   const autoplayRef = useRef(autoplay);
   useLayoutEffect(() => {
      autoplayRef.current = autoplay;
   }, [autoplay]);
   const [autoAdvance, setAutoAdvance] = useStoredState(autoAdvanceKey, parseSwitch, String);
   const reachedEnd = useRef(false);
   const stepDirection = useRef<-1 | 0 | 1>(0);
   // A video that is still loading is paused until it starts, so what it is about to do counts instead.
   const isPlaying = useCallback(() => {
      const media = video.current;
      return (!!media && !media.paused) || ((!media || switching.current) && resume.current);
   }, []);
   const stepBack = useCallback(() => {
      const media = video.current;
      const range = trimRef.current;
      const position = switching.current ? seek.current : (media?.currentTime ?? 0);
      if (media && (range || position > restartThreshold || !queue?.previous)) {
         const start = range?.start ?? 0;
         seeker.seek(start);
         seek.current = start;
         setTime(start);
         if (reachedEnd.current && media.paused) {
            reachedEnd.current = false;
            void media.play().catch(() => undefined);
         }
         return;
      }
      if (queue?.previous) {
         stepDirection.current = -1;
         stepClip(queue.previous, isPlaying());
      }
   }, [queue?.previous, stepClip, seeker, isPlaying]);
   const stepForward = useCallback(() => {
      if (!queue?.next || trimRef.current) return;
      stepDirection.current = 1;
      stepClip(queue.next, isPlaying());
   }, [queue?.next, stepClip, isPlaying]);
   const [stripOpen, setStripOpen] = useStoredState("acroclip.player.next-up", parseSwitch, String);
   const queueIndex = queue?.index ?? 0;
   const openFromStrip = useCallback(
      (next: Clip, index: number) => {
         stepDirection.current = index > queueIndex ? 1 : -1;
         stepClip(next, autoAdvance || isPlaying());
      },
      [queueIndex, stepClip, autoAdvance, isPlaying]
   );
   const trimming = !!trim;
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
   const watch = useViewTracking(visible, clip?.id, clip?.duration ?? 0, video, left);
   const shareable = clip?.shareables.find((item) => item.id === shareId) ?? clip?.shareables.at(-1);
   const shownShareable = version === "shareable" ? shareable : undefined;
   // Playback in the trim editor is editing, not watching. A shareable of one part starts partway into the clip.
   const trackPlayback = (media: HTMLVideoElement) => {
      if (!watch.current) return;
      if (trimRef.current) watchSeek(watch.current);
      else trackWatched(watch.current, media.currentTime + Math.max(0, (shownShareable?.part?.start ?? 0) - (clip?.untrimmed?.start ?? 0)));
   };
   // A trimmed clip is trimmed again on its untrimmed recording, with the handles where the current trim sits.
   const untrimmed = trim ? clip?.untrimmed : undefined;
   const filePath = version === "shareable" ? shareable?.path : clip?.path;
   const savingPath = savingTrim && savingTrim.clipId === clip?.id ? savingTrim.path : undefined;
   const path = savingPath ?? untrimmed?.path ?? filePath;
   const [compatiblePaths, setCompatiblePaths] = useState<ReadonlySet<string>>(() => new Set());
   const [trackCopyPaths, setTrackCopyPaths] = useState<ReadonlySet<string>>(() => new Set());
   const compatible = !!path && compatiblePaths.has(path);
   const nativeTrackSelection = nativeAudioTracks && !!path && !trackCopyPaths.has(path);
   // Chromium switches one audio track in place, so a mix plays from a copy prepared once the selection settles.
   const silent = trimSources.heard?.length === 0;
   const listening = silent ? undefined : trimSources.sources.length ? trimSources.heard : track;
   const mixTracks = version === "original" && listening && (listening.length > 1 || !nativeTrackSelection) ? listening : undefined;
   const [settledMix, setSettledMix] = useState<number[] | undefined>(undefined);
   useEffect(() => {
      if (!mixTracks) {
         setSettledMix(undefined);
         return;
      }
      const timer = setTimeout(() => setSettledMix(mixTracks), 150);
      return () => clearTimeout(timer);
   }, [mixTracks]);
   const requestedTrack = mixTracks ? settledMix : undefined;
   const mixSettling = !!mixTracks && settledMix !== mixTracks;
   const singleTrack = !mixTracks;
   const { tracks } = trimSources;
   const selectedTracks = listening ?? tracks.slice(0, 1).map((item) => item.index);
   const nativeTracks = singleTrack ? selectedTracks : selectedTracks.slice(0, 1);
   const playbackIdentity = JSON.stringify([clip?.id, path, version, compatible, revision]);
   const clipVersion = JSON.stringify([clip?.id, version, revision]);
   const loaded = useRef(nothingLoaded);
   const currentPlayback = useRef({ identity: playbackIdentity, generation: urlGeneration });
   useLayoutEffect(() => {
      currentPlayback.current = { identity: playbackIdentity, generation: urlGeneration };
   }, [playbackIdentity, urlGeneration]);
   const ownsMedia = (media: HTMLVideoElement) =>
      visible && urlOwner === currentPlayback.current.identity && urlGeneration === currentPlayback.current.generation && media.currentSrc === url;
   const [loudness, setLoudness] = useState<{ path: string; revision: number; levels: number[] } | null>(null);
   const clipPath = clip?.originalMissing ? undefined : (savingPath ?? untrimmed?.path ?? clip?.path);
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
   const shareableJobs = state.jobs.filter((item) => item.clipId === clip?.id && item.kind === "shareable" && ["queued", "running"].includes(item.state));
   // Buttons show only what the person started. Background updates still keep risky file actions locked.
   const job = shareableJobs.find((item) => !item.automatic);
   const trimJob = state.jobs.find((item) => item.clipId === clip?.id && item.kind === "trim" && ["queued", "running"].includes(item.state));
   useEffect(() => {
      if (previousClip.current !== clip?.id) {
         previousClip.current = clip?.id;
         seek.current = 0;
         setDuration(0);
         resume.current = autoplayRef.current;
         reachedEnd.current = false;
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
   // Show the keyframe the clip starts at. Its thumbnail is often a frame from elsewhere.
   const placeholder = useKeyframeScrub(clip ?? { id: "", thumbnail: "", width: 0, height: 0 }, visible && !!clip && clip.duration > 0, {
      eager: true,
      fit: "contain",
   });
   const { setPosition: placeAt } = placeholder;
   const clipLength = clip?.duration ?? 0;
   useEffect(() => placeAt(clipLength > 0 ? Math.min(1, Math.max(0, time / clipLength)) : null), [placeAt, time, clipLength]);
   useEffect(() => {
      if (visible && filePath) void loadOpenWith(filePath).catch(() => undefined);
   }, [visible, filePath]);
   // Runs after the reset above, so a clip opened from a moment starts there instead of at zero.
   const handledStart = useRef<number | undefined>(undefined);
   useEffect(() => {
      if (!visible || !startRequest || handledStart.current === startRequest.at || clip?.id !== startRequest.clipId) return;
      handledStart.current = startRequest.at;
      const time = Math.max(0, startRequest.time);
      seek.current = time;
      resume.current = startRequest.play;
      if (startRequest.play && watch.current) watch.current.guided = true;
      setTime(time);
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
         loaded.current = nothingLoaded;
         setPlaying(false);
         setUrlOwner("");
         video.current?.pause();
         if (document.fullscreenElement === player.current) void document.exitFullscreen().catch(() => undefined);
         resume.current = false;
         return;
      }
      if (!path) {
         loaded.current = nothingLoaded;
         setUrl("");
         setUrlOwner("");
         setLoading(false);
         setMediaError("");
         return;
      }
      let disposed = false;
      const requestId = crypto.randomUUID();
      const swap = loaded.current.identity === playbackIdentity && !!loaded.current.url;
      if (swap) setMixing(true);
      else {
         // A rename or move gives the clip on screen a new path. Keep its place and whether it was playing.
         if (loaded.current.url && loaded.current.clipVersion === clipVersion && loaded.current.path !== path) rememberPlayback();
         // Coming back to this file before another one loaded has to start it again, not count as a track switch.
         loaded.current = nothingLoaded;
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
            // A new address stops the old footage being reused after a trim replaced the file.
            const result = revision ? `${prepared}?revision=${revision}` : prepared;
            if (disposed) return;
            setMediaError("");
            if (currentUrl.current === result) {
               switching.current = false;
               if (swap) {
                  if (requestedTrack) audible.current = requestedTrack;
                  setLoadedTracks(requestedTrack);
                  setUrlOwner(playbackIdentity);
                  return;
               }
               const media = video.current;
               if (media && media.readyState >= HTMLMediaElement.HAVE_METADATA && Math.abs(media.currentTime - seek.current) > 0.25)
                  seeker.seekNow(seek.current);
               if (resume.current) void video.current?.play().catch(() => undefined);
            } else if (swap) {
               rememberPlayback();
               fade.hold();
               switching.current = true;
            }
            currentUrl.current = result;
            loaded.current = { identity: playbackIdentity, url: result, clipVersion, path };
            if (requestedTrack) audible.current = requestedTrack;
            setLoadedTracks(requestedTrack);
            setUrl(result);
            setUrlOwner(playbackIdentity);
            setUrlGeneration((value) => value + 1);
         } catch (error) {
            if (disposed) return;
            if (swap) {
               reportFeedback({ kind: "notice", message: `Couldn't switch audio tracks. ${describeError(error)}`, error: true });
               if (!trimRef.current) setTrack(audible.current);
               return;
            }
            loaded.current = nothingLoaded;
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
   useEffect(() => {
      const media = video.current;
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
      if (selectAudioTracks(mediaAudioTracks(media), tracks, nativeTracks)) audible.current = nativeTracks;
      else if (path) setTrackCopyPaths((paths) => new Set(paths).add(path));
      // nativeTracks follows listening and tracks, and ownsMedia follows the url state.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [listening, tracks, url, urlOwner, urlGeneration, version, nativeTrackSelection, singleTrack, loadedTracks, path]);

   const rememberPlayback = () => {
      if (!switching.current) {
         seek.current = video.current?.currentTime ?? time;
         resume.current = !!video.current && !video.current.paused;
      }
   };
   const showFile = (shareableId: string | undefined) => {
      rememberPlayback();
      setVersion(shareableId ? "shareable" : "original");
      if (shareableId) setShareId(shareableId);
   };
   const changeTrack = (value: number[]) => setTrack(value);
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
            const last = lastKeptTime(trim);
            seeker.seekNow(last);
            seek.current = last;
            setTime(last);
         } else frame = requestAnimationFrame(watch);
      };
      frame = requestAnimationFrame(watch);
      return () => cancelAnimationFrame(frame);
   }, [trim, playing, url, seeker]);
   const clipDuration = duration || untrimmed?.duration || clip?.duration || 0;
   const trimBase = untrimmed ? { start: untrimmed.start, end: untrimmed.end } : { start: 0, end: clipDuration };
   const trimEdited = !!trim && !!clip && (trimChanged(trim, trimBase, clip.frameRate) || trimSources.changed);
   const trimAvailable = !!clip && !clip.originalMissing && clipDuration > 0 && !trimJob;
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
   const startTrim = useCallback((): TrimRange | undefined => {
      if (!clip || clip.originalMissing || trimJob) return;
      rememberPlayback();
      setVersion("original");
      setTrimMode("replace");
      const kept = clip.untrimmed;
      const range = kept
         ? { start: kept.start, end: kept.end }
         : { start: 0, end: video.current && version === "original" && Number.isFinite(video.current.duration) ? video.current.duration : clip.duration };
      if (kept) {
         seek.current = Math.min(kept.end, kept.start + seek.current);
         setTime(seek.current);
         setDuration(kept.duration);
      }
      setTrim(range);
      trimSources.reset();
      return range;
      // rememberPlayback reads refs only, and reset follows the clip.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [clip, version, trimJob]);
   const stopTrim = useCallback(() => {
      const kept = trimRef.current ? clip?.untrimmed : undefined;
      if (kept) {
         rememberPlayback();
         seek.current = Math.min(kept.end - kept.start, Math.max(0, seek.current - kept.start));
         setTime(seek.current);
         setDuration(0);
      }
      setTrim(null);
      // rememberPlayback reads refs only.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [clip?.untrimmed]);
   const handledTrimRequest = useRef<number | undefined>(undefined);
   useEffect(() => {
      if (!visible || !trimRequest || handledTrimRequest.current === trimRequest.at || clip?.id !== trimRequest.clipId) return;
      handledTrimRequest.current = trimRequest.at;
      startTrim();
   }, [visible, trimRequest, clip?.id, startTrim]);
   // Like AttaCut's A and D: cut off everything before or after the playhead, opening the trim first when needed.
   const trimAtPlayhead = useCallback(
      (edge: TrimEdge) => {
         if (trimJob || savingTrim) return;
         const media = video.current;
         const open = trimRef.current;
         const range = open ?? startTrim();
         if (!range) return;
         const position = open && media ? (seeker.pendingTime() ?? media.currentTime) : seek.current;
         if (position <= range.start || position >= range.end) return;
         setTrim(edge === "start" ? { start: position, end: range.end } : { start: range.start, end: position });
      },
      [trimJob, savingTrim, startTrim, seeker]
   );
   const changeTrimRange = (next: TrimRange, edge: TrimEdge) => {
      setTrim(next);
      const media = video.current;
      if (!media) return;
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
      if (trimMode === "share") {
         if (!clip || !trim || trimJob || job) return;
         const part = trimEdited ? { ...trim, off: [...trimSources.off] } : undefined;
         if (!part && !targetAllowed) return;
         stopTrim();
         void run(() => api.createShareable(clip.id, override ? target : undefined, part), { key: `shareable:${clip.id}` });
         return;
      }
      if (!clip || !trim || trimJob || savingRef.current || !path || !trimEdited) return;
      const clipId = clip.id,
         mode = trimMode;
      savingRef.current = true;
      setSavingTrim({ clipId, path });
      void run(
         async () => {
            const result = await api
               .trimClip(clipId, trim.start, trim.end, mode, [...trimSources.off])
               .catch((error: unknown) => {
                  setSavingTrim(null);
                  throw error;
               })
               .finally(() => (savingRef.current = false));
            // Cleared with the rest of the trim's state, so the player switches files once.
            setSavingTrim(null);
            if (!result || currentClip.current !== clipId) return;
            const media = video.current;
            const position = media?.currentTime ?? seek.current;
            const at = result.restored ? position : Math.max(0, position - result.start);
            const playing = !!media && !media.paused;
            setTrim(null);
            // The clip's tracks can have changed, so a track picked before the trim may be another one now.
            setTrack(undefined);
            const notice = trimNotice(result);
            if (notice) reportFeedback({ kind: "notice", message: notice, error: false });
            if (mode === "copy") showClip(result.clipId, { time: at, play: playing });
            else {
               seek.current = at;
               resume.current = playing;
               setTime(at);
               setDuration(0);
               setRevision((value) => value + 1);
            }
         },
         { key: `trim:${clipId}` }
      );
   };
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
   const create = useCallback(() => {
      if (clip && targetAllowed && !clip.originalMissing && !job && !trimJob && !trim)
         void run(() => api.createShareable(clip.id, shareTarget), { key: `shareable:${clip.id}` });
   }, [clip, targetAllowed, job, trimJob, trim, run, shareTarget]);
   const sendable = clip && readyToSend(clip, shareTarget);
   const share = useCallback(() => {
      if (!sendable) return create();
      void run(async () => {
         await api.copyFile(sendable.path);
         reportFeedback({ kind: "notice", message: copiedMessage(sendable), error: false });
      });
   }, [sendable, create, run]);
   const remove = useCallback(
      async (shareableId?: string, scope?: "shareables") => {
         if (!clip) return;
         const watching = isPlaying() || reachedEnd.current;
         const next = queue?.next ?? queue?.previous;
         const moveOn = () => {
            if (!next) return openLibrary();
            stepDirection.current = queue?.next ? 1 : -1;
            stepClip(next, watching);
         };
         await run(async () => {
            const whole = !shareableId && !scope;
            // Stepping first keeps the player from going blank once the clip is gone.
            if (whole && next) {
               moveOn();
               try {
                  await api.deleteClip(clip.id);
               } catch (error) {
                  stepClip(clip, watching);
                  throw error;
               }
               return;
            }
            await api.deleteClip(clip.id, shareableId, scope);
            const left = (await api.state()).clips.find((item) => item.id === clip.id);
            if (!left) moveOn();
            else if (!left.shareables.some((item) => item.id === shareable?.id)) setVersion("original");
         });
      },
      [clip, run, shareable?.id, queue, openLibrary, stepClip, isPlaying]
   );
   const cues = usePlayerCues();
   const { showFlash, showSkip, showLevel } = cues;
   const toggleWithFlash = () => {
      const media = video.current;
      if (!media) return;
      showFlash(media.paused);
      toggle();
   };
   // Read from a ref so fast key repeats each build on the last step.
   const audio = useRef({ volume, muted });
   useLayoutEffect(() => {
      audio.current = { volume, muted };
   }, [volume, muted]);
   const changeVolume = useCallback(
      (step: number) => {
         const current = audio.current;
         const next = current.muted ? (step > 0 ? current.volume : 0) : Math.round(Math.min(1, Math.max(0, current.volume + step)) * 100) / 100;
         audio.current = next <= 0 ? { ...current, muted: true } : { volume: next, muted: false };
         if (audio.current.volume === current.volume && audio.current.muted === current.muted) return;
         setVolume(audio.current.volume);
         setMuted(audio.current.muted);
         showLevel(Math.round(next * 100));
      },
      [showLevel, setMuted, setVolume]
   );
   const wheel = useRef(0);
   const wheelVolume = (event: WheelEvent<HTMLDivElement>) => {
      if (event.ctrlKey || !url || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      wheel.current += event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
      if (Math.sign(wheel.current) !== Math.sign(event.deltaY)) wheel.current = event.deltaY;
      while (Math.abs(wheel.current) >= wheelStep) {
         changeVolume(wheel.current < 0 ? 0.05 : -0.05);
         wheel.current -= Math.sign(wheel.current) * wheelStep;
      }
   };
   const [boosted, setBoosted] = useState(false);
   const boostPresence = useExitValue(boosted ? Math.max(2, speed) : null, 200);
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
   const lastKey = useRef<{ code: string; at: number } | null>(null);
   const heldKey = useRef("");
   useEffect(() => {
      if (!visible) return;
      const down = (event: KeyboardEvent) => {
         if (!event.repeat) lastKey.current = { code: event.code, at: performance.now() };
         else if (event.code === heldKey.current) {
            event.preventDefault();
            markShortcut(event);
         }
      };
      window.addEventListener("keydown", down, true);
      return () => window.removeEventListener("keydown", down, true);
   }, [visible]);
   const holdKey = useCallback(
      (code: string, node: HTMLVideoElement) => {
         heldKey.current = code;
         window.clearTimeout(hold.current.timer);
         hold.current.timer = window.setTimeout(() => {
            hold.current.timer = undefined;
            if (node.paused) return;
            hold.current.boosted = true;
            node.playbackRate = Math.max(2, speed);
            setBoosted(true);
         }, holdMs);
         const release = (event: KeyboardEvent) => {
            if (event.type === "keyup" && event.code !== code) return;
            heldKey.current = "";
            window.removeEventListener("keyup", release);
            window.removeEventListener("blur", release as unknown as EventListener);
            if (endHold() || event.type === "blur") return;
            showFlash(node.paused);
            if (node.paused) void run(() => play(node));
            else node.pause();
         };
         window.addEventListener("keyup", release);
         window.addEventListener("blur", release as unknown as EventListener);
      },
      [speed, endHold, run, play, showFlash]
   );
   // The second click of a double-click that opened this clip from the library lands on the video. It isn't meant for it.
   const press = useRef({ at: 0, paired: false });
   useEffect(() => {
      if (!visible || !trim || trimJob) return;
      const key = (event: KeyboardEvent) => {
         if (event.key !== "Escape" || event.defaultPrevented || document.querySelector(".select-menu,.menu,[role=dialog]")) return;
         if (document.fullscreenElement) return;
         stopTrim();
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
   }, [visible, trim, trimJob, stopTrim]);
   useEffect(() => {
      if (!visible) return;
      const command = (event: Event) => {
         const id = (event as CustomEvent<string>).detail,
            node = video.current;
         if (id === "deleteClip") {
            if (!trim && !trimJob && !job) void remove();
            return;
         }
         if (!clip || !node) return;
         if (id === "playPause") {
            const key = lastKey.current;
            if (key && !node.paused && performance.now() - key.at < 50) {
               holdKey(key.code, node);
               return;
            }
            showFlash(node.paused);
            if (node.paused) void run(() => play(node));
            else node.pause();
         } else if (id === "frameBack" || id === "frameForward") {
            node.pause();
            const from = seeker.pendingTime() ?? node.currentTime;
            const step = 1 / (clip.frameRate && clip.frameRate > 0 ? clip.frameRate : 60);
            seekTo(Math.min(Number.isFinite(node.duration) ? node.duration : from, Math.max(0, from + (id === "frameBack" ? -step : step))));
         } else if (id === "seekBack" || (id === "seekForward" && Number.isFinite(node.duration))) {
            const from = seeker.pendingTime() ?? node.currentTime;
            const moved = seekTo(id === "seekBack" ? Math.max(0, from - 5) : Math.min(node.duration, from + 5)) - from;
            if (Math.abs(moved) >= 0.05) showSkip(moved);
         } else if (id === "volumeUp" || id === "volumeDown") changeVolume(id === "volumeUp" ? 0.05 : -0.05);
         else if (id === "mutePlayback") toggleMute();
         else if (id === "previousClip") stepBack();
         else if (id === "nextClip") stepForward();
         else if (id === "trimLeft" || id === "trimRight") trimAtPlayhead(id === "trimLeft" ? "start" : "end");
         else if (id === "fullscreen" && player.current)
            void run(() => (document.fullscreenElement ? document.exitFullscreen() : player.current!.requestFullscreen()));
         else if (id === "createShareable") share();
         else if (id === "showFile" && path) void run(() => api.reveal(path));
         else if (id === "copyFile" && path && !window.getSelection()?.toString()) void copyShown(true);
      };
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, [
      visible,
      clip,
      share,
      remove,
      trim,
      trimJob,
      job,
      path,
      run,
      toggleMute,
      stepBack,
      stepForward,
      play,
      seekTo,
      copyShown,
      seeker,
      showFlash,
      showSkip,
      changeVolume,
      holdKey,
      trimAtPlayhead,
   ]);
   useEffect(() => {
      if (video.current) {
         video.current.volume = volume;
         video.current.muted = muted || silent;
      }
   }, [volume, muted, silent, url]);
   useEffect(() => {
      if (video.current) {
         video.current.defaultPlaybackRate = speed;
         video.current.playbackRate = speed;
         video.current.preservesPitch = true;
      }
   }, [speed, url]);
   const hideControls = useCallback(() => {
      const root = player.current;
      const keyboardFocus = document.documentElement.hasAttribute("data-keyboard") && root?.querySelector(".player-controls")?.contains(document.activeElement);
      const popup = root?.querySelector(".select-menu,.menu,[role=dialog],.player-volume-control[data-open]");
      if (!keyboardFocus && !popup) setControlsShown(false);
   }, []);
   const wakeControls = useCallback(() => {
      clearTimeout(controlsTimer.current);
      setControlsShown(true);
      if (fullscreen && playing) controlsTimer.current = setTimeout(hideControls, 2200);
   }, [fullscreen, playing, hideControls]);
   useEffect(() => {
      wakeControls();
      return () => clearTimeout(controlsTimer.current);
   }, [wakeControls]);
   // Clips slide past each other opaque. Blending them as they pass made a double exposure.
   const steppedClip = useRef(clip?.id);
   useLayoutEffect(() => {
      if (steppedClip.current === clip?.id) return;
      steppedClip.current = clip?.id;
      const direction = stepDirection.current;
      stepDirection.current = 0;
      if (!direction || !visible || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const easing = "cubic-bezier(.22,.8,.3,1)";
      const push = { duration: 320, easing };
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
         details.current?.animate([{ opacity: 0 }, { opacity: 1 }], push),
      ];
      return () => {
         for (const animation of animations) animation?.cancel();
      };
      // fade.outgoing is a ref.
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [clip?.id, visible]);

   if (!clip && saving) return <ViewerSaving layout={layout} sidebar={sidebar} saving={saving} openLibrary={openLibrary} />;
   if (!clip)
      return (
         <div className="viewer-page" ref={layout}>
            <Empty icon={<Film size={40} />} title={emptyTitles.player} detail="Open a clip from the library to play it here." />
         </div>
      );
   const sourceName = capturedApplicationName(clip.source);
   const shownSize = clip.originalMissing ? (shownShareable?.size ?? 0) : clip.size;
   const setThumbnail = () => {
      const time = seeker.pendingTime() ?? video.current?.currentTime ?? 0;
      // Seeking lands on the first frame from the time given, so aim between the shown frame and the one before it.
      const frame = 1 / (clip.frameRate || 60);
      const at = Math.max(0, time - frame / 2);
      // Setting the frame it already shows takes it back to the automatic one, so there's no second menu item for that.
      const reset = clip.cover !== undefined && Math.abs(clip.cover - at) < frame / 2;
      void run(async () => {
         await api.setCover(clip.id, reset ? null : at);
         reportFeedback({ kind: "notice", message: reset ? "Thumbnail set back to automatic" : "Thumbnail set", error: false });
      });
   };
   return (
      <div className="viewer-page" ref={layout}>
         <aside className="viewer-sidebar" style={{ width: sidebar.size }}>
            <div className="viewer-sidebar-scroll" ref={details}>
               <header className="viewer-title">
                  <ClipName
                     key={clip.id}
                     name={clip.name}
                     disabled={!!clip.originalMissing || shareableJobs.length > 0 || !!trimJob}
                     rename={(name) => run(() => api.renameClip(clip.id, name))}
                  />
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
                        busy={shareableJobs.length > 0 || !!trimJob}
                        creating={!!job}
                        sendable={sendable}
                        canCreate={targetAllowed && !trim}
                        ask={ask}
                        run={run}
                        create={create}
                        trim={trimAvailable && !trim ? startTrim : undefined}
                        openPath={path}
                        remove={(shareableId, scope) => void remove(shareableId, scope)}
                        preview={trim ? undefined : showFile}
                        setThumbnail={version !== "original" || trim || clip.originalMissing || !url ? undefined : setThumbnail}
                     />
                  </Menu>
                  <div className="viewer-metadata">
                     {sourceName && clip.applicationId && state.applicationIcons[clip.applicationId] && (
                        <ApplicationIcon src={state.applicationIcons[clip.applicationId]} size={14} />
                     )}
                     {sourceName && (
                        <span className="source-label truncate" data-tooltip={clip.source} data-tooltip-overflow="">
                           {sourceName}
                        </span>
                     )}
                     <time dateTime={new Date(clip.createdAt).toISOString()}>
                        {new Date(clip.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                     </time>
                     {shownSize > 0 && <span className="viewer-size tabular">{formatSize(shownSize)}</span>}
                  </div>
                  <ViewerTags key={`tags:${clip.id}`} clip={clip} categories={state.categories} run={run} createTag={() => setCreatingTagFor(clip.id)} />
                  <ViewerPreview
                     key={`preview:${clip.id}`}
                     clip={clip}
                     shareable={clip.originalMissing ? undefined : shownShareable}
                     back={() => showFile(undefined)}
                  />
               </header>
               {clip.originalMissing && (
                  <p className="field-detail" role="status">
                     Clip missing or changed. Your shareables are still available.
                  </p>
               )}
               <ViewerNotes key={`notes:${clip.id}`} notes={clip.notes ?? ""} save={(notes) => run(() => api.setNotes(clip.id, notes))} />
            </div>
            <div className="viewer-sidebar-bottom">
               <div className="viewer-bottom-layer" ref={bottomLayer}>
                  {trimLayer ? (
                     <TrimActions
                        trimmed={!trim || (trimMode === "share" && targetAllowed) || trimEdited}
                        sources={
                           trimSources.sources.length > 0 && (
                              <TrimSources choice={trimSources} disabled={!!trimJob || !!savingPath} pending={mixing || mixSettling} />
                           )
                        }
                        shareSize={job ? undefined : shareTarget}
                        mode={trimMode}
                        onMode={setTrimMode}
                        job={trimJob}
                        saving={!!savingPath}
                        onSave={saveTrim}
                        onCancel={stopTrim}
                        onCancelJob={(id) => void run(() => api.cancelJob(id))}
                     />
                  ) : (
                     <ViewerFileActions
                        clip={clip}
                        version={version}
                        path={path}
                        run={run}
                        copyShown={copyShown}
                        trimAvailable={trimAvailable}
                        startTrim={startTrim}
                        job={job}
                        sendable={sendable}
                        defaultTarget={state.preferences.shareSizeMB}
                        target={target}
                        override={override}
                        setTarget={setTarget}
                        setOverride={setOverride}
                        share={share}
                     />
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
            onPointerLeave={() => {
               if (!fullscreen || !playing) return;
               clearTimeout(controlsTimer.current);
               hideControls();
            }}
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
               <div className="player-frame" ref={frame}>
                  {/* The previous clip's thumbnail never stands in while a new one loads. */}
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
                        {...fileDragProps(filePath)}
                        src={url}
                        onLoadedMetadata={(event) => {
                           const media = event.currentTarget;
                           if (!ownsMedia(media)) return;
                           // Chromium drops video it cannot decode, such as HEVC, and keeps the audio. Convert it instead.
                           if (!media.videoWidth && path && !compatible) {
                              setCompatiblePaths((paths) => new Set(paths).add(path));
                              return;
                           }
                           const toggles = version === "original" && nativeTrackSelection && !loadedTracks ? mediaAudioTracks(media) : undefined;
                           if (toggles) {
                              if (selectAudioTracks(toggles, tracks, nativeTracks)) audible.current = nativeTracks;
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
                           media.muted = muted || silent;
                           if (resume.current) void media.play().catch(() => undefined);
                        }}
                        onTimeUpdate={(event) => {
                           if (switching.current || !ownsMedia(event.currentTarget)) return;
                           seek.current = event.currentTarget.currentTime;
                           if (!event.currentTarget.paused) trackPlayback(event.currentTarget);
                        }}
                        onSeeking={() => watch.current && watchSeek(watch.current)}
                        onPlay={(event) => {
                           reachedEnd.current = false;
                           if (ownsMedia(event.currentTarget)) setPlaying(true);
                        }}
                        onPause={(event) => {
                           if (!ownsMedia(event.currentTarget)) return;
                           setPlaying(false);
                           if (watch.current) reportWatched(watch.current);
                        }}
                        onEnded={(event) => {
                           if (!ownsMedia(event.currentTarget)) return;
                           trackPlayback(event.currentTarget);
                           resume.current = false;
                           reachedEnd.current = true;
                           setPlaying(false);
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
                     !loading &&
                     (mediaError || clip.originalMissing) && (
                        <Empty
                           icon={<FileWarning size={38} />}
                           title={mediaError ? "Playback unavailable" : "Clip unavailable"}
                           detail={mediaError || "The clip is missing or changed. Locate it in your collection folder."}
                        />
                     )
                  )}
               </div>
               <PlayerCues cues={cues} boost={boostPresence} />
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
               tracks={trimSources.sources.length ? undefined : version === "original" ? tracks : clip.tracks.length ? [{ index: -1, title: "Master" }] : []}
               track={version === "original" ? selectedTracks : clip.tracks.length ? [-1] : []}
               tracksPending={version === "original" && (mixing || mixSettling)}
               speed={speed}
               onSpeed={setSpeed}
               disabled={!url || loading}
               fullscreen={fullscreen}
               onToggle={toggle}
               previousTitle={trim ? undefined : queue?.previous?.name}
               nextTitle={trim ? undefined : queue?.next?.name}
               stripOpen={stripOpen}
               onStripOpen={setStripOpen}
               queueLabel={queue && queue.total > 1 ? `${queue.label} · ${queue.index + 1} of ${queue.total}` : ""}
               autoAdvance={autoAdvance}
               onAutoAdvance={setAutoAdvance}
               onPrevious={stepBack}
               onNext={stepForward}
               loudness={loudnessCurrent ? loudness.levels : undefined}
               preview={clip}
               scrubPreview={!untrimmed}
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
            {queue && queue.total > 1 && (
               <div className="fold clip-strip-fold" data-open={stripOpen || undefined} inert={!stripOpen} aria-hidden={!stripOpen}>
                  <div>
                     <ClipStrip clips={queue.clips} index={queue.index} disabled={!!trim} open={openFromStrip} />
                  </div>
               </div>
            )}
         </div>
         {creatingTagFor !== null && <CategoryEditor clipId={creatingTagFor} close={() => setCreatingTagFor(null)} run={run} />}
      </div>
   );
}
