import {
   AppWindow,
   Circle,
   CirclePause,
   CircleStop,
   Clapperboard,
   Gamepad2,
   LoaderCircle,
   Monitor,
   MoreHorizontal,
   RefreshCw,
   ScreenShare,
} from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { portalWindowId, previewCaptureSource, selectedCaptureSource, sourceChoices } from "../../shared/capture-policy";
import { bindingFor, clipLengthLabel, formatBinding } from "../../shared/shortcuts";
import type { AppState, CaptureSource, GameCandidate, Preferences, RecordingCapabilities, SourceKind } from "../../shared/types";
import { AdditionalAudio } from "./AdditionalAudio";
import { ApplicationIcon } from "./ApplicationIcon";
import { AudioListening } from "./AudioListening";
import { autoCapturePresentation } from "./auto-capture-presentation";
import type { Run } from "./desktop";
import { api, describeError, reportFeedback } from "./desktop";
import { panelMinimum } from "./dock-layout";
import { DockGrip, DockOverlay, useDock } from "./DockLayout";
import { MotionList } from "./MotionList";
import { SelectionIndicator } from "./SelectionIndicator";
import { SharedSource } from "./SharedSource";
import { Button, ContextHeader, Empty, Field, Menu, MenuItem, Segmented, Select } from "./ui";
import { useApplicationColors } from "./useApplicationColors";
import { useDirectionalContent } from "./useDirectionalContent";
import { useSourcePreview } from "./useSourcePreview";
import { useVerticalMixer } from "./useVerticalMixer";
import { savePreferencesConfirmed } from "./capture-restart";
import type { Ask } from "./Dialog";

const sourceCountKey = "acroclip.capture.source-counts";
const sourceSkeletonWidths = [64, 46, 72, 54, 60];
function sourceSkeletonRows(kind: SourceKind): number {
   try {
      const counts: unknown = JSON.parse(localStorage.getItem(sourceCountKey) ?? "null");
      const count = counts && typeof counts === "object" && kind in counts ? (counts as Record<string, unknown>)[kind] : undefined;
      return typeof count === "number" && Number.isFinite(count) ? Math.max(1, Math.min(8, Math.round(count))) : 2;
   } catch {
      return 2;
   }
}
function rememberSourceCounts(sources: readonly CaptureSource[]): void {
   const counts = { screen: 0, app: 0 };
   for (const source of sources) counts[source.kind]++;
   try {
      localStorage.setItem(sourceCountKey, JSON.stringify(counts));
   } catch {}
}

