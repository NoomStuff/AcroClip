import { app, dialog, powerMonitor, screen, shell } from "electron";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AppState, ApplicationArtwork, CaptureSource, Preferences, RecorderState, RecordingCapabilities } from "../shared/types";
import { clipArgument } from "../shared/clip-lengths";
import { recordingSourceLabel } from "./safety";
import { ActivityTracker } from "./activity";
import {
   applyLoginStartup,
   instanceRequest,
   launchedAtLogin,
   recordInstanceOwner,
   registerDesktopIdentity,
   startSingleInstance,
   startupArgument,
} from "./app-instance";
import { AppNotices, captureBannerTarget, chosenBannerTarget } from "./app-notices";
import { helperPath, iconPath } from "./app-paths";
import { CapturePresence } from "./capture-presence";
import { CaptureSession } from "./capture-session";
import { CaptureSources } from "./capture-sources";
import { copyFilesToClipboard } from "./clipboard-file";
import { bindingFor } from "../shared/shortcuts";
import { ClipOverlay } from "./clip-overlay";
import { CollectionService } from "./collection";
import { CollectionRefresh } from "./collection-refresh";
import { Diagnostics, type LogLevel, type SessionRecord } from "./diagnostics";
import { DISCORD_CLIENT_ID, DiscordPresence, discordIpcPaths } from "./discord-presence";
import { errorMessage } from "./error-message";
import { shareableFailed } from "./notice-routing";
import { HeldDeletions } from "./held-deletions";
import { ExitFlow } from "./exit-flow";
import { Feedback, type BannerTarget } from "./feedback";
import { GlobalShortcuts } from "./global-shortcuts";
import { isPackagedApp, registerWindowsIdentity, windowsAppId } from "./identity";
import { installDate } from "./install-date";
import { registerAppIpc } from "./ipc/app";
import { registerCaptureIpc } from "./ipc/capture";
import { registerFilesIpc, type PlaybackRequests } from "./ipc/files";
import { registerLibraryIpc, trashClips } from "./ipc/library";
import { registerMaintenanceIpc } from "./ipc/maintenance";
import { IpcRouter } from "./ipc/router";
import { launchOptions } from "./launch-options";
import { encoderThreads, libraryWorkers } from "./library-work";
import { LastClip } from "./last-clip";
import { LivePreview } from "./live-preview";
import { createAppTray, MainWindow, type TrayUpdate } from "./main-window";
import { MediaFiles, registerMediaScheme } from "./media-files";
import { ensureMicrophoneAccess, PreferenceFlow } from "./preference-flow";
import { portalTokenStore } from "./portal-token";
import { removePortableLeftovers } from "./portable-leftovers";
import { guardRealCopy } from "./real-copy-guard";
import { Recorder } from "./recorder";
import { SaveFlow } from "./save-flow";
import { StateChanges } from "./state-changes";
import { StatsLog } from "./stats";
import { linuxDesktopName } from "./startup";
import { pretendLowSpace, StorageMonitor } from "./storage";
import { SystemDiagnostics, systemDescription } from "./system-diagnostics";
import { testUpdateServer } from "./update-manager";
import { UpdateNotice } from "./update-notice";
import { BACKGROUND_CHECK_INTERVAL, Updates } from "./updates";
import { keepPreviousVersion } from "./preferences";
import { capturedSource, footageSource, RecordingSessions } from "./recording-sessions";
import { UsageCheckpoint } from "./usage-checkpoint";
import { UsageTracking } from "./usage-tracking";

registerMediaScheme();
app.commandLine.appendSwitch("enable-blink-features", "AudioVideoTracks");
const launch = launchOptions(process.env);
if (launch.profile) app.setPath("userData", resolve(launch.profile));
if (launch.realCopy) guardRealCopy(launch.realCopy.profile, launch.realCopy.originals, shell);
// A real copy's profile folder is new, so a copy without a recorded install date takes it from the profile it copied.
const installedAt = installDate(app.getPath("userData"), launch.realCopy?.originals[0] || app.getPath("userData"));
app.setName("AcroClip");
const appStartedAt = Date.now();
const userData = (file: string) => join(app.getPath("userData"), file);
const diagnostics = new Diagnostics({ directory: userData("logs"), version: app.getVersion() });
const log = (message: string, level: LogLevel = "info") => diagnostics.log(message, level);
// Observe errors without replacing Electron's handler, which shows the dialog and may exit.
process.on("uncaughtExceptionMonitor", (error, origin) =>
   diagnostics.crashed(`${origin}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
);
process.on("unhandledRejection", (reason) =>
   log(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`, "error")
);
if (process.platform === "linux") app.setDesktopName(linuxDesktopName);
if (process.platform === "win32") app.setAppUserModelId(windowsAppId());

