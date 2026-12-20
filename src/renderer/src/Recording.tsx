import { Circle, CircleStop, Clapperboard, LoaderCircle, MoreHorizontal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { captureSourceFor, portalWindowId, previewCaptureSource } from "../../shared/capture-policy";
import { bindingFor, clipLengthLabel, formatBinding } from "../../shared/shortcuts";
import type { AppState, CaptureSource, GameCandidate, RecordingCapabilities, SourceKind } from "../../shared/types";
import { AdditionalAudio } from "./AdditionalAudio";
import { AudioListening } from "./AudioListening";
import { autoCapturePresentation } from "./auto-capture-presentation";
import type { Run } from "./desktop";
import { api, describeError, reportFeedback } from "./desktop";
import { panelMinimum } from "./dock-layout";
import { DockGrip, DockOverlay, useDock } from "./DockLayout";
import { CapturePreview, CaptureSourcePanel, rememberSourceCounts } from "./CapturePanels";
import { Menu, MenuItem } from "./Menu";
import { useApplicationColors } from "./useApplicationColors";
import { useDirectionalContent } from "./useDirectionalContent";
import { useSourcePreview } from "./useSourcePreview";
import { useVerticalMixer } from "./useVerticalMixer";
import { usePreferenceWriter } from "./usePreferenceWriter";
import type { Ask } from "./Dialog";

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
   const { save: preferences, saveValue } = usePreferenceWriter(state.preferences, state.recorder.state, run, ask);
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
   }, [visible]);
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
   const fallbackScreen = captureSourceFor(sources, { ...state.preferences, sourceKind: "screen" });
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
                  <CapturePreview
                     preview={preview}
                     source={source}
                     sourceKind={state.preferences.sourceKind}
                     pickerPrompt={pickerPrompt}
                     unavailable={previewUnavailable}
                     waiting={previewWaiting}
                     paused={previewPaused}
                     nativeScreen={nativeScreenPreview}
                     fromRecorder={recorderPreview}
                     active={active}
                     findingSources={sourcePhase === "loading"}
                     findingGames={findingGames}
                     gameFound={!!detectedGame}
                  />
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
                              nvidiaAudio={capabilities?.nvidiaAudio}
                              ask={ask}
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
               <CaptureSourcePanel
                  contentRef={sourceContent}
                  preferences={state.preferences}
                  sources={sources}
                  capabilities={capabilities}
                  autoTitle={auto.title}
                  detectedName={detectedName}
                  detectedIcon={detectedSource?.appIcon}
                  findingGames={findingGames}
                  fallbackScreen={fallbackScreen}
                  shared={shared}
                  selectable={selectableSources}
                  kindSources={kindSources}
                  source={source}
                  picking={picking}
                  active={active}
                  sourceColor={sourceColor}
                  phase={sourcePhase}
                  switchKind={switchKind}
                  save={preferences}
                  choose={(kind, id, reuse) => void choose(kind, id, reuse)}
                  forget={(kind) => void run(() => api.forgetPortal(kind))}
                  retry={() => setSourceRequest((value) => value + 1)}
                  openGames={openGames}
               />
            </aside>
            <DockOverlay dock={dock} />
         </div>
      </div>
   );
}