export function Recording({
   state,
   visible,
   background,
   run,
   pulse,
   openGames,
   ask,
}: {
   state: Pick<AppState, "preferences" | "recorder" | "platform">;
   visible: boolean;
   background: boolean;
   run: Run;
   pulse: number;
   openGames: () => void;
   ask: Ask;
}) {
   const layout = useRef<HTMLDivElement>(null);
   const sourceContent = useRef<HTMLDivElement>(null);
   const sourceIndex = ["screen", "app", "auto"].indexOf(state.preferences.sourceKind);
   useDirectionalContent(sourceContent, state.preferences.sourceKind, sourceIndex, visible);
   const verticalMixer = useVerticalMixer();
   const minimums = useMemo(() => (verticalMixer ? { ...panelMinimum, mixer: { width: 200, height: 250 } } : panelMinimum), [verticalMixer]);
   const dock = useDock(layout, minimums);
   const [sourcePhase, setSourcePhase] = useState<"loading" | "ready" | "error">("loading");
   const [sourceRequest, setSourceRequest] = useState(0);
   const [choosing, setChoosing] = useState<"screen" | "app" | null>(null);
   const [sources, setSources] = useState<CaptureSource[]>([]);
   const knownSources = useRef<CaptureSource[]>([]);
   const [capabilities, setCapabilities] = useState<RecordingCapabilities | null>(null);
   const gameScope = JSON.stringify([state.preferences.sourceKind, visible, state.preferences.customGames]);
   const [gameScan, setGameScan] = useState<{ scope: string; games: GameCandidate[]; loaded: boolean }>({ scope: gameScope, games: [], loaded: false });
   if (gameScan.scope !== gameScope) setGameScan({ scope: gameScope, games: [], loaded: false });
   const games = gameScan.scope === gameScope ? gameScan.games : [];
   const gamesLoaded = gameScan.scope === gameScope && gameScan.loaded;
   const [saving, setSaving] = useState(false);
   const [pulsing, setPulsing] = useState(false);
   const latestPreferences = useRef(state.preferences);
   latestPreferences.current = state.preferences;
   const recorderState = useRef(state.recorder.state);
   recorderState.current = state.recorder.state;
   const saveValue = async (value: Preferences) => {
      const next = await savePreferencesConfirmed(latestPreferences.current, value, recorderState.current, ask);
      if (next) latestPreferences.current = next.preferences;
      return next;
   };
   const writes = useRef(Promise.resolve());
   const pendingPreferences = useRef<Array<Partial<Preferences> | ((current: Preferences) => Partial<Preferences>)>>([]);
   const writingPreferences = useRef(false);
   const [monitorError, setMonitorError] = useState("");
   const [monitorSetupError, setMonitorSetupError] = useState("");
   const active = state.recorder.state === "recording" || state.recorder.state === "waiting";
   // Refreshes enumerate windows or spawn the helper, so they run only while the page may be seen.
   const live = visible && !background;
   const auto = autoCapturePresentation(games, state.recorder, gamesLoaded);
   const findingGames = auto.finding;
   useEffect(() => {
      if (!visible) return;
      return api.onEvent((event) => {
         if (event.type === "capture-sources") {
            knownSources.current = event.sources;
            setSources(event.sources);
         }
         if (event.type === "audio-monitor") {
            setMonitorError(event.monitorError);
         }
      });
   }, [visible, active]);
   const detectedGame = auto.game;
   const detectedSource = detectedGame ? sources.find((item) => item.id.split(":")[1] === detectedGame.id.split(":")[1]) : undefined;
   const detectedName = auto.name;
   const captureAudioKind =
      state.preferences.sourceKind === "auto"
         ? active
            ? (state.recorder.bufferedSourceKind ?? state.recorder.sourceKind)
            : detectedGame
              ? "app"
              : state.preferences.desktopFallback
                ? "screen"
                : "waiting"
         : // The desktop shares a window without saying whose it is, so it records with all desktop audio.
           state.preferences.sourceId === portalWindowId && state.preferences.sourceKind === "app"
           ? "screen"
           : state.preferences.sourceKind;
   const source =
      state.preferences.sourceKind === "auto" && (findingGames || (state.recorder.sourceKind === "app" && !auto.previewApplication))
         ? undefined
         : previewCaptureSource(sources, state.preferences, state.recorder);
   const sourceIcons = useMemo(
      () => Object.fromEntries(sources.filter((item) => item.applicationId && item.appIcon).map((item) => [item.applicationId!, item.appIcon!])),
      [sources]
   );
   const sourceColors = useApplicationColors(sourceIcons, visible);
   const sourceColor = sourceColors[source?.applicationId ?? ""];
   const fallbackScreen = selectedCaptureSource(sources, { sourceKind: "screen", sourceId: state.preferences.sourceId });
   const kindSources = useMemo(() => sources.filter((item) => item.kind === state.preferences.sourceKind), [sources, state.preferences.sourceKind]);
   const selectableSources = useMemo(() => kindSources.filter((item) => !item.picker), [kindSources]);
   const shared = kindSources.find((item) => item.picker);
   const captureAvailable = state.preferences.sourceKind === "auto" || !!source;
   const recordShortcut = bindingFor(state.preferences, active ? "stopRecording" : "startRecording") || bindingFor(state.preferences, "toggleRecording");
   const wayland = !!capabilities?.captureBackend;
   const recorderPreview = wayland && capabilities?.nativePreview === true;
   const previewUnavailable = (wayland || !!source?.picker) && !recorderPreview;
   const picking = choosing ?? (active && state.recorder.portalPicking ? (source?.kind ?? "screen") : null);
   const pickerPrompt = !source?.picker
      ? null
      : picking === source.kind
        ? "open"
        : active
          ? null
          : source.picker === "choose" || source.picker === "lost"
            ? "ask"
            : source.picker === "remembered"
              ? source.kind === "screen"
                 ? "restoring"
                 : "reconnect"
              : null;
   const idlePreview =
      capabilities?.captureBackend === "wayland-direct"
         ? source?.kind === "screen" || capabilities.applicationBackend === "wayland"
         : source?.picker === "shared" || (source?.kind === "app" && !source.picker);
   const previewWaiting = !!pickerPrompt || (recorderPreview && (active ? state.recorder.state !== "recording" : !idlePreview));
   const nativeScreenPreview = state.platform === "win32" && source?.kind === "screen";
   const previewPaused = visible && background && !!source && !previewUnavailable && !previewWaiting && state.preferences.setupComplete;
   const preview = useSourcePreview(
      previewUnavailable || previewWaiting ? undefined : source?.id,
      live && state.preferences.setupComplete,
      nativeScreenPreview,
      state.preferences.collection,
      String(source?.processId ?? ""),
      recorderPreview
   );
   useEffect(() => {
      if (!live || state.preferences.sourceKind !== "auto" || !state.recorder.supported) return;
      let disposed = false;
      const update = async () => {
         try {
            const candidates = await api.games();
            if (!disposed) {
               setGameScan((current) =>
                  current.scope !== gameScope || (current.loaded && JSON.stringify(current.games) === JSON.stringify(candidates))
                     ? current
                     : { scope: gameScope, games: candidates, loaded: true }
               );
            }
         } catch {
            /* The recorder reports connection failures separately. */
         }
      };
      void update();
      const timer = window.setInterval(() => void update(), 1000);
      return () => {
         disposed = true;
         window.clearInterval(timer);
      };
   }, [live, state.preferences.sourceKind, state.preferences.customGames, state.recorder.supported, gameScope]);
   useEffect(() => {
      if (!visible) return;
      let gone = false;
      void api
         .recordingCapabilities()
         .then((result) => {
            if (!gone) setCapabilities(result);
         })
         .catch(() => undefined);
      return () => {
         gone = true;
      };
   }, [visible, sourceRequest]);
   useEffect(() => {
      if (!live) return;
      let gone = false;
      let fetching = false;
      const fetch = async () => {
         if (fetching) return;
         fetching = true;
         if (!knownSources.current.length) setSourcePhase("loading");
         try {
            const result = await api.sources();
            if (!gone) {
               knownSources.current = result;
               setSources((current) => (JSON.stringify(current) === JSON.stringify(result) ? current : result));
               setSourcePhase("ready");
               rememberSourceCounts(result);
            }
         } catch {
            if (!gone) setSourcePhase("error");
         } finally {
            fetching = false;
         }
      };
      void fetch();
      const focus = () => void fetch();
      window.addEventListener("focus", focus);
      const timer = window.setInterval(() => {
         if (!document.hidden) void fetch();
      }, 2000);
      return () => {
         gone = true;
         window.removeEventListener("focus", focus);
         window.clearInterval(timer);
      };
   }, [live, sourceRequest]);
   useEffect(() => {
      if (!pulse) return;
      setPulsing(true);
      const timer = window.setTimeout(() => setPulsing(false), 550);
      return () => window.clearTimeout(timer);
   }, [pulse]);
   useEffect(() => {
      if (!visible) return;
      return () => {
         void api.monitorAudio(false).catch(() => undefined);
      };
   }, [visible]);
   const monitorConfiguration = JSON.stringify([
      state.preferences.captureAudio,
      state.preferences.sourceKind,
      state.preferences.sourceId,
      state.preferences.desktopFallback,
      state.preferences.captureVolume,
      state.preferences.captureMuted,
      state.preferences.microphone,
      state.preferences.microphoneDevice,
      state.preferences.microphoneVolume,
      state.preferences.microphoneMuted,
      state.preferences.audioSources,
   ]);
   const meteredApps = JSON.stringify(
      state.preferences.audioSources.filter((source) => source.enabled && source.kind === "application").map((source) => source.id)
   );
   useEffect(() => {
      if (!visible || active || state.recorder.state === "starting" || (sourcePhase !== "ready" && !knownSources.current.length)) return;
      let disposed = false;
      let timer: number | undefined;
      setMonitorSetupError("");
      setMonitorError("");
      const configure = async (attempt: number) => {
         try {
            const heard = await api.monitorAudio(true);
            if (disposed) return;
            setMonitorSetupError("");
            const unopened = (JSON.parse(meteredApps) as string[]).some((id) => !heard.includes(id));
            if (unopened) timer = window.setTimeout(() => void configure(0), 2000);
         } catch (error) {
            if (disposed) return;
            if (attempt < 2) timer = window.setTimeout(() => void configure(attempt + 1), attempt === 0 ? 500 : 1500);
            else setMonitorSetupError(describeError(error));
         }
      };
      void configure(0);
      return () => {
         disposed = true;
         window.clearTimeout(timer);
      };
   }, [visible, active, state.recorder.state, monitorConfiguration, meteredApps, captureAvailable, sourcePhase]);
   useEffect(() => {
      const message = visible && !active && state.recorder.state !== "starting" ? monitorSetupError || monitorError : "";
      reportFeedback({ kind: "audio-status", message });
   }, [visible, active, state.recorder.state, monitorError, monitorSetupError]);
   const preferences = (patch: Partial<Preferences> | ((current: Preferences) => Partial<Preferences>)) => {
      pendingPreferences.current.push(patch);
      if (!writingPreferences.current) {
         writingPreferences.current = true;
         writes.current = (async () => {
            try {
               while (pendingPreferences.current.length) {
                  const patches = pendingPreferences.current.splice(0);
                  await run(
                     async () => {
                        let value = latestPreferences.current;
                        for (const patch of patches) value = { ...value, ...(typeof patch === "function" ? patch(value) : patch) };
                        await saveValue(value);
                     },
                     { key: "capture-source" }
                  );
               }
            } finally {
               writingPreferences.current = false;
            }
         })();
      }
      return writes.current;
   };
   const switchKind = (kind: SourceKind) => {
      const first = sources.find((item) => item.kind === (kind === "auto" ? "screen" : kind));
      preferences({ sourceKind: kind, sourceId: first?.id ?? "" });
   };
   const restorable =
      live && !choosing && state.preferences.setupComplete && state.recorder.state === "stopped" && source?.kind === "screen" && source.picker === "remembered";
   useEffect(() => {
      if (restorable) void api.restorePortal().then(() => setSourceRequest((value) => value + 1));
   }, [restorable]);
   const choose = async (kind: "screen" | "app", id: string, reuse = false) => {
      setChoosing(kind);
      try {
         let chosen = false;
         await run(async () => {
            chosen = await api.choosePortal(kind, reuse);
         });
         if (chosen) {
            setSourceRequest((value) => value + 1);
            await preferences(state.preferences.sourceKind === "auto" ? { sourceId: id, desktopFallback: true } : { sourceKind: kind, sourceId: id });
         }
      } finally {
         setChoosing(null);
      }
   };
   const save = async (seconds?: number) => {
      setSaving(true);
      setPulsing(true);
      await run(() => api.saveClip(seconds), { feedback: "external" });
      setSaving(false);
      window.setTimeout(() => setPulsing(false), 550);
   };
   return (
      <div className="recording-page">
         <div
            className="recording-layout"
            ref={layout}
            data-dragging={dock.drag ? dock.drag.panel : undefined}
            data-settling={dock.settling || undefined}
            data-resizing={dock.resizing.length > 0 || undefined}
         >
            <div className="recording-main">
               <div
                  className="preview-surface"
                  style={dock.style("preview")}
                  data-preview={source ? preview.status : undefined}
                  data-paused={previewPaused || undefined}
               >
                  <DockGrip dock={dock} panel="preview" label="Preview" />
                  <canvas ref={preview.outgoing} className="preview-outgoing" aria-hidden="true" />
                  {source && (pickerPrompt === "open" || pickerPrompt === "ask" || pickerPrompt === "reconnect") ? (
                     <div className="preview-message">
                        {source.kind === "screen" ? <Monitor size={30} /> : <AppWindow size={30} />}
                        <h3>
                           {pickerPrompt === "open"
                              ? "Your desktop is asking what AcroClip may record."
                              : pickerPrompt === "reconnect"
                                ? "Reconnect the window to see it here."
                                : `Choose a ${source.kind === "screen" ? "screen" : "window"} to see it here.`}
                        </h3>
                     </div>
                  ) : source && pickerPrompt === "restoring" ? (
                     <div className="preview-message preview-discovery" role="status">
                        <LoaderCircle size={30} className="preview-loading-spinner" />
                        <p>Reconnecting</p>
                     </div>
                  ) : source && (previewUnavailable || previewWaiting) ? (
                     <Empty
                        icon={
                           source.picker ? (
                              <ScreenShare size={38} />
                           ) : source.kind === "screen" ? (
                              <Monitor size={38} />
                           ) : (
                              <ApplicationIcon src={source.appIcon} size={38} />
                           )
                        }
                        title={source.name}
                        detail={
                           previewUnavailable
                              ? "Live preview isn't available in this Wayland session."
                              : !active
                                ? "Start capturing to see the preview."
                                : source.kind === "screen"
                                  ? "The preview starts with the first image."
                                  : "The preview starts once capture finds the app."
                        }
                     />
                  ) : source ? (
                     <>
                        <canvas ref={preview.still} className={`preview-still ${preview.cached ? "cached" : ""}`} aria-hidden="true" />
                        <video
                           ref={preview.video}
                           muted
                           autoPlay
                           playsInline
                           aria-label={`Live preview of ${source.name}`}
                           className={`source-preview preview-stream ${nativeScreenPreview ? "preview-decoder" : ""} ${preview.status === "live" ? "ready" : ""}`}
                        />
                        <canvas
                           ref={preview.canvas}
                           className={`preview-canvas ${(nativeScreenPreview || recorderPreview) && preview.status === "live" ? "ready" : ""}`}
                           aria-label={`Live preview of ${source.name}`}
                        />
                        {(preview.status === "connecting" || (preview.status === "live" && !preview.revealed)) && (
                           <div
                              key={`${source.id}:${source.processId ?? ""}`}
                              className={`preview-loading ${preview.status === "live" ? "complete" : ""}`}
                              role={preview.status === "connecting" ? "status" : undefined}
                              aria-label={preview.status === "connecting" ? "Loading preview" : undefined}
                              aria-hidden={preview.status === "live" || undefined}
                           >
                              {!preview.cached && source.thumbnail.length > 30 && <img className="preview-poster" src={source.thumbnail} alt="" />}
                              <div className="preview-placeholder">
                                 {source.kind === "screen" ? <Monitor size={48} /> : <ApplicationIcon src={source.appIcon} size={48} />}
                              </div>
                           </div>
                        )}
                        {/* Background mode stops the preview and meters. Without this the last frame just sits there.
                            It stays mounted so it can fade out as well as in. */}
                        {!previewUnavailable && !previewWaiting && (
                           <div
                              className="preview-paused"
                              data-shown={previewPaused || undefined}
                              role={previewPaused ? "status" : undefined}
                              aria-hidden={!previewPaused || undefined}
                           >
                              <CirclePause size={30} />
                              <h3>{active ? "You're still capturing!" : "Preview paused"}</h3>
                              <p>{"This preview is paused to save resources."}</p>
                           </div>
                        )}
                        {preview.status === "error" && (
                           <div className="preview-message">
                              <Monitor size={30} />
                              <h3>Preview unavailable</h3>
                              <p>{preview.error}</p>
                              <Button onClick={preview.retry}>
                                 <RefreshCw size={14} />
                                 Retry preview
                              </Button>
                           </div>
                        )}
                     </>
                  ) : (state.preferences.sourceKind !== "auto" && sourcePhase === "loading") || (state.preferences.sourceKind === "auto" && findingGames) ? (
                     <div className="preview-message preview-discovery" role="status">
                        <LoaderCircle size={30} className="preview-loading-spinner" />
                        <p>{state.preferences.sourceKind === "auto" ? "Finding games" : "Finding capture sources"}</p>
                     </div>
                  ) : (
                     <Empty
                        icon={state.preferences.sourceKind === "auto" ? <Gamepad2 size={38} /> : <Monitor size={38} />}
                        title={
                           state.preferences.sourceKind === "auto"
                              ? active
                                 ? "Waiting for a game"
                                 : detectedGame
                                   ? "Game found"
                                   : "No game running"
                              : "Choose what to capture"
                        }
                        detail={
                           state.preferences.sourceKind === "auto"
                              ? detectedGame
                                 ? "Start capturing to keep its footage."
                                 : active
                                   ? "Launch a game Auto recognizes and footage starts piling up."
                                   : "Start capturing, then launch a game. Missing one? Add it on the right."
                              : "Pick a screen or application on the right."
                        }
                     />
                  )}
               </div>
               <div className="recording-bottom">
                  <div className="mixer" data-vertical={verticalMixer || undefined} style={dock.style("mixer")}>
                     <DockGrip dock={dock} panel="mixer" label="Audio" />
                     <div className="mixer-scroll">
                        <AudioListening
                           active={active || state.recorder.state === "starting"}
                           visible={visible}
                           preferences={state.preferences}
                           platform={state.platform}
                        >
                           <AdditionalAudio
                              captureKind={captureAudioKind}
                              captureAvailable={captureAvailable}
                              preferences={state.preferences}
                              visible={live}
                              issues={state.recorder.audioIssues}
                              save={preferences}
                              saveValue={saveValue}
                           />
                        </AudioListening>
                     </div>
                  </div>
                  <div className="capture-actions" style={dock.style("actions")}>
                     <DockGrip dock={dock} panel="actions" label="Capture buttons" />
                     <button
                        className={`record-action ${active ? "is-recording" : ""}`}
                        aria-label={active ? "Stop capturing" : state.recorder.state === "starting" ? "Starting capture" : "Start capturing"}
                        aria-busy={state.recorder.state === "starting"}

                        aria-description={active ? "Stopping clears footage you haven't saved." : undefined}
                        disabled={state.recorder.state === "starting" || !state.recorder.supported || (!active && !captureAvailable)}
                        onClick={() => void run(active ? () => api.stopRecording() : () => api.startRecording(), { feedback: "external" })}
                     >
                        {active ? (
                           <CircleStop size={50} strokeWidth={1.7} />
                        ) : state.recorder.state === "starting" ? (
                           <LoaderCircle className="spin" size={32} />
                        ) : (
                           <Circle size={50} strokeWidth={1.7} />
                        )}
                        <span>{active ? "Stop capturing" : state.recorder.state === "starting" ? "Starting…" : "Start capturing"}</span>
                        {recordShortcut && <kbd>{formatBinding(recordShortcut, state.platform === "darwin")}</kbd>}
                     </button>
                     <button
                        className={`clip-action ${pulsing ? "shortcut-pulse" : ""}`}
                        aria-label={saving ? "Saving clip" : "Save clip"}
                        aria-busy={saving}
                        disabled={!active || state.recorder.availableSeconds < 1 || saving}
                        onClick={() => void save()}
                     >
                        {saving ? <LoaderCircle className="spin" size={30} /> : <Clapperboard size={48} strokeWidth={1.65} />}
                        <span>{saving ? "Saving…" : "Save clip"}</span>
                        {state.preferences.shortcut && <kbd>{formatBinding(state.preferences.shortcut, state.platform === "darwin")}</kbd>}
                     </button>
                     {state.preferences.extraClips.length > 0 && (
                        <Menu label="Save a different length" className="clip-action-menu" trigger={<MoreHorizontal size={18} />}>
                           {[state.preferences.clipSeconds, ...state.preferences.extraClips.map((clip) => clip.seconds)].map((seconds, index) => (
                              <MenuItem key={index} disabled={!active || state.recorder.availableSeconds < 1 || saving} onClick={() => void save(seconds)}>
                                 {clipLengthLabel(seconds)}
                              </MenuItem>
                           ))}
                        </Menu>
                     )}
                  </div>
               </div>
            </div>
            <aside className="source-panel" style={dock.style("sources")}>
               <DockGrip dock={dock} panel="sources" label="Sources" />
               <div className="source-kind">
                  <Segmented label="Source type" value={state.preferences.sourceKind} values={sourceChoices(sources, capabilities)} onChange={switchKind} />
               </div>
               <div className="source-scroll">
                  <div className="capture-source-content" ref={sourceContent}>
                     {state.preferences.sourceKind === "auto" ? (
                        <div className="auto-source">
                           <ContextHeader
                              className="detected-game"
                              status
                              title={auto.title}
                              icon={
                                 detectedName ? (
                                    <ApplicationIcon size={28} src={detectedSource?.appIcon} />
                                 ) : findingGames ? (
                                    <LoaderCircle size={28} className="spin" />
                                 ) : (
                                    <Gamepad2 size={28} />
                                 )
                              }
                           />
                           <div className="auto-game-help">
                              <span>Not seeing your game?</span>
                              <button aria-label="Add game" onClick={openGames}>
                                 Add it
                              </button>
                              {capabilities?.portalWindows && (
                                 <p>
                                    This desktop hides native Wayland games from Auto. <button onClick={() => switchKind("app")}>Choose the window</button>{" "}
                                    instead.
                                 </p>
                              )}
                           </div>
                           <div className="auto-fallback">
                              <Field label="Screen fallback" stacked>
                                 <Select
                                    label="Screen fallback"
                                    value={state.preferences.desktopFallback ? (fallbackScreen?.id ?? state.preferences.sourceId) : ""}
                                    onChange={(id) => preferences(id ? { desktopFallback: true, sourceId: id } : { desktopFallback: false })}
                                 >
                                    <option value="">Off</option>
                                    {state.preferences.desktopFallback && !fallbackScreen && (
                                       <option value={state.preferences.sourceId} disabled>
                                          Screen unavailable
                                       </option>
                                    )}
                                    {sources
                                       .filter((item) => item.kind === "screen")
                                       .map((item) => (
                                          <option key={item.id} value={item.id}>
                                             {item.picker ? "Shared screen" : item.name}
                                          </option>
                                       ))}
                                 </Select>
                              </Field>
                           </div>
                        </div>
                     ) : (
                        <>
                           {shared && (
                              <SharedSource
                                 source={shared}
                                 selected={shared.id === source?.id}
                                 choosing={picking === shared.kind}
                                 capturing={active}
                                 compact={selectableSources.length > 0}
                                 select={() => void preferences({ sourceId: shared.id })}
                                 choose={(reuse) => void choose(shared.kind, shared.id, reuse)}
                                 forget={() => void run(() => api.forgetPortal(shared.kind))}
                              />
                           )}
                           {(!shared || selectableSources.length > 0) && (
                              <div
                                 className="source-list moving-selection"
                                 aria-busy={sourcePhase === "loading"}
                                 style={
                                    sourceColor
                                       ? ({
                                            "--accent": sourceColor,
                                            "--selection-background": `color-mix(in srgb, ${sourceColor} 14%, transparent)`,
                                         } as CSSProperties)
                                       : undefined
                                 }
                              >
                                 <SelectionIndicator value={source?.id ?? ""} />
                                 <MotionList items={selectableSources} identity={state.preferences.sourceKind}>
                                    {(item) => (
                                       <button
                                          data-list-control=""
                                          className={`source-row ${item.id === source?.id ? "selected" : ""}`}
                                          aria-pressed={item.id === source?.id}
                                          key={item.id}
                                          onClick={() => preferences({ sourceId: item.id })}
                                       >
                                          {item.kind === "screen" ? <Monitor size={18} /> : <ApplicationIcon size={18} src={item.appIcon} />}
                                          <span>{item.name}</span>
                                       </button>
                                    )}
                                 </MotionList>
                                 {sourcePhase === "loading" && !sources.length && (
                                    <div className="source-loading skeleton-reveal" role="status" aria-label="Finding capture sources">
                                       {Array.from({ length: sourceSkeletonRows(state.preferences.sourceKind) }, (_, row) => (
                                          <div
                                             key={row}
                                             className="source-row source-skeleton"
                                             aria-hidden="true"
                                             style={
                                                { "--source-skeleton-width": `${sourceSkeletonWidths[row % sourceSkeletonWidths.length]}%` } as CSSProperties
                                             }
                                          >
                                             <span className="source-skeleton-icon skeleton" />
                                             <span className="source-skeleton-name skeleton" />
                                          </div>
                                       ))}
                                    </div>
                                 )}
                                 {sourcePhase === "error" && (
                                    <Button className="source-retry" onClick={() => setSourceRequest((value) => value + 1)}>
                                       Retry sources
                                    </Button>
                                 )}
                                 {sourcePhase === "ready" && kindSources.length === 0 && (
                                    <p className="source-empty">
                                       {state.preferences.sourceKind === "app"
                                          ? "Open an application to capture."
                                          : "No screens available. Check capture permissions."}
                                    </p>
                                 )}
                              </div>
                           )}
                        </>
                     )}
                  </div>
               </div>
            </aside>
            <DockOverlay dock={dock} />
         </div>
      </div>
   );
}