// Wayland has no global key grabs, so Hyprland binds are written per shortcut and other desktops use the portal.
const portalDesktop = process.platform === "linux" && !!process.env["WAYLAND_DISPLAY"] && !process.env["HYPRLAND_INSTANCE_SIGNATURE"];
// A controller doesn't count as input, so a fullscreen game is never treated as nobody being there.
const AWAY_AFTER_SECONDS = 120;
const stateChanges = new StateChanges();
const media = new MediaFiles();
let collectionReady: Promise<void> = Promise.resolve();
let trayUpdate: TrayUpdate | undefined;
let playback: PlaybackRequests | undefined;
let knownCapabilities: RecordingCapabilities | null = null;
const jobStarts = new Map<string, number>();
const preferences = (): Preferences => preferenceFlow.value;
const autoCapture = (): boolean => preferences().autoRecord && preferences().setupComplete && launch.systemIntegration;

const mainWindow: MainWindow = new MainWindow({
   rendererUrl: process.env["ELECTRON_RENDERER_URL"],
   startsInTray: () => preferences().startInTray && preferences().setupComplete && launchedAtLogin(),
   quitting: () => exit.final,
   closeRequested: () => void exit.request(),
   pageReset: () => {
      stateChanges.reset();
      notices.unseen.setPageReady(false);
   },
   pageReleased: (reason) => {
      if (reason === "reload") preview.pageReset();
      if (reason !== "navigation") playback?.cancel();
      if (reason === "gone") preview.pageReleased();
      shortcuts.suspend(false);
      void recorder.listenAudio(null).catch(() => undefined);
   },
   visibilityChanged: (visible) => {
      preview.visibilityChanged(visible);
      usage.windowVisible(visible);
      updateActivity();
      libraryRefresh.update(collections.root, libraryInView());
      if (!visible) {
         shortcuts.suspend(false);
         void recorder.monitorAudio(null).catch(() => undefined);
         void recorder.listenAudio(null).catch(() => undefined);
      } else {
         emitState();
         notices.unseen.show();
      }
   },
   focusChanged: () => updateActivity(),
   log,
});
const feedback: Feedback = new Feedback(helperPath("acroclip-notifier"), (message) => log(message), iconPath());
const notices: AppNotices = new AppNotices({
   feedback,
   window: mainWindow,
   preferences,
   sounds: launch.privateDesktop,
   clips: () => collections.clips,
   recorderErrored: () => recorder.status.state === "error",
   away: () => powerMonitor.getSystemIdleTime() >= AWAY_AFTER_SECONDS && recorder.status.foregroundFullscreen !== true,
   captureTarget: () => (session.active ? (captureBannerTarget(recorder.status, captureSources.cached, process.platform) ?? chosenScreen()) : undefined),
   idleTarget: chosenScreen,
   recordedIcon: () => presence.recordedApplication?.icon,
   chosenApplicationClosed,
   log,
});
const notice: AppNotices["notice"] = (...args) => notices.notice(...args);
const captureError = (error: unknown) => notices.captureError(error);

const processors = availableParallelism();
const collections: CollectionService = new CollectionService({
   version: app.getVersion(),
   applications: () => applicationArtwork(captureSources.cached),
   beforeFolderChange: assertFolderChangesAllowed,
   beforeClose: () => held.flush(),
   onOpen: () => void held.finish(collections.deleting),
   scanConcurrency: () => libraryWork(),
   thumbnailConcurrency: () => libraryWork(),
   encoderThreads: () => encoderThreads({ background: activity.background, processors }),
   backgroundStrips: true,
   // Until the monitors are listed there's no guess, so a scan at startup doesn't store one without its screen.
   assumeCapture: () => {
      const current = usage.currentScreen();
      return current ? { mode: preferences().sourceKind === "auto" ? "auto" : "screen", screen: current } : undefined;
   },
   onChange: () => emitState(),
   onJob: (job) => {
      const key = `shareable:${job.clipId}`;
      if (job.state === "failed") notice(shareableFailed, true, "info", job.automatic ? "background" : "action", { key, detail: job.message });
      if (job.state === "complete") notices.send({ type: "notice-clear", key });
      if (job.state === "running" && !jobStarts.has(job.id)) jobStarts.set(job.id, Date.now());
      if (job.state !== "complete" && job.state !== "failed" && job.state !== "cancelled") return;
      const started = jobStarts.get(job.id);
      jobStarts.delete(job.id);
      const clip = collections.clip(job.clipId);
      const shareable = clip?.shareables.find((item) => item.id === job.id);
      if (job.state === "complete" && clip && shareable)
         stats.record({
            type: "shareable",
            clipId: clip.id,
            targetMB: shareable.targetMB,
            bytes: shareable.size,
            sourceBytes: clip.size,
            encodeSeconds: started ? (Date.now() - started) / 1000 : 0,
            automatic: collections.automaticShareable(clip.id, shareable.id),
         });
   },
   onWarning: (message, level) => (level === "log" ? log(message, "warn") : notice(message, level === "error", "info", "app", { tone: level })),
   onLog: (message) => log(message),
   onCarried: (clips, root) =>
      notice(
         `Brought over what you added to ${clips} ${clips === 1 ? "clip" : "clips"} in ${basename(root) || root}. The old folder keeps its own copy.`,
         false,
         "info",
         "app"
      ),
   mediaUrl: media.url,
});
const stats: StatsLog = new StatsLog({
   root: () => collections.root,
   directory: (root) => collections.statsDirectory(root),
   enabled: () => preferenceFlow.loaded,
   onError: (message) => log(message),
});
const held: HeldDeletions = new HeldDeletions(
   (ids) => {
      // Undo is over, also for a notice that was waiting behind others.
      notices.send({ type: "notice-clear", key: "undo-delete" });
      return trashClips(
         collections,
         stats,
         ids.map((id) => ({ id }))
      ).catch(async (error: unknown) => {
         notice(errorMessage(error), true, "info", "action");
         await collections.setDeleting(ids, false).catch(() => undefined);
      });
   },
   () => emitState()
);
const libraryRefresh: CollectionRefresh = new CollectionRefresh({
   refresh: (paths) => collections.refresh(paths),
   busy: () => collections.pendingJobs.length > 0,
   log: (message) => log(message),
});
const activity: ActivityTracker = new ActivityTracker((background) => {
   recorder.setBackground(background);
   libraryRefresh.update(collections.root, libraryInView());
   emitState();
});
const updates: Updates = new Updates(
   () => {
      emitState();
      updateNotice.changed();
   },
   (message) => log(message)
);
const updateNotice: UpdateNotice = new UpdateNotice({
   path: userData("update-notice.json"),
   update: () => updates.state,
   calm: calmForUpdate,
   show: (message, detail) => notices.notice(message, false, "update", "native", { detail }, { recordingStatus: "update", lingers: true }),
});
const storage: StorageMonitor = new StorageMonitor({
   onChange: () => emitState(),
   onWarning: (message, detail) => notice(message, false, "info", "native", { tone: "warning", detail }),
   onUnreadable: () => log(`storage: couldn't read free space for ${collections.root}`, "warn"),
   ...(launch.lowSpace ? { readSpace: pretendLowSpace() } : {}),
});
const tokenStore = (file: string) => portalTokenStore(userData(file), (message) => log(message, "warn"));
let loggedCapture = "";
const recorder: Recorder = new Recorder({
   gameCatalogPath: userData("game-catalog.json"),
   fillShown: (availableSeconds) => mainWindow.shown && availableSeconds < preferences().clipSeconds,
   onDesktopGameTick: () =>
      void presence
         .watchDesktopGame()
         .then(() => usage.shownChanged())
         .catch(() => undefined),
   onCatalogWarning: (message) => log(message),
   onWarning: (message) => log(`recorder: ${message}`, "warn"),
   onAudioMonitorError: (monitorError, listeningError) =>
      mainWindow.send({ type: "audio-monitor", monitorError, ...(listeningError !== undefined ? { listeningError } : {}) }),
   onPreviewFrame: (frame) => preview.frame(frame),
   onAudioLevels: (levels) => preview.audioLevels(levels),
   onFilterLevels: (filter, peak, rms, window) => mainWindow.send({ type: "filter-levels", filter, peak, rms, window }),
   nativePath: helperPath("acroclip-recorder"),
   portalToken: tokenStore("portal-restore-token"),
   portalWindowToken: tokenStore("portal-window-token"),
   portalLayout: tokenStore("portal-screen-layout"),
   screenLayout: () =>
      createHash("sha256")
         .update(
            JSON.stringify(screen.getAllDisplays().map(({ label, size, scaleFactor, rotation }) => [label, size.width, size.height, scaleFactor, rotation]))
         )
         .digest("hex"),
   systemPicker: () => preferences().systemPicker,
   onPortalPicks: () => {
      captureSources.invalidate();
      void captureSources
         .list()
         .then((sources) => mainWindow.send({ type: "capture-sources", sources }))
         .catch(() => undefined);
   },
   onOutput: (text) => diagnostics.recorderOutput(text),
   onLifecycle: (event) => {
      if (event.kind === "started") {
         diagnostics.recorderStarted(event.executable);
         log("recorder: started");
      } else
         log(
            `recorder: closed with code ${event.code ?? "none"}${event.signal ? `, signal ${event.signal}` : ""}${event.expected ? "" : " (unexpected)"}`,
            event.expected ? "info" : "error"
         );
      if (event.kind === "closed" && !event.expected) setTimeout(finishInterruptedSaves, 15_000).unref();
   },
   onState: (current) => {
      logCaptureState(current);
      updateActivity();
      presence.recorderState(current);
      usage.captureState(current);
      notices.recording.state(current, session.closing);
      updateStorageActivity();
      saves.recorderChanged();
      preferenceFlow.applyHeld();
      presence.update();
      followSession();
      const event = mainWindow.shown ? stateChanges.recorder(session.view()) : undefined;
      if (event) mainWindow.send(event);
      updateTray();
   },
   onError: (message, context) =>
      queueMicrotask(() => {
         if (notices.recording.handledError(message)) return;
         notices.critical(
            context === "save" ? "Couldn't save clip" : context === "saved-clip" ? "Problem with the saved clip" : "Capture error",
            message,
            context === "capture" ? "capture" : "save"
         );
      }),
   onSaved: (path, source, _requestId, capture) => saves.landed(path, source, capture),
});
const captureSources: CaptureSources = new CaptureSources(
   recorder,
   () => mainWindow.current?.getMediaSourceId().split(":")[1] ?? "",
   (sources) => {
      mainWindow.send({ type: "capture-sources", sources });
      void collections.enrichApplications(applicationArtwork(sources)).catch(() => undefined);
   },
   rasterizeIcon
);
const session: CaptureSession = new CaptureSession({
   status: () => recorder.status,
   notices: notices.recording,
   refusal: () => launch.captureRefusal ?? (preferences().setupComplete ? undefined : "Finish setup before capturing."),
   announce: (options) => {
      const current = preferences();
      presence.captureStarting();
      notices.recording.starting(current.sourceKind === "auto" ? "Automatic game detection" : recordingSourceLabel(current, captureSources.cached), {
         appKnown: current.sourceKind !== "app" || !!current.sourceApplicationId,
         mode: current.sourceKind,
         quiet: options.quiet === true,
         restart: options.restart === true,
      });
   },
   launch: async (checkpoint) => {
      await preferenceFlow.settled();
      const current = preferences();
      await ensureMicrophoneAccess(current);
      const available = await captureSources.list();
      checkpoint();
      await recorder.start(current, available);
      preferenceFlow.rememberCaptureSource(available);
   },
   halt: () => recorder.stop(),
   changed: () => {
      emitState();
      updateTray();
   },
});
const discord: DiscordPresence = new DiscordPresence({
   clientId: launch.systemIntegration ? DISCORD_CLIENT_ID : "",
   pid: process.pid,
   paths: () => discordIpcPaths(process.platform, process.env),
   log: (message, level) => log(`discord: ${message}`, level),
});
const presence: CapturePresence = new CapturePresence({
   recorder,
   sources: () => captureSources.cached,
   preferences: () => (preferenceFlow.loaded ? preferenceFlow.value : undefined),
   displays: () => screen.getAllDisplays().length,
   presence: discord,
});
const usage: UsageTracking = new UsageTracking({
   stats,
   sources: () => captureSources.cached,
   preferences,
   primaryDisplayId: () => String(screen.getPrimaryDisplay().id),
   capturableApplications: () => recorder.capturableApplications(),
   recordedApplication: () => presence.recordedApplication?.id,
   shownApplication: () => presence.shownApplication,
   ended: () => void checkpoint.settle(),
});
const recordings: RecordingSessions = new RecordingSessions(userData("recording-session.json"), log);
const checkpoint: UsageCheckpoint = new UsageCheckpoint({ path: userData("usage-checkpoint.json"), root: () => collections.root, stats, usage, log });
const saves: SaveFlow = new SaveFlow({
   session,
   recorder,
   collections,
   sources: () => captureSources.cached,
   preferences,
   presence,
   usage,
   recordingSession: (footage) => recordings.saved(footageSource(preferences().sourceKind, footage)),
   checkStorage: (root) => void storage.check(root),
   stats,
   notices,
   attended: () => mainWindow.shown && mainWindow.focused,
   thumbnail: (url) => media.thumbnail(url),
   trash: (path) => shell.trashItem(path),
   changed: () => emitState(),
   log,
});
const lastClip: LastClip = new LastClip({
   clips: () => held.visible(collections.clips),
   jobs: () => collections.pendingJobs,
   saving: () => saves.saving.length > 0 || saves.merging,
   preferences,
   create: (clipId, targetMB) => collections.createShareable(clipId, targetMB),
   copy: async (path) => {
      await copyFilesToClipboard([path], process.platform === "win32" ? helperPath("acroclip-notifier") : undefined);
      void collections.markShared([path]).catch(() => undefined);
   },
   thumbnail: (url) => media.thumbnail(url),
   notices,
});
const overlay: ClipOverlay = new ClipOverlay({
   rendererUrl: process.env["ELECTRON_RENDERER_URL"],
   clips: () => held.visible(collections.clips),
   recordingSession: () => recordings.current,
   saving: () => saves.saving,
   merging: () => saves.merges,
   categories: () => collections.categories,
   shareSizeMB: () => preferences().shareSizeMB,
   saveShortcut: () => preferences().shortcut,
   target: () => notices.capturedScreen(),
   exclusiveFullscreen: () => feedback.exclusiveFullscreen(),
   takeFocus: (window) => feedback.takeFocus(window),
   handBack: () => feedback.handBackFocus(),
   refused: (reason) =>
      notice(
         reason === "exclusive"
            ? "Can't open over this game. Switch it from exclusive fullscreen to borderless."
            : "Can't open over this game. Your desktop keeps other windows behind it. Try borderless or windowed.",
         false,
         "info",
         "native",
         { tone: "warning" }
      ),
   log,
});
const preview: LivePreview = new LivePreview({
   recorder,
   sources: captureSources,
   preferences,
   session,
   window: mainWindow,
   privateDesktop: launch.privateDesktop,
   log,
});
const shortcuts: GlobalShortcuts = new GlobalShortcuts({
   enabled: !launch.realCopy,
   portal: portalDesktop && launch.systemIntegration,
   environment: process.env,
   preferences,
   action: (id) => {
      const on = session.capturing || session.restarting;
      const operation =
         id === "saveClip"
            ? saves.save("shortcut")
            : id === "copyLastClip"
              ? lastClip.copy()
              : id === "lastClips"
                ? overlay.toggle()
                : id === "stopRecording" || (id === "toggleRecording" && on)
                  ? session.stop()
                  : on || session.starting
                    ? Promise.resolve()
                    : session.start();
      void operation.catch(captureError);
   },
   saveLength: (seconds) => void saves.save("shortcut", seconds).catch(captureError),
   keyReleased: (key) => feedback.keyReleased(key),
   watchKeys: (keys) => feedback.watchKeys(keys),
   notices,
   log,
});
feedback.keyPressed = (hotkey) => shortcuts.pressed(hotkey);
const preferenceFlow: PreferenceFlow = new PreferenceFlow({
   path: userData("preferences.json"),
   session,
   recorder,
   collections,
   sources: captureSources,
   shortcuts,
   notices,
   presence,
   usage,
   stats,
   applyStartup,
   windowShown: () => mainWindow.shown,
   sourceChanged: () => preview.clear(),
   extraClipsChanged: () => updateTray(),
   setupFinished: () => {
      if (autoCapture()) void session.start().catch(captureError);
   },
   cleanUp: cleanUpCollection,
   changed: () => emitState(),
   state,
   log,
});
const exit: ExitFlow = new ExitFlow({
   session,
   preferencesSettled: async () => {
      await preferenceFlow.settled();
      await held.flush();
   },
   saves,
   recorder,
   collections,
   window: mainWindow,
   usage,
   checkpoint,
   notices,
   autoCapture,
   release: releaseServices,
   log,
});
const report: SystemDiagnostics = new SystemDiagnostics({
   diagnostics,
   collections,
   recorder: () => ({ state: session.view(), capabilities: knownCapabilities }),
   preferences,
   update: () => updates.state,
   startedAt: appStartedAt,
   exportsInProfile: launch.exportsInProfile,
   log: (message) => log(message),
});
// Hyprland keeps runtime binds after AcroClip ends, for example on a signal from the session.
app.on("will-quit", () => shortcuts.close());

function applicationArtwork(sources: CaptureSource[]): ApplicationArtwork[] {
   return sources.flatMap((source) =>
      source.applicationId
         ? [
              {
                 id: source.applicationId,
                 icon: source.appIcon ?? "",
                 ...(source.applicationName ? { name: source.applicationName } : {}),
                 ...(source.previousApplicationIds ? { previousIds: source.previousApplicationIds } : {}),
              },
           ]
         : []
   );
}

/** Electron decodes no SVG outside a page, and clips and banners keep icons as PNG. */
async function rasterizeIcon(svg: string): Promise<string | undefined> {
   const value: unknown = await mainWindow.contents?.executeJavaScript(
      `new Promise((resolve) => {
         const image = new Image();
         image.onload = () => {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 32;
            canvas.getContext("2d").drawImage(image, 0, 0, 32, 32);
            resolve(canvas.toDataURL("image/png"));
         };
         image.onerror = () => resolve("");
         image.src = ${JSON.stringify(svg)};
      })`
   );
   return typeof value === "string" && value.startsWith("data:image/png;base64,") ? value : undefined;
}

function assertFolderChangesAllowed(): void {
   if (recorder.status.pendingSaves) throw new Error("Wait for clips to finish saving before changing folders.");
}

// Linux capture follows one window of one process, so a reopened app must be chosen again.
function chosenApplicationClosed(): boolean {
   const current = preferences();
   if (process.platform !== "linux" || current.sourceKind !== "app" || current.sourceApplicationId) return false;
   const pid = captureSources.processOf(current.sourceId);
   if (!pid) return false;
   try {
      process.kill(pid, 0);
      return false;
   } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ESRCH";
   }
}

function logCaptureState(current: RecorderState): void {
   const source = current.sourceKind ? ` ${current.sourceKind}${current.sourceName ? ` "${current.sourceName}"` : ""}` : "";
   const audio = [current.audioWarning, ...Object.values(current.audioIssues ?? {})].filter(Boolean).join("; ");
   const line = `${current.state}${source}${current.message ? `: ${current.message}` : ""}${audio ? ` (audio: ${audio})` : ""}`;
   if (line === loggedCapture) return;
   loggedCapture = line;
   log(`capture: ${line}`, current.state === "error" ? "error" : "info");
}

function libraryWork(): number {
   return libraryWorkers({ capturing: session.active || recorder.writingClip, background: activity.background, processors });
}

function chosenScreen(): BannerTarget | undefined {
   return preferenceFlow.loaded ? chosenBannerTarget(preferences(), captureSources.cached, process.platform) : undefined;
}

function libraryInView(): boolean {
   return mainWindow.shown && !activity.background;
}

async function calmForUpdate(): Promise<boolean> {
   if (feedback.showing || mainWindow.focused || saves.busy) return false;
   if (session.starting || session.restarting || recorder.status.pendingSaves > 0) return false;
   // Auto only ever captures an app when it found a game.
   if (preferences().sourceKind === "auto" && recorder.status.sourceKind === "app") return false;
   if (["idle", "locked"].includes(powerMonitor.getSystemIdleState(60))) return false;
   return !(await recorder.foregroundFullscreen());
}

function updateActivity(): void {
   if (!launch.trackActivity) return;
   activity.update({ visible: mainWindow.shown, focused: mainWindow.focused, fullscreen: recorder.status.foregroundFullscreen === true });
}

function updateStorageActivity(): void {
   storage.setActivity(collections.root, launch.lowSpace || session.active || recorder.status.pendingSaves > 0 || collections.pendingJobs.length > 0);
}

function updateTray(): void {
   notices.noteBannerTarget();
   trayUpdate?.(
      recorder.status,
      session.starting,
      preferences().extraClips.map((clip) => clip.seconds)
   );
}

function cleanUpCollection(): void {
   void collections.cleanUp(preferences().cleanupDays).catch((error: unknown) => log(`cleanup: ${errorMessage(error)}`, "warn"));
}

function cleanUpPortable(): void {
   void removePortableLeftovers(process.execPath)
      .then((removed) => {
         if (removed) log(`portable: removed ${removed} folder(s) earlier runs left in temp`);
      })
      .catch((error: unknown) => log(`portable: ${errorMessage(error)}`, "warn"));
}
function finishInterruptedSaves(): void {
   void collections
      .finishInterruptedSaves(recorder.pendingSavePaths)
      .then((added) => {
         if (added.length)
            notice(added.length === 1 ? "Recovered an interrupted clip" : `Recovered ${added.length} interrupted clips`, false, "info", "native", {
               tone: "warning",
               silent: true,
               detail:
                  added.length === 1
                     ? `${added[0]} was still saving when capture stopped, so it may end early.`
                     : "They were still saving when capture stopped, so they may end early.",
            });
      })
      .catch((error: unknown) => log(`collection: couldn't look for interrupted saves: ${errorMessage(error)}`, "warn"));
}

function applyStartup(enabled: boolean): Promise<void> {
   return launch.systemIntegration ? applyLoginStartup(enabled, log) : Promise.resolve();
}

function state(): AppState {
   return {
      windowVisible: mainWindow.shown,
      background: activity.background,
      storageWarning: storage.warning,
      preferences: preferences(),
      clips: held.visible(collections.clips),
      collectionStatus: {
         root: collections.root,
         phase: collections.phase,
         ...(collections.scanError ? { error: collections.scanError } : {}),
         ...(collections.discovery ? { discovery: collections.discovery } : {}),
      },
      folders: collections.folders,
      applicationIcons: collections.applicationIcons,
      categories: collections.categories,
      jobs: collections.jobs,
      recorder: session.view(),
      pendingPreferences: preferenceFlow.held,
      savingClips: saves.saving,
      update: updates.state,
      version: app.getVersion(),
      platform: process.platform,
   };
}

function followSession(): void {
   const previous = recordings.current;
   if (recordings.follow(session.active ? capturedSource(preferences().sourceKind, recorder.status) : undefined) !== previous) overlay.update();
   overlay.prepare(session.capturing && !!bindingFor(preferences(), "lastClips"));
}

function emitState(): void {
   if (!preferenceFlow.loaded) return;
   updateStorageActivity();
   preferenceFlow.applyHeld();
   followSession();
   overlay.update();
   libraryRefresh.update(collections.root, libraryInView());
   if (!mainWindow.shown) return;
   const event = stateChanges.event(state());
   if (event) mainWindow.send(event);
}

function releaseServices(): void {
   recordings.follow(undefined);
   overlay.prepare(false);
   diagnostics.end();
   libraryRefresh.close();
   storage.close();
   feedback.close();
   discord.close();
   shortcuts.release();
}

function registerIpc(): void {
   const router = new IpcRouter({
      contents: () => mainWindow.contents,
      overlay: () => overlay.contents,
      collectionReady: () => collectionReady,
      closing: () => session.closing,
      notice: (message, surface) => notice(message, true, "info", surface),
      captureError: (error) => notices.captureError(error, "action"),
      log,
   });
   registerAppIpc(router, {
      state: () => {
         notices.unseen.setPageReady(true);
         return state();
      },
      preferences: preferenceFlow,
      captureBusy: () => session.active || recorder.status.pendingSaves > 0,
      updates,
      exit,
      window: mainWindow,
      overlay,
      openClip: (clip) => notices.open({ clip, play: true }),
      log,
   });
   registerCaptureIpc(router, {
      session,
      saves,
      recorder,
      sources: captureSources,
      preview,
      shortcuts,
      window: mainWindow,
      preferences,
      rememberCaptureSource: (sources) => preferenceFlow.rememberCaptureSource(sources),
      capabilities: async () => (knownCapabilities = await recorder.capabilities()),
      thumbnails: launch.privateDesktop,
      log,
   });
   registerLibraryIpc(router, {
      collections,
      stats,
      preferences,
      assertFolderChangesAllowed,
      window: mainWindow,
      held,
      spaceFreed: () => void storage.recheck(),
      notice: (message, options) => notice(message, false, "info", "action", options),
   });
   playback = registerFilesIpc(router, { collections, stats, notice: (message) => notice(message, true, "info", "action") });
   registerMaintenanceIpc(router, {
      collections,
      stats,
      diagnostics,
      report,
      exit,
      window: mainWindow,
      preferences,
      preferencePath: userData("preferences.json"),
      captureActive: () => session.active,
      currentScreen: () => usage.currentScreen(),
      installedAt,
      applyStartup,
      relaunch: launch.systemIntegration,
      log,
   });
}

function startApp(): void {
   recordInstanceOwner(log);
   const desktopIdentityError = process.platform === "linux" && launch.systemIntegration ? registerDesktopIdentity() : "";
   app.on("second-instance", (_event, argv, _directory, data) => {
      if (session.closing || exit.final) return;
      const request = instanceRequest(data);
      if (request === "wait") return;
      if (request === "handoff" && isPackagedApp()) {
         log("instance: exiting for a development build");
         void exit.request();
         return;
      }
      const command = clipArgument(argv);
      if (command) {
         void saves.save("command", command.seconds).catch(captureError);
         return;
      }
      if (argv.includes(startupArgument)) return;
      const current = mainWindow.current;
      if (!current) {
         if (app.isReady()) mainWindow.create();
         return;
      }
      current.show();
      current.focus();
   });
   app.on("before-quit", (event) => {
      if (exit.final) releaseServices();
      else {
         event.preventDefault();
         void exit.request();
      }
   });
   app.on("child-process-gone", (_event, details) => {
      if (details.reason !== "clean-exit")
         log(`${details.type} process gone (${details.reason}, exit code ${details.exitCode}${details.name ? `, ${details.name}` : ""})`, "error");
   });
   app.on("window-all-closed", () => {
      // The recorder and tray keep the app alive, so closing the last window is not a quit.
   });
   app.on("activate", () => mainWindow.reopen());
   void app
      .whenReady()
      .then(() => ready(desktopIdentityError))
      .catch((error: unknown) => {
         log(`startup failed: ${error instanceof Error ? (error.stack ?? error.message) : errorMessage(error)}`, "error");
         void dialog.showMessageBox({ type: "error", message: "AcroClip couldn't start", detail: errorMessage(error) }).then(() => exit.abandon());
      });
}

async function ready(desktopIdentityError: string): Promise<void> {
   const previousSession = await diagnostics.begin().catch((): SessionRecord | null => null);
   log(`session: AcroClip ${app.getVersion()} on ${systemDescription()}, Electron ${process.versions.electron}${isPackagedApp() ? "" : ", development"}`);
   if (previousSession && !previousSession.clean)
      log(
         `session: the previous run (${previousSession.version}, started ${new Date(previousSession.startedAt).toISOString()}) did not close cleanly${previousSession.crash ? `: ${previousSession.crash}` : ""}`,
         "warn"
      );
   registerWindowsIdentity(process.execPath);
   if (process.platform === "darwin") app.dock?.setIcon(iconPath());
   if (previousSession?.version !== app.getVersion())
      await keepPreviousVersion(userData("preferences.json")).catch((error: unknown) =>
         log(`preferences: couldn't keep a copy: ${errorMessage(error)}`, "warn")
      );
   const loaded = await preferenceFlow.load(launch.defaultCollection ?? join(app.getPath("videos"), "AcroClip"));
   collectionReady = loaded.setupComplete ? collections.open(loaded.collection) : Promise.resolve();
   feedback.start();
   preview.installPermissions();
   media.serve(() => collections.root);
   registerIpc();
   mainWindow.start();
   trayUpdate = createAppTray({
      open: () => {
         mainWindow.reopen();
         mainWindow.current?.focus();
      },
      reveal: () => mainWindow.reopen(),
      toggleRecording: () => void (session.capturing ? session.stop() : session.start()).catch(captureError),
      saveClip: (seconds) => void saves.save("tray", seconds).catch(captureError),
      copyLastClip: () => void lastClip.copy().catch(captureError),
      exit: () => void exit.request(),
      capturingChanged: (capturing) => mainWindow.setCapturing(capturing),
   });
   updateTray();
   presence.update();
   if (desktopIdentityError) notice("Desktop setup failed", true, "info", "background", { detail: desktopIdentityError });
   // AppImage updates can replace the versioned executable path, and older login items lack the startup argument.
   if (isPackagedApp() && loaded.startWithOS)
      await applyStartup(true).catch((error: unknown) => notice("Won't start with your computer", true, "info", "background", { detail: errorMessage(error) }));
   shortcuts.installSaved(preferences());
   if (autoCapture()) void session.start({ quiet: !(loaded.startInTray && launchedAtLogin()) }).catch(captureError);
   const command = clipArgument(process.argv);
   if (command) void saves.save("command", command.seconds).catch(captureError);
   if (launch.systemIntegration) setTimeout(() => void recorder.gameCatalog().catch(() => undefined), 5000).unref();
   await collectionReady;
   setTimeout(cleanUpCollection, 60_000).unref();
   setTimeout(finishInterruptedSaves, 15_000).unref();
   setInterval(cleanUpCollection, 60 * 60_000).unref();
   if (process.platform === "win32") setTimeout(cleanUpPortable, 10_000).unref();
   void checkpoint.start();
   setInterval(followSession, 60_000).unref();
   stats.record({
      type: "launch",
      version: app.getVersion(),
      ...(previousSession && previousSession.version !== app.getVersion() ? { previousVersion: previousSession.version } : {}),
      unclean: !!previousSession && !previousSession.clean,
      command: !!command,
   });
   const previousInstall = await updates.reviewPreviousInstall();
   if (previousInstall) notice(previousInstall, true);
   if (isPackagedApp() && (launch.systemIntegration || testUpdateServer())) {
      const check = () => void updates.check(false);
      setTimeout(check, 10000).unref();
      setInterval(check, BACKGROUND_CHECK_INTERVAL).unref();
      powerMonitor.on("resume", () => setTimeout(check, 30_000).unref());
      if (launch.systemIntegration) void updateNotice.start();
   }
}

startSingleInstance(startApp);
