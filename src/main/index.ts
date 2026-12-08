import { notificationDelivery, type NotificationAction } from "../shared/notifications";
import { shareableTargetAllowed } from "../shared/shareable-target";
import { applicationId, applicationLabel, normalizeApplicationLabel } from "./application-identity";
import { isPackagedApp, registerWindowsIdentity, windowsAppId } from "./identity";
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, nativeImage, protocol, shell, Tray, session, systemPreferences, screen } from "electron";
import { mkdirSync, realpathSync } from "node:fs";
import { portalTokenStore } from "./portal-token";
import { HyprlandShortcuts } from "./hyprland-shortcuts";
import { PortalShortcuts } from "./portal-shortcuts";
import { mkdir, realpath, rm, stat, statfs, writeFile } from "node:fs/promises";
import { arch, availableParallelism, cpus, freemem, homedir, release, totalmem, version as kernelVersion } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
   AppEvent,
   AppState,
   ApplicationArtwork,
   AutosaveResult,
   BannerOpen,
   CaptureSource,
   Clip,
   GameCandidate,
   NoticeOptions,
   Preferences,
   RecorderState,
   RecordingCapabilities,
   SavingClip,
   SourceKind,
} from "../shared/types";
import { recordingArtwork, type RecordingArtwork } from "./recording-artwork";
import { DISCORD_CLIENT_ID, DiscordPresence, PresenceSession, discordGameIcon, discordIpcPaths, presenceActivity, type PresenceGame } from "./discord-presence";
import {
   categoryRequest,
   historyPartsSchema,
   idSchema,
   preferenceKeysSchema,
   preferenceResetSchema,
   rendererErrorSchema,
   resetPartsSchema,
} from "../shared/validation";
import { synchronizeLegacyAudio, monitoringPreferences } from "../shared/audio-model";
import { mergePreferenceChanges, readPreferences, requiresCaptureRestart, splitHeldPreferences, writePreferences } from "./preferences";
import type { PreferenceCapture } from "./preferences";
import { CollectionService, withinRoot } from "./collection";
import { isValidShortcut, recordingDestination, recordingSourceLabel, samePath } from "./safety";
import { functionKeyNames, x11Reachable } from "./x11-shortcuts";
import { bindingFor, globalShortcutProblem, shortcutRegistry, shortcutConflict } from "../shared/shortcuts";
import type { ShortcutAction } from "../shared/shortcuts";
import { CaptureClosed, CaptureTimeout, Recorder } from "./recorder";
import { CaptureSources } from "./capture-sources";
import { serveMedia } from "./serve";
import { StatsLog } from "./stats";
import { viewEventSchema } from "../shared/stats-log";
import type { SaveTrigger, StatsAction } from "../shared/stats";
import { summarizeStats } from "../shared/stats-summary";
import { Diagnostics, homeRedactor } from "./diagnostics";
import type { LogLevel, SessionRecord } from "./diagnostics";
import { buildSystemReport } from "./system-report";
import { createZip } from "./zip";
import { bugReportUrl, describeSystem, logArchiveName } from "../shared/diagnostics";
import { factoryResetDetail, resetPreferenceGroups } from "../shared/maintenance";
import type { ResetPart } from "../shared/maintenance";
import { loudnessEnvelope, probe } from "./media";
import { LoudnessCache } from "./loudness-cache";
import { OpenWith, openWithPlatform } from "./open-with";
import { openExternal, openPath } from "./launch-environment";
import { BACKGROUND_CHECK_INTERVAL, Updates } from "./updates";
import { testUpdateServer } from "./update-manager";
import { fadeForExit, launcherPath, releaseSplash } from "./splash";
import { isWaylandSession } from "./linux-session";
import {
   linuxAutostart,
   linuxDesktopIdentity,
   linuxDevelopmentDesktopIdentity,
   linuxStartup,
   linuxDesktopName,
   removeLinuxDesktopIdentity,
   xdgDirectory,
} from "./startup";
import { spawn, spawnSync } from "node:child_process";
import { pendingExitDecision } from "./lifecycle";
import { Feedback, type BannerTarget, type FeedbackDetails } from "./feedback";
import { bannerOpen, captureErrorReport, feedbackRequest, routeNotice, type NoticeKind, type NoticeSurface } from "./notice-routing";
import { RecordingNotices, type RecordingNoticeKind } from "./recording-notices";
import { SaveFailure } from "./save-failure";
import { bufferedCaptureSource, captureSourceFor, portalScreenId, previewCaptureSource } from "../shared/capture-policy";
import { needsMicrophonePermission } from "../shared/audio-policy";
import { StorageMonitor } from "./storage";
import { StateChanges } from "./state-changes";
import { trayStatus } from "./tray";
import { CollectionRefresh } from "./collection-refresh";
import { footageWindow, mergeCandidate } from "./merge-policy";
import type { SavedFootage } from "./merge-policy";
import { SaveChain } from "./save-chain";
import type { ChainSettled } from "./save-chain";
import type { MergeOutcome } from "./collection";
import { saveOutcomeNotice, savingNotice } from "../shared/save-outcome";
import type { SaveOutcome } from "../shared/save-outcome";
import { ActivityTracker } from "./activity";
import { libraryWorkers, shareableThreads } from "./library-work";
import { desktopGame, DesktopGameWatch, presenceDesktopGame } from "./desktop-game";
import { copyFileToClipboard } from "./clipboard-file";

// CORS lets the renderer read back images it asks for with crossOrigin, such as hover strips it
// compares with their thumbnail. Requests without it, like playback, are unchanged.
protocol.registerSchemesAsPrivileged([
   { scheme: "acroclip-media", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);
// The player switches and mixes a clip's audio tracks in place, instead of preparing a copy per selection.
app.commandLine.appendSwitch("enable-blink-features", "AudioVideoTracks");
// Wayland has no global key grabs. Desktops offer shortcuts through the portal instead. Hyprland's
// portal needs a hand-written bind per shortcut, so AcroClip adds Hyprland binds itself (see below).
const portalDesktop = process.platform === "linux" && !!process.env["WAYLAND_DISPLAY"] && !process.env["HYPRLAND_INSTANCE_SIGNATURE"];
const here = dirname(fileURLToPath(import.meta.url));
const testProfile = process.env["ACROCLIP_PROFILE"];
if (testProfile) app.setPath("userData", resolve(testProfile));
/**
 * A test run that shares the person's screen and speakers, like the agent app on Windows. Capture,
 * its preview and source thumbnails would show that screen, and feedback sounds would play aloud.
 */
const sharedDesktop = process.env["ACROCLIP_TEST"] === "1" && process.env["ACROCLIP_SHARED_DESKTOP"] === "1";
app.setName("AcroClip");
const appStartedAt = Date.now();
const diagnostics = new Diagnostics({ directory: join(app.getPath("userData"), "logs"), version: app.getVersion() });
// Observes without replacing Electron's own handling, which shows the error and may exit.
process.on("uncaughtExceptionMonitor", (error, origin) =>
   diagnostics.crashed(`${origin}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
);
// Electron only warns about these in the main process; keep them in the log instead.
process.on("unhandledRejection", (reason) =>
   log(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`, "error")
);
if (process.platform === "linux") app.setDesktopName(linuxDesktopName);
if (process.platform === "win32") app.setAppUserModelId(windowsAppId());
let mainWindow: BrowserWindow | null = null;
let showTrayStatus: ReturnType<typeof trayStatus> | null = null;
let quitting = false;
let exiting: Promise<boolean> | null = null;
let preferences: Preferences;
let preferencePath = "";
let closingRequested = false;
let preferenceWrites: Promise<unknown> = Promise.resolve();
let feedbackUpdates: Promise<void> = Promise.resolve();
let collectionReady: Promise<void> = Promise.resolve();
let startingCapture: Promise<void> | null = null;
let previewSourceId: string | null = null;
let previewOwner: string | null = null;
/** The preview comes from the recorder's own frames, not a second screen share. */
let previewFromRecorder = false;
/** The window hasn't handled the last preview frame. Newer ones are dropped, so a stalled window can't pile them up. */
let previewFramePending = false;
/** The recorder renders preview frames only while the Capture page shows them. */
function syncRecorderPreview(): void {
   const source = captureSources.cached.find((item) => item.id === previewSourceId);
   recorder.setPreview(
      previewFromRecorder && !!previewSourceId && windowShown() && !closingRequested,
      source ? { sourceKind: source.kind, sourceId: source.id, ...(source.processId ? { pid: source.processId } : {}) } : null
   );
}
let playbackRequest: { id: string; controller: AbortController } | undefined;
function currentPreferenceCapture(): PreferenceCapture {
   return {
      starting: !!startingCapture,
      running: recorder.status.state !== "stopped" && recorder.status.state !== "error",
      busy: recorder.status.pendingSaves > 0 || collections.pendingJobs.length > 0,
   };
}
/** Edited settings that wait until capture allows them, by key. */
let pendingPreferences: Partial<Preferences> = {};
let applyingPendingPreferences = false;
/** Set once IPC is registered. Applies waiting settings when capture allows them. */
let applyPendingPreferences = () => {};
// Level meters only exist on the Capture page, which says when it shows them.
let metersShown = false;
/** Chromium reports a fully covered window as hidden even though Electron still calls it visible. */
let pageHidden = false;
let meterLevels: { capture: number; microphone: number; additional: Record<string, number> } = { capture: 0, microphone: 0, additional: {} };
let meterFlush: ReturnType<typeof setTimeout> | null = null;
const mediaFiles = new Map<string, string>();
const mediaKeys = new Map<string, string>();
const stateChanges = new StateChanges();
const executableName = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);
const helperPath = (name: string) =>
   isPackagedApp() ? join(process.resourcesPath, "recorder", executableName(name)) : resolve(here, "../../resources/recorder", executableName(name));
const iconFile = (file: string) => (isPackagedApp() ? join(process.resourcesPath, "icons", file) : resolve(here, "../../build", file));
const iconPath = () => iconFile(process.platform === "win32" ? "icon.ico" : "icon.png");
const capturing = () => recorder.status.state === "recording" || recorder.status.state === "waiting";
const captureActive = () => capturing() || recorder.status.state === "starting" || !!startingCapture;
const windowShown = () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && !pageHidden;
const mainContents = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined);
const applicationArtwork = (sources: CaptureSource[]): ApplicationArtwork[] =>
   sources.flatMap((source) =>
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
function assertFolderChangesAllowed(): void {
   if (recorder.status.pendingSaves) throw new Error("Wait for clips to finish saving before changing folders.");
}
// When each export started running, so stats can report how long encoding took.
const jobStarts = new Map<string, number>();
const collections = new CollectionService({
   applications: () => applicationArtwork(captureSources.cached),
   beforeFolderChange: assertFolderChangesAllowed,
   scanConcurrency: () => libraryWork(),
   thumbnailConcurrency: () => libraryWork(),
   shareableThreads: () => shareableThreads({ background: activity.background, processors: availableParallelism() }),
   backgroundStrips: true,
   // Until the monitors are listed there's no guess, so a scan at startup doesn't store one without its screen.
   assumeCapture: () => {
      const screen = currentScreen();
      return screen ? { mode: preferences.sourceKind === "auto" ? "auto" : "screen", screen } : undefined;
   },
   onChange: () => emitState(),
   onJob: (job) => {
      // A shareable asked for in the library answers there; one made after a hotkey save needs the banner.
      if (job.state === "failed") notice(job.message, true, "info", collections.automaticJob(job.id) ? "background" : "action");
      if (job.state === "running" && !jobStarts.has(job.id)) jobStarts.set(job.id, Date.now());
      if (["complete", "failed", "cancelled"].includes(job.state)) {
         const started = jobStarts.get(job.id);
         jobStarts.delete(job.id);
         const clip = collections.clips.find((item) => item.id === job.clipId);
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
      }
   },
   onWarning: (message, level) => (level === "log" ? log(message, "warn") : notice(message, level === "error", "info", "app", { tone: level })),
   mediaUrl,
});
const stats = new StatsLog({
   root: () => collections.root,
   directory: (root) => collections.statsDirectory(root),
   // Preferences load after the services exist; nothing records before then.
   enabled: () => (preferences as Preferences | undefined) !== undefined,
   onError: (message) => log(message),
});
/** The clip a collection file belongs to, and whether it is the clip itself or a shareable. */
function fileOwner(path: string): { clipId: string; file: "clip" | "shareable" } | undefined {
   for (const clip of collections.clips) {
      if (samePath(clip.path, path)) return { clipId: clip.id, file: "clip" };
      if (clip.shareables.some((share) => samePath(share.path, path))) return { clipId: clip.id, file: "shareable" };
   }
   return undefined;
}
function action(name: StatsAction, clipId?: string) {
   stats.record({ type: "action", action: name, ...(clipId ? { clipId } : {}) });
}
// Capabilities need the recorder running, so a report uses the last answer instead of starting it.
let knownCapabilities: RecordingCapabilities | null = null;
async function recordingCapabilities(): Promise<RecordingCapabilities> {
   knownCapabilities = await recorder.capabilities();
   return knownCapabilities;
}
function systemDescription(): string {
   return describeSystem({
      platform: process.platform,
      release: release(),
      arch: process.arch,
      ...(process.platform === "darwin" ? { macVersion: process.getSystemVersion() } : {}),
      wayland: process.platform === "linux" && isWaylandSession(),
      ...(process.env["XDG_CURRENT_DESKTOP"] ? { desktop: process.env["XDG_CURRENT_DESKTOP"] } : {}),
   });
}
/** Where exports land without asking. Tests keep them inside their profile. */
function exportDirectory(): string {
   if (process.env["ACROCLIP_TEST"] === "1") return join(app.getPath("userData"), "exports");
   try {
      return app.getPath("downloads");
   } catch {
      return app.getPath("home");
   }
}
const gpuInfoSchema = z
   .object({
      gpuDevice: z
         .array(z.object({ vendorId: z.number().optional(), deviceId: z.number().optional(), driverVersion: z.string().optional() }).loose())
         .optional(),
   })
   .loose();
async function systemReport() {
   const gpu = gpuInfoSchema.safeParse(await app.getGPUInfo("basic").catch(() => ({})));
   const primary = screen.getPrimaryDisplay().id;
   const free = collections.root
      ? await statfs(collections.root, { bigint: true })
           .then((space) => Number(space.bavail * space.bsize))
           .catch(() => undefined)
      : undefined;
   return buildSystemReport({
      generatedAt: Date.now(),
      app: {
         version: app.getVersion(),
         packaged: isPackagedApp(),
         portable: !!process.env["PORTABLE_EXECUTABLE_FILE"],
         appImage: !!process.env["APPIMAGE"],
         startedAt: appStartedAt,
         locale: app.getLocale(),
      },
      runtime: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, v8: process.versions.v8 },
      os: {
         platform: process.platform,
         release: release(),
         version: process.platform === "darwin" ? process.getSystemVersion() : kernelVersion(),
         arch: arch(),
         wayland: process.platform === "linux" && isWaylandSession(),
         ...(process.env["XDG_CURRENT_DESKTOP"] ? { desktop: process.env["XDG_CURRENT_DESKTOP"] } : {}),
      },
      hardware: { cpu: cpus()[0]?.model.trim() ?? "unknown", cores: cpus().length, memoryBytes: totalmem(), freeMemoryBytes: freemem() },
      gpu: {
         features: app.getGPUFeatureStatus() as unknown as Record<string, string>,
         devices: (gpu.success ? (gpu.data.gpuDevice ?? []) : []).map((device) => ({
            ...(device.vendorId !== undefined ? { vendorId: device.vendorId } : {}),
            ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
            ...(device.driverVersion ? { driver: device.driverVersion } : {}),
         })),
      },
      displays: screen.getAllDisplays().map((display) => ({
         width: display.size.width,
         height: display.size.height,
         scaleFactor: display.scaleFactor,
         refreshRate: display.displayFrequency,
         primary: display.id === primary,
      })),
      recorder: { state: recorderState(), capabilities: knownCapabilities },
      collection: {
         phase: collections.phase,
         ...(collections.scanError ? { error: collections.scanError } : {}),
         clips: collections.clips,
         folders: collections.folders.length,
         categories: collections.categories.length,
         jobs: collections.pendingJobs.length,
         ...(free !== undefined ? { freeBytes: free } : {}),
      },
      preferences,
      update: updates.state,
      sessions: await diagnostics.history(),
   });
}
const archiveReadme = `AcroClip diagnostics

logs/app.log            What AcroClip did and what went wrong, newest at the end.
logs/recorder.log       The capture helper's own log, from OBS.
logs/*.previous         The same logs from before they last rotated.
logs/sessions.jsonl     Recent runs, and whether each one closed cleanly.
system.json             Versions, hardware, displays, settings and library counts.

No clips, thumbnails or audio are included. Your user folder appears as ~.
The logs do name capture sources, so a captured window's title can appear in them.
`;
async function writeLogArchive(destination: string) {
   const redact = homeRedactor(homedir());
   const report = await systemReport();
   log(`diagnostics: exporting logs`);
   const entries = [
      { name: "README.txt", data: archiveReadme },
      ...(await diagnostics.entries(redact)),
      { name: "system.json", data: redact(JSON.stringify(report, null, 3)) },
   ];
   await writeFile(destination, createZip(entries));
}
// The capture session in progress, recorded as one event when it ends.
let captureSession: {
   startedAt: number;
   sourceKind?: "screen" | "app";
   mode?: SourceKind;
   application?: string;
   source?: string;
   screen?: string;
} | null = null;
/** Saves requested in the capture session so far, which numbers each clip within it. */
let sessionSaves = 0;
// The screen a captured window sat on when last asked. Windows move rarely, so this is asked once a minute.
let windowScreen: { sourceId: string; screen: string | undefined; at: number } | null = null;
let locatingWindow = false;
/** The monitor a screen source shows, or the one a window's center is on. With a single monitor, it's that one. */
function screenAt(monitor: GameCandidate["monitor"]): string | undefined {
   const screens = captureSources.cached.filter((source) => source.kind === "screen");
   if (screens.length === 1) return screens[0]!.name;
   if (!monitor) return undefined;
   const x = (monitor.left + monitor.right) / 2,
      y = (monitor.top + monitor.bottom) / 2;
   return screens.find(({ bounds }) => bounds && x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height)?.name;
}
function footageScreen(footage: ReturnType<typeof bufferedCaptureSource>): string | undefined {
   if (footage.kind === "screen") return captureSources.cached.find((source) => source.id === footage.id)?.name;
   if (footage.kind !== "app" || !footage.id) return undefined;
   const known = windowScreen?.sourceId === footage.id ? windowScreen : null;
   if ((!known || Date.now() - known.at > 60_000) && !locatingWindow) {
      locatingWindow = true;
      const sourceId = footage.id;
      void recorder
         .capturableApplications()
         .then((windows) => {
            const window = windows.find((candidate) => candidate.id === sourceId);
            windowScreen = { sourceId, screen: window ? screenAt(window.monitor) : undefined, at: Date.now() };
         })
         .catch(() => undefined)
         .finally(() => (locatingWindow = false));
   }
   return known?.screen;
}
/** The monitor selected for capture, or the primary one: the guess for captures that didn't record theirs. */
function currentScreen(): string | undefined {
   const screens = captureSources.cached.filter((source) => source.kind === "screen");
   const selected = preferences.sourceKind === "screen" ? screens.find((source) => source.id === preferences.sourceId) : undefined;
   return (selected ?? screens.find((source) => source.displayId === String(screen.getPrimaryDisplay().id)))?.name;
}
function trackCaptureSession(current: RecorderState) {
   if (current.state === "recording") {
      if (!captureSession) {
         captureSession = { startedAt: current.startedAt ?? Date.now() };
         sessionSaves = 0;
      }
      const footage = bufferedCaptureSource(current);
      if (footage.kind === "screen" || footage.kind === "app") captureSession.sourceKind = footage.kind;
      captureSession.mode = preferences.sourceKind;
      if (footage.name) captureSession.source = footage.name;
      const screen = footageScreen(footage);
      if (screen) captureSession.screen = screen;
      if (lastRecordingArtwork?.application.id) captureSession.application = lastRecordingArtwork.application.id;
   } else if (captureSession && current.state !== "waiting" && current.state !== "starting") endCaptureSession(current.state === "error" ? "error" : "stopped");
}
function endCaptureSession(ended: "stopped" | "error" | "exit" | "collection") {
   if (!captureSession) return;
   const { startedAt, ...rest } = captureSession;
   captureSession = null;
   stats.record({ type: "capture", startedAt, seconds: Math.max(0, (Date.now() - startedAt) / 1000), ...rest, ended });
}
// Capture transitions explain most "it stopped recording" reports, so each one reaches the log.
let loggedCapture = "";
function logCaptureState(current: RecorderState) {
   const source = current.sourceKind ? ` ${current.sourceKind}${current.sourceName ? ` "${current.sourceName}"` : ""}` : "";
   const audio = [current.audioWarning, ...Object.entries(current.audioIssues ?? {}).map(([id, issue]) => `${id}: ${issue}`)].filter(Boolean).join("; ");
   const line = `${current.state}${source}${current.message ? `: ${current.message}` : ""}${audio ? ` (audio: ${audio})` : ""}`;
   if (line === loggedCapture) return;
   loggedCapture = line;
   log(`capture: ${line}`, current.state === "error" ? "error" : "info");
}
// When the window last came on screen, recorded as one stretch when it leaves.
let windowShownSince: number | null = null;
function trackWindow(visible: boolean) {
   if (visible) windowShownSince ??= Date.now();
   else if (windowShownSince !== null) {
      stats.record({ type: "window", seconds: Math.max(0, (Date.now() - windowShownSince) / 1000) });
      windowShownSince = null;
   }
}
const libraryRefresh = new CollectionRefresh({
   refresh: () => collections.refresh(),
   busy: () => collections.pendingJobs.length > 0,
   log: (message) => log(message),
});
const activity = new ActivityTracker((background) => {
   recorder.setBackground(background);
   libraryRefresh.update(collections.root, libraryInView());
   emitState();
});
function libraryWork(): number {
   return libraryWorkers({ capturing: captureActive(), background: activity.background, processors: availableParallelism() });
}
/** Outside changes reach the library while it can be seen. In the background they wait until focus returns. */
function libraryInView(): boolean {
   return windowShown() && !activity.background;
}
/** UI tests drive an unfocused window, so they keep it active unless a test covers the background itself. */
function updateActivity(): void {
   if (process.env["ACROCLIP_TEST"] === "1" && process.env["ACROCLIP_TEST_ACTIVITY"] !== "1") return;
   activity.update({ visible: windowShown(), focused: !!mainWindow?.isFocused(), fullscreen: recorder.status.foregroundFullscreen === true });
}
const updates = new Updates(
   () => emitState(),
   (message) => log(message)
);
const feedback = new Feedback(helperPath("acroclip-notifier"), (message) => log(message), iconPath());
/** The last place capture showed, so a banner just after it stops lands where the capture's banners were. */
let lastBannerTarget: { target: BannerTarget; at: number } | null = null;
/** A clip that merged into the one before it keeps its path but not its ID. */
function bannerClip(open: Extract<BannerOpen, { clip: string }>): Clip | undefined {
   return (
      collections.clips.find((item) => item.id === open.clip) ?? (open.path ? collections.clips.find((item) => samePath(item.path, open.path!)) : undefined)
   );
}
feedback.clicked = (open) => {
   const created = !mainWindow || mainWindow.isDestroyed();
   if (created) createWindow();
   const window = mainWindow;
   if (!window || window.isDestroyed()) return;
   if (window.isMinimized()) window.restore();
   window.show();
   // The banner belongs to the helper process, so AcroClip is still in the background when it is clicked.
   if (process.platform === "darwin") app.focus({ steal: true });
   window.focus();
   const clip = open && "clip" in open ? bannerClip(open) : undefined;
   const target: BannerOpen | undefined = open && "clip" in open ? (clip ? { clip: clip.id } : undefined) : open;
   if (!target) return;
   const event: AppEvent = { type: "open", open: target };
   if (window.webContents.isLoading()) window.webContents.once("did-finish-load", () => window.webContents.send("app-event", event));
   else window.webContents.send("app-event", event);
};
function noteBannerTarget(): BannerTarget | undefined {
   const target = captureActive() ? captureBannerTarget() : undefined;
   if (target) lastBannerTarget = { target, at: Date.now() };
   return target;
}
feedback.locate = () => {
   const target = noteBannerTarget();
   if (!target && lastBannerTarget && Date.now() - lastBannerTarget.at < 10_000) return lastBannerTarget.target;
   return target;
};
function captureBannerTarget(): BannerTarget | undefined {
   const id = bufferedCaptureSource(recorder.status).id ?? "";
   const [kind, handle = ""] = id.split(":");
   if (kind === "window" && /^\d+$/.test(handle)) return { window: handle };
   if (kind !== "screen" || !handle) return undefined;
   // Wayland screens are named by their connector, such as "DP-1", rather than a number.
   if (process.platform === "linux" && !/^\d+$/.test(handle)) return { output: handle };
   const source = captureSources.cached.find((item) => item.id === id);
   if (process.platform === "darwin") return source?.displayId ? { display: source.displayId } : undefined;
   return source?.bounds ? { bounds: source.bounds } : undefined;
}
const recordingStatus: Record<RecordingNoticeKind, NonNullable<FeedbackDetails["recordingStatus"]>> = {
   "recording-starting": "starting",
   "recording-progress": "starting",
   "recording-started": "recording",
   "game-found": "recording",
   "game-lost": "paused",
   "recording-paused": "paused",
   "recording-resumed": "recording",
   "recording-stopped": "stopped",
   "critical-error": "error",
};
/** A clip or source thumbnail fills the banner tile. Without one, the application icon sits inside it. */
function bannerArtwork(thumbnail: string | undefined, icon: string | undefined): FeedbackDetails {
   return thumbnail ? { artwork: thumbnail } : { artwork: icon ?? "", artworkIcon: true };
}
/** Finding a game or application shows its own icon. Without one, it falls back to the capture graphic. */
function capturedArtwork(kind: RecordingNoticeKind): FeedbackDetails {
   const icon = kind === "game-found" || kind === "recording-resumed" ? lastRecordingArtwork?.application.icon : undefined;
   return icon ? { artwork: icon, artworkIcon: true } : { recordingStatus: recordingStatus[kind] };
}
/** Linux capture follows the chosen window's process. Only an application AcroClip can name is found again after that exits. */
function chosenApplicationClosed(): boolean {
   if (process.platform !== "linux" || preferences.sourceKind !== "app" || preferences.sourceApplicationId) return false;
   const pid = captureSources.processOf(preferences.sourceId);
   if (!pid) return false;
   try {
      process.kill(pid, 0);
      return false;
   } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
   }
}
const recordingNotices = new RecordingNotices(
   (entry) => {
      // A new attempt retires the previous capture error waiting in the status bar.
      if (entry.kind === "recording-starting") send({ type: "notice-clear", key: "capture" });
      notice(
         entry.message,
         entry.error,
         entry.kind,
         "background",
         { key: "capture", ...(entry.detail ? { detail: entry.detail } : {}) },
         { ...capturedArtwork(entry.kind), ...(entry.error ? { errorTitle: entry.message } : {}) }
      );
   },
   Date.now,
   chosenApplicationClosed
);

// The status bar shows low storage as a condition, so the app side stays quiet here.
const storage = new StorageMonitor({
   onChange: () => emitState(),
   onWarning: (message, detail) => notice(message, false, "info", "native", { tone: "warning", detail }),
   onUnreadable: () => log(`storage: couldn't read free space for ${collections.root}`, "warn"),
});
const portalToken = portalTokenStore(join(app.getPath("userData"), "portal-restore-token"), (message) => log(message, "warn"));
const portalWindowToken = portalTokenStore(join(app.getPath("userData"), "portal-window-token"), (message) => log(message, "warn"));
const recorder = new Recorder({
   gameCatalogPath: join(app.getPath("userData"), "game-catalog.json"),
   onDesktopGameTick: () => void watchDesktopGame().catch(() => undefined),
   onCatalogWarning: (message) => log(message),
   onWarning: (message) => log(`recorder: ${message}`, "warn"),
   onAudioMonitorError: (monitorError, listeningError) =>
      send({ type: "audio-monitor", monitorError, ...(listeningError !== undefined ? { listeningError } : {}) }),
   onPreviewFrame: (frame) => {
      if (!previewFromRecorder || !previewSourceId || !windowShown()) return;
      const contents = mainContents();
      if (!contents || previewFramePending) return;
      previewFramePending = true;
      contents.send("preview-frame", frame);
   },
   onAudioLevels: (levels) => {
      if (!metersShown || !windowShown()) return;
      // Every source reports about 30 times a second. They share one event per frame.
      meterLevels.capture = levels.capture * 100;
      meterLevels.microphone = levels.microphone * 100;
      for (const [id, level] of Object.entries(levels.additional ?? {})) meterLevels.additional[id] = level * 100;
      meterFlush ??= setTimeout(() => {
         meterFlush = null;
         if (metersShown) send({ type: "audio-levels", levels: meterLevels });
         meterLevels = { capture: meterLevels.capture, microphone: meterLevels.microphone, additional: {} };
      }, 33);
   },
   nativePath: helperPath("acroclip-recorder"),
   portalToken,
   portalWindowToken,
   portalLayout: portalTokenStore(join(app.getPath("userData"), "portal-screen-layout"), (message) => log(message, "warn")),
   screenLayout: () =>
      createHash("sha256")
         .update(
            JSON.stringify(screen.getAllDisplays().map(({ label, size, scaleFactor, rotation }) => [label, size.width, size.height, scaleFactor, rotation]))
         )
         .digest("hex"),
   systemPicker: () => preferences.systemPicker,
   onPortalPicks: () => {
      captureSources.invalidate();
      void captureSources
         .list()
         .then((sources) => send({ type: "capture-sources", sources }))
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
   },
   onState: (current) => {
      logCaptureState(current);
      updateActivity();
      const footage = bufferedCaptureSource(current);
      if (current.state === "recording") lastRecordingArtwork = recordingArtwork(footage, captureSources.cached, lastRecordingArtwork);
      trackCaptureSession(current);
      recordingNotices.state(current, closingRequested);
      updateStorageActivity();
      // A save the recorder rejected or dropped never lands.
      const saving = savingClips.filter((item) => !item.path || recorder.pendingSavePaths.some((pending) => samePath(pending, item.path!)));
      if (saving.length !== savingClips.length) {
         savingClips = saving;
         emitState();
      }
      applyPendingPreferences();
      updatePresence();
      // The helper reports every second. Only a change reaches the window.
      const event = windowShown() ? stateChanges.recorder(recorderState()) : undefined;
      if (event) send(event);
      updateTray();
   },
   onError: (message, context) =>
      queueMicrotask(() => {
         if (recordingNotices.handledError(message)) return;
         criticalFailure(
            context === "save" ? "Couldn't save clip" : context === "saved-clip" ? "Problem with the saved clip" : "Capture error",
            message,
            context === "capture" ? "capture" : "save"
         );
      }),
   onSaved: async (path, source, _requestId, capture) => {
      let clip: Clip;
      try {
         clip = await collections.registerRecording(path, source, capture.application, preferences.folderLayout === "application");
      } finally {
         savingClips = savingClips.filter((item) => !item.path || !samePath(item.path, path));
      }
      emitState();
      const request = [...savesRequested].find(([requested]) => samePath(requested, path));
      if (request) savesRequested.delete(request[0]);
      const footage: SavedFootage = {
         clipId: clip.id,
         session: capture.previousFootage ? "" : (request?.[1].session ?? ""),
         ...footageWindow(request?.[1].requestedAt ?? Date.now(), capture.secondsSinceCapture, clip.duration),
      };
      log(
         `save: ready after ${request ? Date.now() - request[1].requestedAt : "?"} ms, ${clip.duration.toFixed(1)} s ending ${capture.secondsSinceCapture.toFixed(2)} s before the request, ${clip.width}x${clip.height}, ${clip.tracks.length} audio tracks, ${Math.round(clip.size / 1024)} KiB${capture.previousFootage ? ", from previous footage" : ""}`
      );
      const previous = saveChain.previous;
      // An extension is recorded once its merge settles, but as of when the clip landed.
      const landedAt = Date.now();
      const record = (outcome: "saved" | "extended", into?: string) =>
         stats.record(
            {
               type: "save",
               clipId: clip.id,
               ...(request ? { latencyMs: Math.max(0, landedAt - request[1].requestedAt) } : {}),
               seconds: clip.duration,
               outcome,
               ...(into ? { into } : {}),
               ...(capture.application?.id ? { application: capture.application.id } : {}),
               ...(clip.source ? { source: clip.source } : {}),
               ...(request ? { trigger: request[1].trigger, ...request[1].capture } : {}),
               bufferSeconds: preferences.clipSeconds,
            },
            landedAt
         );
      const candidate = mergeCandidate(previous, footage, {
         mode: preferences.overlapClips,
         clipSeconds: preferences.clipSeconds,
         previousUntouched: !!previous && collections.untouched(previous.clipId),
      });
      // The merge keeps the newer clip's path, so its name and thumbnail describe either outcome.
      const banner: FeedbackDetails = {
         detail: basename(path),
         open: { clip: clip.id, path },
         ...bannerArtwork(feedbackThumbnail(clip.thumbnail), capture.application?.icon),
      };
      if (!candidate.merge || !previous) {
         if (!candidate.merge && previous && preferences.overlapClips === "merge") log(`save: kept as its own clip, ${candidate.reason}`);
         saveChain.saved(footage);
         record("saved");
         if (!capture.previousFootage) countRecordingClip();
         reportSave({ kind: "saved", previousFootage: capture.previousFootage, secondsSinceCapture: capture.secondsSinceCapture }, banner);
         autoShare(clip.id);
         return;
      }
      reportSave({ kind: "extended", seconds: candidate.seconds, added: candidate.added }, banner);
      const olderName = basename(collections.clips.find((item) => item.id === previous.clipId)?.path ?? previous.clipId);
      log(`merge: extending "${olderName}" with "${basename(path)}"${saveChain.busy ? " after the merges before it" : ""}`);
      saveChain.extend(footage, (result) => {
         const merged = !(result.outcome instanceof Error) && result.outcome.merged;
         record(merged ? "extended" : "saved", merged ? previous.clipId : undefined);
         reportMerge(result, olderName, basename(path));
         if (!merged) countRecordingClip();
         for (const id of result.share) autoShare(id);
      });
   },
});
const captureSources = new CaptureSources(
   recorder,
   () => mainWindow?.getMediaSourceId().split(":")[1] ?? "",
   (sources) => {
      send({ type: "capture-sources", sources });
      void collections.enrichApplications(applicationArtwork(sources)).catch(() => undefined);
   },
   rasterizeIcon
);
/** Electron decodes no SVG outside a page, and clips and banners keep icons as PNG. */
async function rasterizeIcon(svg: string): Promise<string | undefined> {
   const value: unknown = await mainContents()?.executeJavaScript(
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
function errorMessage(error: unknown): string {
   return typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "Couldn't finish that. If it keeps happening, export logs from Settings.";
}
function recorderState(): RecorderState {
   const current = recorder.status;
   const exposed: RecorderState = startingCapture && current.state === "stopped" ? { ...current, state: "starting", message: "Starting capture" } : current;
   const startingDetail = recordingNotices.startingDetail;
   return startingDetail === undefined ? exposed : { ...exposed, startingDetail };
}
/** Requested clips that haven't landed. Each goes when its clip registers or its save fails. */
let savingClips: SavingClip[] = [];
function setSaving(id: string, patch: Partial<SavingClip> | null) {
   savingClips = patch ? savingClips.map((item) => (item.id === id ? { ...item, ...patch } : item)) : savingClips.filter((item) => item.id !== id);
   emitState();
}
function state(): AppState {
   return {
      windowVisible: windowShown(),
      background: activity.background,
      storageWarning: storage.warning,
      preferences,
      clips: collections.clips,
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
      recorder: recorderState(),
      pendingPreferences,
      savingClips,
      update: updates.state,
      version: app.getVersion(),
      platform: process.platform,
   };
}
function send(event: AppEvent) {
   if (!mainWindow || mainWindow.isDestroyed()) return;
   if (event.type !== "visibility" && !windowShown()) return;
   mainWindow.webContents.send("app-event", event);
}
function emitState() {
   if (!preferences) return;
   updateStorageActivity();
   applyPendingPreferences();
   libraryRefresh.update(collections.root, libraryInView());
   // Do not advance the baseline while the renderer cannot receive updates.
   if (!windowShown()) return;
   const event = stateChanges.event(state());
   if (event) send(event);
}
function updateStorageActivity() {
   storage.setActivity(collections.root, captureActive() || recorder.status.pendingSaves > 0 || collections.pendingJobs.length > 0);
}
function mediaUrl(path: string): string {
   const full = resolve(path);
   let id = mediaKeys.get(full);
   if (!id) {
      id = randomUUID();
      mediaKeys.set(full, id);
      mediaFiles.set(id, full);
   }
   return `acroclip-media://local/${id}`;
}
function feedbackThumbnail(url: string): string {
   try {
      const path = mediaFiles.get(new URL(url).pathname.slice(1));
      if (!path) return "";
      const image = nativeImage.createFromPath(path);
      return image.isEmpty() ? "" : image.resize({ height: 128 }).toDataURL();
   } catch {
      return "";
   }
}
/** Diagnostics never throw into the caller: a full disk must not break capture. */
function log(message: string, level: LogLevel = "info") {
   diagnostics.log(message, level);
}
let visibleNotificationAction: NotificationAction | null = null;
/** Capture and save errors each keep one chip, replaced by the next error and cleared once that part works again. */
function criticalFailure(title: string, detail: string, key: "capture" | "save" = "capture"): void {
   notice(title, true, "critical-error", "background", { key, ...(detail ? { detail } : {}) }, { errorTitle: title, recordingStatus: "error" });
}
/** `surface` only applies to refusals like "already running". Capture and save failures always reach the banner. */
function captureActionError(error: unknown, surface: NoticeSurface = "background"): void {
   const message = errorMessage(error);
   const save = error instanceof SaveFailure;
   const report = captureErrorReport(
      message,
      { save, timedOut: save && error.cause instanceof CaptureTimeout },
      { handled: recordingNotices.handledError(message), errored: recorder.status.state === "error", reported: recordingNotices.hasReportedError }
   );
   if (report.type === "log") log(message, "error");
   else if (report.type === "critical") criticalFailure(report.title, report.detail, report.key);
   else if (report.type === "notice") notice(message, true, "info", surface);
}
function notice(
   message: string,
   error = false,
   kind: NoticeKind = "info",
   surface: NoticeSurface = "background",
   options: NoticeOptions = {},
   details: FeedbackDetails = {}
) {
   const route = routeNotice(message, error, kind, surface, options, { preferences, focused: windowShown() && !!mainWindow?.isFocused() });
   if (route.app) send({ type: "notice", ...route.app });
   log(options.detail ? `${message}. ${options.detail}` : message, error ? "error" : options.tone === "warning" ? "warn" : "info");
   if (!route.feedback) return;
   feedbackUpdates = feedbackUpdates.then(() => showFeedback(message, error, kind, options, details)).catch(() => undefined);
}
function showFeedback(message: string, error: boolean, kind: NoticeKind, options: NoticeOptions, details: FeedbackDetails) {
   const request = feedbackRequest(error, kind, options, preferences, visibleNotificationAction);
   if (request.visual) visibleNotificationAction = request.action;
   const sound =
      request.sound && !sharedDesktop ? join(isPackagedApp() ? process.resourcesPath : resolve(here, "../../resources"), "feedback", request.sound) : undefined;
   const open = details.open ?? bannerOpen(kind);
   feedback.show(message, error, request.busy, {
      ...details,
      ...(open ? { open } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
      completed: request.completed,
      replay: request.replay,
      pulse: request.pulse,
      visual: request.visual,
      preserveBanner: request.preserveBanner,
      ...(sound ? { sound } : {}),
   });
}
function refreshNotificationVisibility(): void {
   if (visibleNotificationAction && !notificationDelivery(preferences, visibleNotificationAction).banner) {
      feedback.show("", false, false, { visual: false });
      visibleNotificationAction = null;
   }
}
let lastRecordingArtwork: RecordingArtwork | undefined;
/** Test runs never touch the Discord status of whoever runs them. */
const presence = new DiscordPresence({
   clientId: process.env["ACROCLIP_TEST"] === "1" ? "" : DISCORD_CLIENT_ID,
   pid: process.pid,
   paths: () => discordIpcPaths(process.platform, process.env),
   log: (message, level) => log(`discord: ${message}`, level),
});
/** The game a desktop capture's Discord status names, which outlasts a moment behind another window. */
let desktopGamePlayed: ApplicationArtwork | undefined;
const presenceSession = new PresenceSession();
/** The last name the status gave each captured window, for while it's missing from the window list. */
let presenceLabel = { sourceId: "", name: "" };
/**
 * What the status calls a captured app: the game's name, or the short name its window shows, as in
 * the source list. The executable's name reads "electron" or "Steam Client WebHelper" instead.
 */
function presenceAppName(footageId: string | undefined): string | undefined {
   const sourceId = footageId?.split(":")[1];
   if (!sourceId) return undefined;
   const source = captureSources.cached.find((item) => item.kind === "app" && item.id.split(":")[1] === sourceId);
   const name = source && (source.gameName ?? normalizeApplicationLabel(source.name));
   if (name) presenceLabel = { sourceId, name };
   return presenceLabel.sourceId === sourceId ? presenceLabel.name : undefined;
}
function countRecordingClip() {
   if (presenceSession.countClip()) updatePresence();
}
/** The game is the captured app, or the recognized game filling a captured screen. */
function updatePresence() {
   if (!preferences) return;
   const recording = recorder.status.state === "recording";
   const footage = bufferedCaptureSource(recorder.status);
   const application = !recording
      ? undefined
      : footage.kind === "app"
        ? lastRecordingArtwork?.application
        : footage.kind === "screen"
          ? desktopGamePlayed
          : undefined;
   const art = application && preferences.discordPresence !== "off" ? recorder.gameIcon(application.id) : undefined;
   const name = !recording ? undefined : footage.kind === "app" ? presenceAppName(footage.id) : application?.name;
   const named: PresenceGame | undefined = name ? { name, ...(art ? { icon: discordGameIcon(art.id, art.icon) } : {}) } : undefined;
   presence.set(presenceActivity({ level: preferences.discordPresence, ...presenceSession.update(recorder.status.state, named, Date.now()) }));
}
// Saves waiting for the recorder, by destination, and the last clip a new save may merge into.
const savesRequested = new Map<
   string,
   { requestedAt: number; session: string; trigger: SaveTrigger; capture: { mode?: SourceKind; screen?: string; sessionClip?: number } }
>();
const saveChain = new SaveChain(async (olderId, newerId) => {
   const sharesCancelled = await collections.cancelAutomaticShareables(olderId);
   const outcome = await collections.mergeRecordings(olderId, newerId, (path) => shell.trashItem(path));
   emitState();
   return { ...outcome, sharesCancelled };
});
/** A merge reports after its save was announced. Its correction shows on the save banner without a second chime. */
function reportSave(outcome: SaveOutcome, details: FeedbackDetails = {}) {
   const correction = outcome.kind === "kept-both" || outcome.kind === "extended-previous-kept";
   if (!correction) send({ type: "notice-clear", key: "save" });
   const { message, detail } = saveOutcomeNotice(outcome);
   // Keeping both corrects a banner that said "extended". It also waits in the app, in case the banner went by unseen.
   const keptBoth = outcome.kind === "kept-both";
   notice(
      message,
      false,
      correction ? "save-note" : "saved",
      keptBoth ? "background" : "native",
      {
         ...(detail ? { detail } : {}),
         ...(keptBoth ? { tone: "warning" as const } : {}),
      },
      details
   );
}
/** Every merge outcome reaches the log, so a log tells a finished merge from one that never ran. */
function reportMerge(result: ChainSettled<MergeOutcome & { sharesCancelled: boolean }>, older: string, newer: string) {
   const took = `${(result.milliseconds / 1000).toFixed(1)} s`;
   const { outcome } = result;
   if (outcome instanceof Error || !outcome.merged) {
      const reason = outcome instanceof Error ? `${outcome.message} (unexpected)` : outcome.reason;
      log(`merge: kept "${older}" and "${newer}" apart after ${took}: ${reason}`, outcome instanceof Error ? "error" : "warn");
      reportSave({ kind: "kept-both" });
      return;
   }
   log(
      `merge: extended "${older}" into "${newer}" in ${took}, now ${outcome.duration.toFixed(1)} s and ${Math.round(outcome.size / 1024)} KiB${outcome.previousKept ? ", but the older clip couldn't go to the trash" : ""}`
   );
   if (outcome.previousKept) reportSave({ kind: "extended-previous-kept" });
   else if (windowShown() && mainWindow?.isFocused()) notice("Extended the previous clip. The shorter version is in the trash.", false, "info", "app");
}
function autoShare(clipId: string) {
   if (closingRequested) return;
   const clip = collections.clips.find((item) => item.id === clipId);
   if (!clip || !preferences.autoShare || !shareableTargetAllowed(clip.size, preferences.shareSizeMB)) return;
   void collections.createShareable(clip.id, preferences.shareSizeMB, true).catch((e) => notice(errorMessage(e), true));
}
/** Only the launch itself may stay in the tray. A window made later was asked for. */
let firstWindow = true;
let visibilityChanged = (): void => undefined;
function createWindow() {
   pageHidden = false;
   stateChanges.reset();
   const workArea = process.platform === "linux" ? screen.getPrimaryDisplay().workAreaSize : { width: 1380, height: 900 };
   mainWindow = new BrowserWindow({
      width: Math.min(1380, workArea.width),
      height: Math.min(900, workArea.height),
      minWidth: Math.min(980, workArea.width),
      minHeight: Math.min(680, workArea.height),
      backgroundColor: "#0d0c0f",
      frame: process.platform !== "win32",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      title: "AcroClip",
      icon: iconPath(),
      show: false,
      webPreferences: { preload: join(here, "../preload/index.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
   });
   if (process.platform === "linux") mainWindow.removeMenu();
   if (iconsCapturing) showWindowCapturing(mainWindow);
   if (!isPackagedApp()) {
      const contents = mainWindow.webContents;
      contents.on("before-input-event", (event, input) => {
         const inspectShortcut =
            input.key === "F12" ||
            (input.key.toLowerCase() === "i" && (process.platform === "darwin" ? input.meta && input.alt : input.control && input.shift));
         if (input.type !== "keyDown" || input.isAutoRepeat || !inspectShortcut) return;
         event.preventDefault();
         contents.toggleDevTools();
      });
   }
   if (process.platform === "win32") {
      // Taskbar relaunches go through the launcher, so they show the splash too.
      mainWindow.setAppDetails({
         appId: windowsAppId(),
         // In development the executable is Electron's own, so the taskbar would show its icon instead of ours.
         appIconPath: isPackagedApp() ? process.execPath : iconPath(),
         appIconIndex: 0,
         relaunchDisplayName: "AcroClip",
         relaunchCommand: isPackagedApp() ? `"${launcherPath()}"` : `"${process.execPath}" "${app.getAppPath()}"`,
      });
   }
   mainWindow.once("ready-to-show", () => {
      const stayInTray = firstWindow && preferences.startInTray && preferences.setupComplete && launchedAtLogin();
      firstWindow = false;
      if (!stayInTray) mainWindow?.show();
      // The launcher's native splash gives way to the app's own startup screen.
      releaseSplash();
   });
   // In-app navigation uses pushState, and did-start-loading fires for those too.
   mainWindow.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame || isSameDocument) return;
      stateChanges.reset();
      metersShown = false;
      pageHidden = false;
      recorder.setMeters(false);
      previewSourceId = null;
      previewFramePending = false;
      syncRecorderPreview();
   });
   visibilityChanged = () => {
      const visible = windowShown();
      recorder.setMeters(metersShown && visible);
      trackWindow(visible);
      updateActivity();
      libraryRefresh.update(collections.root, libraryInView());
      if (!visible) {
         suspendShortcuts(false);
         previewSourceId = null;
         syncRecorderPreview();
         void recorder.monitorAudio(null).catch(() => undefined);
         void recorder.listenAudio(null).catch(() => undefined);
      }
      // The background flag lands before the window counts as visible, so an unfocused return stays paused.
      if (visible) emitState();
      send({ type: "visibility", visible });
   };
   mainWindow.on("focus", updateActivity);
   mainWindow.on("blur", updateActivity);
   mainWindow.on("show", visibilityChanged);
   mainWindow.on("hide", visibilityChanged);
   mainWindow.on("minimize", visibilityChanged);
   mainWindow.on("restore", visibilityChanged);
   mainWindow.on("close", (event) => {
      if (!quitting) {
         event.preventDefault();
         if (process.platform === "linux") void requestExit();
         else mainWindow?.hide();
      }
   });
   mainWindow.webContents.on("render-process-gone", (_event, details) => {
      log(`renderer: gone (${details.reason}, exit code ${details.exitCode})`, details.reason === "clean-exit" ? "info" : "error");
      playbackRequest?.controller.abort();
      previewSourceId = null;
      previewFramePending = false;
      syncRecorderPreview();
      suspendShortcuts(false);
      void recorder.listenAudio(null).catch(() => undefined);
   });
   mainWindow.webContents.on("did-start-navigation", (navigation) => {
      if (navigation.isMainFrame) {
         // In-app history updates keep the current renderer and its playback request.
         if (!navigation.isSameDocument) playbackRequest?.controller.abort();
         suspendShortcuts(false);
         void recorder.listenAudio(null).catch(() => undefined);
      }
   });
   mainWindow.on("unresponsive", () => log("renderer: window stopped responding", "warn"));
   mainWindow.on("responsive", () => log("renderer: window responds again"));
   mainWindow.webContents.on("preload-error", (_event, path, error) => log(`renderer: preload ${path} failed: ${error.stack ?? error.message}`, "error"));
   mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
   mainWindow.webContents.on("will-navigate", (event, url) => {
      if (url !== mainContents()?.getURL()) event.preventDefault();
   });
   const dev = process.env["ELECTRON_RENDERER_URL"];
   if (dev) void mainWindow.loadURL(dev);
   else void mainWindow.loadFile(join(here, "../renderer/index.html"));
}
function appIcon(file: string) {
   const image = nativeImage.createFromPath(iconFile(file));
   if (image.isEmpty()) throw new Error("AcroClip's app icon is missing. Rebuild the app icons.");
   return image;
}
function trayIcon(capturing = false) {
   return appIcon(capturing ? "icon-recording.png" : "icon.png").resize({ width: 20, height: 20 });
}
let iconsCapturing = false;
function showCapturing(tray: Tray, capturing: boolean) {
   iconsCapturing = capturing;
   tray.setImage(trayIcon(capturing));
   if (process.platform === "darwin") app.dock?.setIcon(appIcon(capturing ? "icon-recording.png" : "icon.png"));
   if (mainWindow) showWindowCapturing(mainWindow);
}
function showWindowCapturing(window: BrowserWindow) {
   if (process.platform === "win32") window.setOverlayIcon(iconsCapturing ? appIcon("recording-overlay.png") : null, iconsCapturing ? "Capturing" : "");
   else if (process.platform !== "darwin") window.setIcon(appIcon(iconsCapturing ? "icon-recording.png" : "icon.png"));
}
function updateTray() {
   // The recorder reports here about once a second while capturing, which keeps the last target fresh for the stop banner.
   noteBannerTarget();
   showTrayStatus?.(recorder.status, !!startingCapture);
}
async function ensureMicrophoneAccess(value: Preferences): Promise<void> {
   if (process.platform === "darwin" && needsMicrophonePermission(value) && systemPreferences.getMediaAccessStatus("microphone") !== "granted") {
      if (!(await systemPreferences.askForMediaAccess("microphone")))
         throw new Error("Allow microphone access in System Settings, or mute microphone sources.");
   }
}
/** Keeps an app source's application with it, so the same app's next window still matches. */
function withSourceApplication(next: Preferences): Preferences {
   if (next.sourceKind !== "app" || !next.sourceId) return next;
   if (next.sourceId === preferences.sourceId && next.sourceApplicationId) return next;
   const source = captureSources.cached.find((item) => item.id === next.sourceId);
   // A window AcroClip can't name gets no application, rather than the previous choice's.
   if (!source?.applicationId) return { ...next, sourceApplicationId: "", sourceApplicationName: "" };
   return { ...next, sourceApplicationId: source.applicationId, sourceApplicationName: source.applicationName ?? source.name };
}
/**
 * After capture found an app source's window, saves that window and its application. A choice
 * saved before AcroClip kept the application learns it here, and the Capture page keeps showing
 * the choice as selected after the app restarted.
 */
function rememberSourceApplication(available: CaptureSource[]): void {
   if (preferences.sourceKind !== "app") return;
   const source = captureSourceFor(available, preferences);
   if (!source?.applicationId || (source.id === preferences.sourceId && source.applicationId === preferences.sourceApplicationId)) return;
   preferences = {
      ...preferences,
      sourceId: source.id,
      sourceApplicationId: source.applicationId,
      sourceApplicationName: source.applicationName ?? source.name,
   };
   const written = preferences;
   preferenceWrites = preferenceWrites.catch(() => undefined).then(() => writePreferences(preferencePath, written));
   recorder.updatePreferences(written);
   emitState();
}
/** `quiet` is for starts AcroClip makes itself, like capturing on launch. Only failures speak up. */
async function startRecording(options: { quiet?: boolean } = {}) {
   if (sharedDesktop) throw new Error("Capture is off in this test run, because it would record the screen of the person at the computer.");
   if (!preferences.setupComplete) throw new Error("Finish setup before capturing.");
   if (closingRequested) throw new Error("AcroClip is preparing to exit. Keep the app open to capture.");
   if (captureActive()) throw new Error("Capture is already running.");
   lastRecordingArtwork = undefined;
   desktopGamePlayed = undefined;
   recordingNotices.starting(preferences.sourceKind === "auto" ? "Automatic game detection" : recordingSourceLabel(preferences, captureSources.cached), {
      appKnown: preferences.sourceKind !== "app" || !!preferences.sourceApplicationId,
      mode: preferences.sourceKind,
      quiet: options.quiet === true,
   });
   startingCapture = (async () => {
      await preferenceWrites.catch(() => undefined);
      await ensureMicrophoneAccess(preferences);
      const available = await captureSources.list();
      if (closingRequested) throw new Error("AcroClip is preparing to exit. Keep the app open to capture.");
      await recorder.start(preferences, available);
      rememberSourceApplication(available);
   })();
   emitState();
   updateTray();
   try {
      await startingCapture;
   } catch (error) {
      recordingNotices.startFailed(errorMessage(error));
      throw error;
   } finally {
      startingCapture = null;
      emitState();
      updateTray();
   }
}
/** A source the user picks mid-capture is a move, not a find or a loss, so notices start over from it. */
async function switchCaptureSource(value: Preferences, sources: CaptureSource[]) {
   recordingNotices.switching(value.sourceKind);
   try {
      await recorder.switchSource(value, sources);
   } finally {
      recordingNotices.switched();
   }
}
/** A restart for a settings change stops without telling the user, and starts again quietly. */
async function stopRecording(options: { restart?: boolean } = {}) {
   if (!startingCapture && !["starting", "recording", "waiting"].includes(recorder.status.state)) return;
   recordingNotices.stoppingRequested(options.restart === true);
   await startingCapture?.catch(() => undefined);
   try {
      await recorder.stop();
   } catch (error) {
      recordingNotices.stopFailed();
      throw error;
   }
}
/**
 * The recognized game filling the captured screen, if any, and every recognized game open at all.
 * A slow or failed lookup finds none, and a clip just saves as Desktop.
 */
async function desktopCaptureGames(screenId: string | undefined): Promise<{ inFront: ApplicationArtwork | undefined; open: ApplicationArtwork[] }> {
   try {
      const candidates = await Promise.race([
         recorder.games(preferences.customGames),
         new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Game lookup took too long")), 1000)),
      ]);
      const artwork = (game: GameCandidate): ApplicationArtwork | undefined => {
         if (!game.gameName) return undefined;
         const id = applicationId(game.executable, game.gameId);
         return { id, icon: captureSources.cached.find((source) => source.applicationId === id)?.appIcon ?? "", name: game.gameName };
      };
      const front = desktopGame(
         candidates,
         captureSources.cached.find((source) => source.id === screenId),
         screen.getAllDisplays().length
      );
      return {
         inFront: front && artwork(front),
         open: candidates.flatMap((candidate) => (candidate.gameId ? (artwork(candidate) ?? []) : [])),
      };
   } catch {
      return { inFront: undefined, open: [] };
   }
}
const desktopCaptureGame = async (screenId: string | undefined) => (await desktopCaptureGames(screenId)).inFront;
/** Long enough to cover the longest merged clip. */
const desktopWatch = new DesktopGameWatch<ApplicationArtwork>(11 * 60_000);
let desktopWatchSource = "";
let desktopWatching = false;
/** Starts a fresh watch whenever the capture or the screen changes, so another session's games never leak in. */
function desktopWatchFor(footage: ReturnType<typeof bufferedCaptureSource>): boolean {
   const source = capturing() && footage.kind === "screen" ? `${recorder.status.startedAt}:${footage.id ?? ""}` : "";
   if (source !== desktopWatchSource) {
      desktopWatch.clear();
      desktopWatchSource = source;
      desktopGamePlayed = undefined;
   }
   return source !== "";
}
async function watchDesktopGame(): Promise<void> {
   if (desktopWatching) return;
   desktopWatching = true;
   try {
      const footage = bufferedCaptureSource(recorder.status);
      if (desktopWatchFor(footage)) {
         const watched = desktopWatchSource;
         const games = await desktopCaptureGames(footage.id);
         desktopWatch.record(Date.now(), games.inFront);
         // A capture that changed during the lookup starts over without this sample.
         if (watched !== desktopWatchSource) return;
         desktopGamePlayed = presenceDesktopGame(games.inFront, desktopGamePlayed, games.open);
         updatePresence();
      }
   } finally {
      desktopWatching = false;
   }
}
async function saveClip(trigger: SaveTrigger) {
   const requestedAt = Date.now();
   if (closingRequested) throw new Error("AcroClip is preparing to exit. Keep the app open to save another clip.");
   // Saving while nothing is recording does nothing, by design. That is not an error.
   if (!capturing()) {
      log(`save: ignored from ${trigger} because capture is off`);
      return;
   }
   if (!collections.root) throw new Error("The collection folder is still opening. Try saving again when it is available.");
   const saving = randomUUID();
   const footage = bufferedCaptureSource(recorder.status);
   const picture = captureSources.cached.find((source) => source.id === footage.id)?.thumbnail;
   savingClips = [...savingClips, { id: saving, requestedAt, name: "", ...(picture && picture.length > 64 ? { thumbnail: picture } : {}) }];
   try {
      send({ type: "clip-action" });
      emitState();
      const shownGame = footage.kind === "screen" ? desktopCaptureGame(footage.id) : Promise.resolve(undefined);
      await collections.finishFileChanges();
      lastRecordingArtwork = recordingArtwork(footage, captureSources.cached, lastRecordingArtwork);
      // A desktop clip is credited to the recognized game that filled most of it, or sat in front when it
      // was saved. It files under that game, but the clip and its name stay Desktop: that is how it was captured.
      const watched = desktopWatchFor(footage);
      const application =
         lastRecordingArtwork?.application ??
         (watched
            ? desktopWatch.pick(
                 footageWindow(requestedAt, 0, Math.min(preferences.clipSeconds, recorder.status.availableSeconds)).start,
                 requestedAt,
                 await shownGame
              )
            : await shownGame);
      const captureLabel = normalizeApplicationLabel(
         footage.name || (preferences.sourceKind === "auto" ? "Game" : recordingSourceLabel(preferences, captureSources.cached))
      );
      const applicationName = application?.name ?? captureLabel;
      const destination = recordingDestination(
         { ...preferences, collection: collections.root },
         footage.kind === "screen" ? captureLabel : applicationName,
         new Date(requestedAt),
         recorder.pendingSavePaths,
         collections.applicationFolder(application?.id, applicationName)
      );
      setSaving(saving, { name: applicationName, ...(application?.icon ? { icon: application.icon } : {}) });
      mkdirSync(dirname(destination), { recursive: true });
      if (!withinRoot(collections.root, realpathSync(dirname(destination))))
         throw new Error("The capture folder points outside this collection. Choose another folder.");
      void storage.check(collections.root);
      const status = recorder.status;
      const session = status.startedAt ? `${status.startedAt}:${status.bufferedSourceId || status.sourceId || ""}` : "";
      // A save the recorder rejects never reports back here. One it no longer waits for is over.
      for (const path of savesRequested.keys()) if (!recorder.pendingSavePaths.some((pending) => samePath(pending, path))) savesRequested.delete(path);
      // Numbered as requested, so a save that fails still uses up its number and the next stays honest about order.
      const sessionClip = captureSession ? ++sessionSaves : undefined;
      const screen = footageScreen(footage);
      const capture = { mode: preferences.sourceKind, ...(screen ? { screen } : {}), ...(sessionClip ? { sessionClip } : {}) };
      savesRequested.set(destination, { requestedAt, session, trigger, capture });
      // Saves wait for file changes such as a merge's last step, and each second of waiting is one the clip's start loses.
      const waited = Date.now() - requestedAt;
      log(
         `save: requested by ${trigger}, ${preferences.clipSeconds} s, ${status.availableSeconds.toFixed(1)} s available from ${footage.kind ?? "unknown"}${waited > 500 ? `, ${waited} ms after the shortcut` : ""}`
      );
      try {
         await recorder.save(destination, requestedAt, application, { mode: capture.mode, ...(screen ? { screen } : {}), trigger });
      } catch (error) {
         savesRequested.delete(destination);
         throw error;
      }
      // Only now does the recorder list it, which is what keeps it from being pruned.
      setSaving(saving, { path: destination });
      // The status bar shows saves in progress, so this only reaches the desktop banner. A save that
      // will extend the last clip says so up front. Behind another pending save, the outcome isn't known yet.
      const extending =
         savesRequested.size === 1
            ? mergeCandidate(
                 saveChain.previous,
                 { clipId: "", session, ...footageWindow(requestedAt, 0, Math.min(preferences.clipSeconds, status.availableSeconds)) },
                 {
                    mode: preferences.overlapClips,
                    clipSeconds: preferences.clipSeconds,
                    previousUntouched: !!saveChain.previous && collections.untouched(saveChain.previous.clipId),
                 }
              )
            : { merge: false as const };
      notice(
         savingNotice(extending.merge ? extending.seconds : undefined),
         false,
         "saving",
         "native",
         { detail: applicationName },
         { open: { saving }, ...bannerArtwork(captureSources.cached.find((source) => source.id === footage.id)?.thumbnail, application?.icon) }
      );
   } catch (error) {
      setSaving(saving, null);
      log(`save: refused: ${errorMessage(error)}`, "error");
      throw new SaveFailure(errorMessage(error), { cause: error });
   }
}
/** Login items pass this, so starting with the computer can stay in the tray without hiding launches people make themselves. */
const startupArgument = "--startup";
const launchedAtLogin = () => process.argv.includes(startupArgument) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
async function applyStartup(enabled: boolean) {
   if (process.env["ACROCLIP_TEST"] === "1") return;
   const executable = process.env["PORTABLE_EXECUTABLE_FILE"] ?? process.env["APPIMAGE"] ?? launcherPath();
   const args = [...(isPackagedApp() ? [] : [app.getAppPath()]), startupArgument];
   if (process.platform === "linux") {
      const systemctl = (...command: string[]) => spawnSync("systemctl", ["--user", ...command], { stdio: "ignore", timeout: 2000 }).status === 0;
      const autostart = linuxAutostart(process.env, (unit) => systemctl("is-active", "--quiet", unit));
      if (enabled && autostart === "none") log("startup: this session starts no login items, so AcroClip can't start with it", "warn");
      await linuxStartup(enabled, xdgDirectory(process.env["XDG_CONFIG_HOME"], join(app.getPath("home"), ".config")), executable, args, autostart);
      // The user manager reads units again at the next login anyway. This makes a change count now.
      spawn("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" }).on("error", () => undefined);
   } else app.setLoginItemSettings({ openAtLogin: enabled, path: executable, args });
}
interface ExitOptions {
   /** The user asked to restart into an update: only destructive choices may still prompt. */
   update?: boolean;
   progress?: (message: string) => void;
}
/** Closing feels instant: a window with nothing left to finish hides at once, otherwise it fades to a spinner. */
let restoreExitFade = () => {};
function exitFeedback(work: boolean) {
   if (!mainWindow || mainWindow.isDestroyed()) return;
   if (work) void fadeForExit(mainWindow).then((restore) => (restoreExitFade = restore));
   else mainWindow.hide();
}
/** Names what exiting would interrupt, such as "1 clip is still saving and 2 shareables are still being made". */
function unfinishedWork(saves: number, shareables: number): string {
   const parts = [
      saves ? `${saves} clip${saves === 1 ? " is" : "s are"} still saving` : "",
      shareables ? `${shareables} shareable${shareables === 1 ? " is" : "s are"} still being made` : "",
   ].filter(Boolean);
   return `${parts.join(" and ")}`;
}
async function prepareExit(options: ExitOptions = {}): Promise<boolean> {
   if (exiting) return exiting;
   closingRequested = true;
   const update = options.update === true;
   const started = Date.now();
   const phase = (name: string) => {
      if (update) log(`update: exit ${name} at ${Date.now() - started} ms`);
   };
   exiting = (async () => {
      await preferenceWrites.catch(() => undefined);
      await startingCapture?.catch(() => undefined);
      if (saveChain.busy) log("exit: waiting for clip merges to finish");
      await saveChain.idle();
      await collections.finishFileChanges();
      phase("settled files");
      const saves = recorder.status.pendingSaves;
      if (update && !collections.pendingJobs.length) {
         // Restarting into an update is already the user's answer to "exit?". Clip
         // saves finish first, so no requested moment is lost to the installer.
         if (saves) options.progress?.(`Finishing ${saves === 1 ? "clip save" : `${saves} clip saves`}`);
         exitFeedback(saves > 0);
         await recorder.close();
         // A save that landed meanwhile may extend the previous clip.
         await saveChain.idle();
         phase("closed the recorder");
      } else if (saves || collections.pendingJobs.length) {
         const decision = await pendingExitDecision(
            () => !!recorder.status.pendingSaves || collections.pendingJobs.length > 0,
            async (signal) =>
               (
                  await dialog.showMessageBox({
                     type: "question",
                     title: "Exit AcroClip",
                     message: unfinishedWork(saves, collections.pendingJobs.length),
                     detail: "Exiting now cancels them.",
                     buttons: ["Finish, then exit", "Exit now", "Keep open"],
                     defaultId: 0,
                     cancelId: 2,
                     signal,
                  })
               ).response
         );
         if (decision === 2) return false;
         if (decision === 1) {
            if (recorder.status.pendingSaves) {
               const confirm = await dialog.showMessageBox({
                  type: "warning",
                  message: recorder.status.pendingSaves === 1 ? "Exit without this clip?" : "Exit without these clips?",
                  detail: recorder.status.pendingSaves === 1 ? "It hasn't finished saving." : "They haven't finished saving.",
                  buttons: ["Keep saving", "Discard and exit"],
                  defaultId: 1,
                  cancelId: 0,
               });
               if (confirm.response !== 1) return false;
            }
            for (const job of collections.pendingJobs) collections.cancelJob(job.id);
            exitFeedback(true);
            await recorder.close({ cancel: true });
            await collections.jobsSettled();
         } else {
            options.progress?.("Finishing work");
            exitFeedback(true);
            await recorder.stop();
            await recorder.close();
            await saveChain.idle();
            await collections.jobsSettled();
         }
         phase("finished work");
      } else {
         if (capturing()) {
            const result = await dialog.showMessageBox({
               type: "question",
               message: "Stop capturing and exit?",
               detail: "Unsaved recent footage will be cleared.",
               buttons: ["Exit", "Keep capturing"],
               defaultId: 0,
               cancelId: 1,
            });
            if (result.response !== 0) return false;
         }
         exitFeedback(false);
         await recorder.close();
      }
      return true;
   })();
   try {
      return await exiting;
   } finally {
      exiting = null;
      if (!quitting) closingRequested = false;
   }
}
async function prepareUpdateExit(progress: (message: string) => void): Promise<boolean> {
   // The window goes away at once so the click feels immediate. Shareables still
   // ask first, because finishing or cancelling them is the user's decision.
   if (!collections.pendingJobs.length) mainWindow?.hide();
   if (!(await prepareExit({ update: true, progress }))) {
      restoreExitFade();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
      return false;
   }
   // The update splash takes the window's place while the installer runs.
   mainWindow?.hide();
   // before-quit must not run the exit flow again while the installer waits for this process.
   quitting = true;
   closingRequested = true;
   return true;
}
function recoverUpdateExit() {
   quitting = false;
   closingRequested = false;
   if (!mainWindow || mainWindow.isDestroyed()) createWindow();
   else mainWindow.show();
   if (preferences.autoRecord && preferences.setupComplete && process.env["ACROCLIP_TEST"] !== "1")
      void startRecording({ quiet: true }).catch(captureActionError);
}
function clearBrowserCache() {
   return Promise.all([session.defaultSession.clearCache(), session.defaultSession.clearCodeCaches({})]);
}
/** Runs once the app is ready to quit: capture is closed and nothing else writes these files. */
async function factoryReset(parts: readonly ResetPart[]) {
   const root = collections.root;
   const steps: Record<ResetPart, () => Promise<unknown>> = {
      stats: async () => root && (await stats.clear(root)),
      cache: async () => {
         await clearBrowserCache();
         if (root) for (const folder of ["thumbnails", "playback"]) await rm(join(root, ".acroclip", folder), { recursive: true, force: true });
      },
      layout: () => session.defaultSession.clearStorageData({ storages: ["localstorage"] }),
      settings: async () => {
         if (preferences.startWithOS) await applyStartup(false);
         // Without a file, the next launch starts from the defaults and runs setup.
         for (const path of [preferencePath, `${preferencePath}.bak`]) await rm(path, { force: true });
      },
      logs: () => diagnostics.clear(),
   };
   // Logs go last, so a failure in another step is cleared with them rather than left behind.
   for (const part of [...parts.filter((part) => part !== "logs"), ...parts.filter((part) => part === "logs")]) {
      try {
         await steps[part]();
      } catch (error) {
         log(`maintenance: factory reset of ${part} failed: ${errorMessage(error)}`, "error");
      }
   }
}
function releaseServices() {
   diagnostics.end();
   libraryRefresh.close();
   storage.close();
   feedback.close();
   presence.close();
   globalKeys.unregisterAll();
   hyprlandShortcuts?.close();
}
async function requestExit() {
   try {
      if (await prepareExit()) {
         endCaptureSession("exit");
         trackWindow(false);
         await stats.flush();
         quitting = true;
         releaseServices();
         app.quit();
      }
   } catch (error) {
      restoreExitFade();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
      notice(`AcroClip couldn't finish exiting: ${errorMessage(error)}`, true);
   }
}
function trustedPath(path: unknown): string {
   const candidate = z.string().max(4096).parse(path);
   const full = resolve(candidate);
   if (!samePath(resolve(collections.root), full) && !fileOwner(full)) throw new Error("This file isn't part of the open collection.");
   const actual = realpathSync(full);
   if (!withinRoot(collections.root, actual)) throw new Error("This file moved outside the collection.");
   return actual;
}
/** Channels that work before the collection finishes opening. */
const collectionIndependent = new Set([
   "state",
   "sources",
   "choose-folder",
   "update-check",
   "update-download",
   "update-release",
   "update-reveal",
   "exit",
   "preferences",
   "preferences-autosave",
   "playback",
   "cancel-playback",
   "record-start",
   "record-stop",
   "record-save",
   "portal-choose",
   "portal-restore",
   "portal-forget",
   "recording-capabilities",
   "capture-shortcut",
   "preview-source",
   "monitor-audio",
   "listen-audio",
   "audio-devices",
   "games",
   "game-catalog",
   // A bug report must work when the collection is what's broken.
   "diagnostics-error",
   "logs-export",
   "bug-report",
   "history-clear",
   "factory-reset",
]);
/** Changes refused once exiting has begun. */
const changesWhileExiting = new Set([
   "preferences",
   "preferences-autosave",
   "share",
   "rename",
   "delete",
   "category",
   "record-start",
   "record-save",
   "folder-create",
   "folder-rename",
   "folder-move",
   "folder-delete",
   "clip-move",
]);
// Playback and preview report errors locally and discard obsolete requests.
// A global notice would outlive a source or file switch. Hover strips and view
// history run in the background, so their failures only reach the log.
const locallyReported = new Set([
   "playback",
   "cancel-playback",
   "preview-source",
   "monitor-audio",
   "listen-audio",
   "preferences",
   "preferences-autosave",
   "keyframes",
   "loudness",
   "stats-view",
   "stats-summary",
   "diagnostics-error",
]);
function handle(channel: string, fn: (...args: unknown[]) => unknown) {
   ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (event.sender !== mainContents()) throw new Error("Unknown window");
      try {
         if (!collectionIndependent.has(channel)) await collectionReady;
         if (closingRequested && changesWhileExiting.has(channel)) throw new Error("AcroClip is preparing to exit. Keep the app open to make changes.");
         return await fn(...args);
      } catch (e) {
         // Capture errors reach the banner even from a click, and the renderer leaves them to main.
         if (channel === "record-start" || channel === "record-stop" || channel === "record-save") captureActionError(e, "action");
         else if (locallyReported.has(channel)) {
            // A request cut short by AcroClip closing capture itself, to exit or update, is not a problem.
            if (!(e instanceof CaptureClosed)) log(`${channel}: ${errorMessage(e)}`, "warn");
         } else notice(errorMessage(e), true, "info", "action");
         throw e;
      }
   });
}
let hotkeysSuspended = false;
const hyprlandShortcuts = HyprlandShortcuts.detect(process.env, (message) => log(message, "warn"));
const portalShortcuts =
   portalDesktop && process.env["ACROCLIP_TEST"] !== "1"
      ? new PortalShortcuts(() => PortalShortcuts.spawn(helperPath("acroclip-notifier")), {
           asking: () => notice("Your desktop is asking about AcroClip's shortcuts. Allow them to save clips from any window.", false, "info", "action"),
           refused: (labels) => {
              log(`shortcuts: the desktop set no key for ${labels.join(", ")}`, "warn");
              // Desktops remember a cleared key, so a missing start and stop key is a choice. Without this one, saving needs the window.
              if (labels.includes(shortcutLabel("saveClip"))) notice("Save clip has no key. Set one in your desktop's shortcut settings.", true);
           },
           missing: (labels) => {
              for (const label of labels)
                 notice(`${label}: your keyboard layout doesn't offer that key to apps. Choose another in Settings.`, true, "info", "action");
           },
           unavailable: (reason) => {
              log(`shortcuts: unavailable: ${reason}`, "error");
              notice(
                 `Your desktop doesn't offer apps global shortcuts. To save clips, set a key in its settings that runs ${process.env["APPIMAGE"] ?? "acroclip"} --clip`,
                 true
              );
           },
           warning: (message) => log(message, "warn"),
        })
      : null;
interface GlobalKeys {
   register: (accelerator: string, callback: () => void, label?: string) => boolean;
   unregister: (accelerator: string) => void;
   unregisterAll: () => void;
}
const globalKeys: GlobalKeys = hyprlandShortcuts ??
   portalShortcuts ?? {
      register: (accelerator, callback) =>
         (process.platform !== "linux" || x11Reachable(accelerator, () => functionKeyNames(helperPath("acroclip-notifier")))) &&
         globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
      unregisterAll: () => globalShortcut.unregisterAll(),
   };
// Hyprland keeps runtime binds after AcroClip ends, for example on a signal from the session.
app.on("will-quit", () => {
   hyprlandShortcuts?.close();
   portalShortcuts?.close();
});
const installedShortcuts = new Map<ShortcutAction, string>();
function globalAction(id: ShortcutAction): void {
   const active = capturing();
   const operation =
      id === "saveClip"
         ? saveClip("shortcut")
         : id === "stopRecording" || (id === "toggleRecording" && active)
           ? stopRecording()
           : active || startingCapture
             ? Promise.resolve()
             : startRecording();
   void operation.catch(captureActionError);
}
const shortcutLabel = (id: ShortcutAction) => shortcutRegistry.find((item) => item.id === id)!.label;
function suspendShortcuts(enabled: boolean): void {
   if (hotkeysSuspended === enabled) return;
   hotkeysSuspended = enabled;
   for (const [id, key] of installedShortcuts) {
      if (enabled) globalKeys.unregister(key);
      else if (!globalKeys.register(key, () => globalAction(id), shortcutLabel(id)))
         notice(`${shortcutLabel(id)} shortcut is unavailable. Choose another in Settings.`, true, "info", "action");
   }
}
/**
 * Registers the global shortcuts for `next`. At startup (`current` null) one that can't register is reported.
 * Later, only a changed binding that can't register is refused. One that was already taken keeps failing quietly
 * instead of blocking unrelated settings, and is tried again on each save.
 */
function installShortcuts(next: Preferences, current: Preferences | null): () => void {
   // The desktop asks the user to allow the shortcuts. Before setup its window would open behind
   // AcroClip's, asking about shortcuts the user hasn't picked yet.
   if (portalShortcuts && !next.setupComplete) return () => {};
   const desired = new Map(
      shortcutRegistry
         .filter((item) => item.scope === "global")
         .map((item) => [item.id, bindingFor(next, item.id)] as const)
         .filter(([, key]) => key)
   );
   if (JSON.stringify([...desired]) === JSON.stringify([...installedShortcuts])) return () => {};
   const previous = new Map(installedShortcuts);
   const clear = () => {
      for (const key of installedShortcuts.values()) globalKeys.unregister(key);
      installedShortcuts.clear();
   };
   const restore = () => {
      clear();
      for (const [id, key] of previous) if (globalKeys.register(key, () => globalAction(id), shortcutLabel(id))) installedShortcuts.set(id, key);
   };
   clear();
   for (const [id, key] of desired) {
      if (globalKeys.register(key, () => globalAction(id), shortcutLabel(id))) installedShortcuts.set(id, key);
      else if (!current) notice(`${shortcutLabel(id)} shortcut is unavailable. Choose another in Settings.`, true);
      else if (bindingFor(current, id) !== key) {
         restore();
         throw new Error(`${shortcutLabel(id)} shortcut isn't available. Choose another key combination.`);
      }
   }
   return restore;
}
function registerIPC() {
   handle("capture-shortcut", (enabled) => suspendShortcuts(z.boolean().parse(enabled) && windowShown()));
   handle("recording-capabilities", () => recordingCapabilities());
   handle("state", () => state());
   handle("sources", (options) =>
      captureSources.list(z.object({ thumbnails: z.boolean().optional() }).strict().optional().parse(options)?.thumbnails === true && !sharedDesktop)
   );
   handle("games", async () => {
      const candidates = await recorder.games(preferences.customGames);
      return Promise.all(
         candidates.map(async (candidate) => {
            const appIcon = await captureSources.applicationIcon(candidate);
            return {
               ...candidate,
               ...(appIcon ? { appIcon } : {}),
               applicationName:
                  candidate.gameName ?? (candidate.executable ? await applicationLabel(candidate.executable) : normalizeApplicationLabel(candidate.name)),
            };
         })
      );
   });
   handle("game-catalog", () => recorder.gameCatalog());
   handle("preview-source", async (id, token) => {
      const owner = z.string().max(100).optional().parse(token);
      const requested = z.string().max(200).nullable().parse(id);
      if (requested === null) {
         if (owner && owner !== previewOwner) return;
         previewOwner = null;
         previewSourceId = null;
         syncRecorderPreview();
         return;
      }
      // Wayland sessions show the recorder's own frames. A second screen share would open another picker.
      const capabilities = process.platform === "linux" ? await recorder.capabilities() : null;
      const fromRecorder = !!capabilities?.captureBackend;
      if (fromRecorder && !capabilities?.nativePreview) throw new Error("Live preview is unavailable in this Wayland session.");
      if (requested === portalScreenId && !fromRecorder) throw new Error("System-selected capture doesn't have a separate live preview.");
      if (!windowShown() || !preferences.setupComplete) throw new Error("Open Capture to preview the capture source.");
      const selected = previewCaptureSource(captureSources.cached, preferences, recorder.status);
      if (!selected || selected.id !== requested) throw new Error("The selected preview source is unavailable.");
      previewSourceId = requested;
      previewOwner = owner ?? null;
      previewFromRecorder = fromRecorder;
      syncRecorderPreview();
   });
   handle("listen-audio", async (source) => {
      const id = z.string().max(200).nullable().parse(source);
      if (id && (!windowShown() || !preferences.setupComplete)) throw new Error("Open Capture to listen.");
      if (id && !capturing() && recorder.status.state !== "starting") await recorder.monitorAudio(preferences);
      return recorder.listenAudio(id);
   });
   handle("monitor-audio", (enabled) =>
      recorder.monitorAudio(
         z.boolean().parse(enabled) && preferences.setupComplete && windowShown()
            ? monitoringPreferences(preferences, preferences.sourceKind === "auto" || !!captureSourceFor(captureSources.cached, preferences))
            : null
      )
   );
   handle("audio-devices", (kind) => recorder.audioDevices(z.enum(["input", "output"]).default("input").parse(kind)));
   handle("choose-folder", async () => {
      const picked = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"], defaultPath: preferences.collection });
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
   });
   /**
    * Settings save as they change. What capture keeps from applying now waits in main, and the rest
    * saves, so one held change never blocks every other one. Held changes apply by themselves once
    * capture allows them, even after Settings closes.
    */
   async function autosavePreferences(value: unknown, keys: Array<keyof Preferences>): Promise<AutosaveResult> {
      let deferred: Array<keyof Preferences> = [];
      const result = await applyPreferences(
         (capture) => {
            const incoming = mergePreferenceChanges(preferences, value, keys);
            const merge = (applied: Array<keyof Preferences>) => synchronizeLegacyAudio(preferences, mergePreferenceChanges(preferences, value, applied));
            const split = splitHeldPreferences(preferences, merge, keys, capture);
            deferred = split.deferred;
            // A newer save of a held key replaces the waiting value. One that applies clears it.
            const pending: Partial<Preferences> = { ...pendingPreferences };
            for (const key of keys) {
               if (deferred.includes(key)) Object.assign(pending, { [key]: incoming[key] });
               else delete pending[key];
            }
            pendingPreferences = pending;
            return merge(split.applied);
         },
         { restartCapture: true }
      );
      if (deferred.length) log(`preferences: ${deferred.join(", ")} wait for capture to allow them`);
      return { state: result, deferred };
   }
   applyPendingPreferences = () => {
      const keys = Object.keys(pendingPreferences) as Array<keyof Preferences>;
      if (!keys.length || applyingPendingPreferences || startingCapture) return;
      const value = { ...preferences, ...pendingPreferences };
      const merge = (applied: Array<keyof Preferences>) => synchronizeLegacyAudio(preferences, mergePreferenceChanges(preferences, value, applied));
      // Most recorder reports change nothing for these keys. Only a change that can apply starts a save.
      if (!splitHeldPreferences(preferences, merge, keys, currentPreferenceCapture()).applied.length) return;
      applyingPendingPreferences = true;
      void autosavePreferences(value, keys)
         .then(({ deferred }) => {
            if (!deferred.length) log(`preferences: applied ${keys.join(", ")} once capture allowed them`);
         })
         .catch((error: unknown) => {
            // A held value that no longer fits is dropped, so it can't fail again every second.
            pendingPreferences = {};
            emitState();
            notice(`Couldn't apply settings changed during capture. ${errorMessage(error)}`, true, "info", "action");
         })
         .finally(() => {
            applyingPendingPreferences = false;
         });
   };
   /**
    * Every settings change goes through here, one at a time, and rolls back as a whole. A change
    * that needs capture restarted is refused unless the caller says the user agreed to the restart.
    */
   function applyPreferences(build: (capture: PreferenceCapture) => Preferences, options: { restartCapture?: boolean } = {}): Promise<AppState> {
      // Set once capture stopped for this change, so it starts again whether the change applied or rolled back.
      let resume = false;
      const operation = preferenceWrites
         .catch(() => undefined)
         .then(async () => {
            const capture = currentPreferenceCapture();
            const next = withSourceApplication(build(capture));
            if (capture.starting && JSON.stringify(next) !== JSON.stringify(preferences))
               throw new Error("Capture is starting. Wait before applying settings.");
            if (!next.collection.trim()) throw new Error("Choose a collection folder.");
            if (next.shortcut && !isValidShortcut(next.shortcut))
               throw new Error("That key combination isn't supported. Try a letter, number or function key.");
            if (next.collection !== preferences.collection && (recorder.status.pendingSaves || collections.pendingJobs.length))
               throw new Error("Wait for clips and shareables to finish saving before changing the collection folder.");
            const restart = capture.running && (requiresCaptureRestart(preferences, next) || next.collection !== preferences.collection);
            if (restart && !options.restartCapture) throw new Error("Stop capturing to apply these changes. Footage you haven't saved will be discarded.");
            const conflict = shortcutConflict(next, process.platform === "darwin");
            if (conflict) throw new Error(conflict);
            for (const item of shortcutRegistry) {
               const key = bindingFor(next, item.id);
               if (key && !isValidShortcut(key)) throw new Error(`Choose a valid shortcut for ${item.label}.`);
               // Only a changed binding is refused, so one saved before this rule never blocks other settings.
               const problem = item.scope === "global" && key !== bindingFor(preferences, item.id) ? globalShortcutProblem(key) : null;
               if (problem) throw new Error(problem);
            }
            const rollbackShortcuts = installShortcuts(next, preferences);
            const sourceChanged =
               next.sourceId !== preferences.sourceId ||
               next.sourceKind !== preferences.sourceKind ||
               next.desktopFallback !== preferences.desktopFallback ||
               JSON.stringify(next.customGames) !== JSON.stringify(preferences.customGames);
            const reportRollback = (error: unknown) => notice(errorMessage(error), true, "info", "action");
            const openCollection = next.setupComplete && (next.collection !== preferences.collection || !collections.root);
            try {
               if (needsMicrophonePermission(next) && !needsMicrophonePermission(preferences)) await ensureMicrophoneAccess(next);
               if (restart) {
                  log(
                     `preferences: restarting capture to apply ${(Object.keys(next) as Array<keyof Preferences>).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(preferences[key])).join(", ")}`
                  );
                  await stopRecording({ restart: true });
                  resume = true;
               }
               if (openCollection) {
                  // Events belong to the collection they happened in.
                  endCaptureSession("collection");
                  trackWindow(false);
                  await stats.flush();
                  await collections.open(next.collection);
                  trackWindow(windowShown());
               }
               if (capturing() && sourceChanged) await switchCaptureSource(next, await captureSources.list());
               if (next.startWithOS !== preferences.startWithOS) await applyStartup(next.startWithOS);
               if (capturing())
                  for (const source of next.audioSources.filter((source) => source.enabled))
                     await recorder.setAudio({ source: source.id, volume: source.volume, muted: source.muted, filters: source.filters });
               await writePreferences(preferencePath, next);
            } catch (e) {
               rollbackShortcuts();
               if (openCollection && preferences.setupComplete && collections.root !== resolve(preferences.collection))
                  await collections.open(preferences.collection).catch(reportRollback);
               if (capturing() && sourceChanged) await switchCaptureSource(preferences, captureSources.cached).catch(reportRollback);
               if (next.startWithOS !== preferences.startWithOS) await applyStartup(preferences.startWithOS).catch(reportRollback);
               if (capturing())
                  for (const source of preferences.audioSources.filter((source) => source.enabled))
                     await recorder.setAudio({ source: source.id, volume: source.volume, muted: source.muted, filters: source.filters }).catch(() => undefined);
               throw e;
            }
            if (next.sourceId !== preferences.sourceId || next.sourceKind !== preferences.sourceKind) {
               previewSourceId = null;
               syncRecorderPreview();
            }
            const changed = (Object.keys(next) as Array<keyof Preferences>).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(preferences[key]));
            preferences = next;
            if (changed.includes("systemPicker")) {
               // The recorder decides how to capture when it starts. Capture is off, or this change would still be waiting.
               await recorder.close();
               captureSources.invalidate();
            }
            feedbackUpdates = feedbackUpdates.then(refreshNotificationVisibility).catch(() => undefined);
            if (changed.length) stats.record({ type: "settings", keys: changed.slice(0, 80) });
            recorder.updatePreferences(next);
            updatePresence();
            emitState();
            return state();
         });
      preferenceWrites = operation;
      void operation
         .catch(() => undefined)
         .then(() => {
            if (resume) void startRecording({ quiet: true }).catch(() => undefined);
         });
      return operation;
   }
   handle("preferences", (value, changedKeys, options) =>
      applyPreferences(() => synchronizeLegacyAudio(preferences, mergePreferenceChanges(preferences, value, changedKeys)), {
         restartCapture: z.object({ restartCapture: z.boolean().optional() }).optional().parse(options)?.restartCapture === true,
      })
   );
   handle("preferences-autosave", (value, changedKeys) => autosavePreferences(value, preferenceKeysSchema.parse(changedKeys)));
   // Applies live like any other change, so nothing needs a restart.
   handle("preferences-reset", (value) => {
      const parts = preferenceResetSchema.parse(value);
      return applyPreferences(() => {
         if (parts.setup && (captureActive() || recorder.status.pendingSaves)) throw new Error("Stop capturing before resetting the capture setup.");
         log(`maintenance: reset ${[parts.settings ? "settings" : "", parts.setup ? "capture setup" : ""].filter(Boolean).join(" and ")}`, "warn");
         return mergePreferenceChanges(preferences, resetPreferenceGroups(preferences, parts), undefined);
      });
   });
   handle("record-start", () => startRecording());
   const portalKind = z.enum(["screen", "app"]);
   handle("portal-choose", async (value, reuse) => {
      const kind = portalKind.parse(value);
      const chosen = await recorder.choosePortal(kind, preferences, await captureSources.list(), z.boolean().parse(reuse));
      captureSources.invalidate();
      return chosen;
   });
   handle("record-stop", () => stopRecording());
   handle("record-save", () => saveClip("app"));
   handle("share", (id, target) => {
      const clipId = idSchema.parse(id);
      const targetMB = target === undefined ? preferences.shareSizeMB : z.number().min(1).max(2000).parse(target);
      const clip = collections.clips.find((item) => item.id === clipId);
      if (!clip) throw new Error("This clip is no longer in the collection.");
      if (!shareableTargetAllowed(clip.size, targetMB)) throw new Error("Choose a shareable size target no larger than the clip.");
      return collections.createShareable(clipId, targetMB);
   });
   handle("cancel-job", (id) => collections.cancelJob(idSchema.parse(id)));
   handle("rename", async (id, name) => {
      const clipId = idSchema.parse(id);
      await collections.rename(clipId, z.string().trim().min(1).max(150).parse(name));
      action("rename", clipId);
   });
   const folderPathSchema = z.string().max(4096);
   handle("folder-create", async (parent, name) => {
      const created = await collections.createFolder(folderPathSchema.parse(parent), z.string().max(150).parse(name));
      action("folder-create");
      return created;
   });
   handle("folder-rename", async (path, name) => {
      const renamed = await collections.renameFolder(folderPathSchema.parse(path), z.string().max(150).parse(name));
      action("folder-rename");
      return renamed;
   });
   // Refuse before asking, so a pending save never leads to a confirmation that cannot apply.
   handle("folder-move", async (path, destination) => {
      assertFolderChangesAllowed();
      const selected = folderPathSchema.parse(path);
      const target = folderPathSchema.parse(destination);
      const contents = await collections.inspectFolder(selected);
      const result = await dialog.showMessageBox({
         type: "question",
         message: `Move "${selected.split(/[\\/]/).at(-1)}" to "${target || "Collection"}"?`,
         detail: `${contents.clips} ${contents.clips === 1 ? "clip" : "clips"}, ${contents.otherFiles} other ${contents.otherFiles === 1 ? "file" : "files"}, ${contents.folders} ${contents.folders === 1 ? "subfolder" : "subfolders"}. All contents will move.`,
         buttons: ["Cancel", "Move folder"],
         defaultId: 1,
         cancelId: 0,
      });
      if (result.response !== 1) return null;
      const moved = await collections.moveFolder(selected, target, contents.fingerprint);
      action("folder-move");
      return moved;
   });
   handle("clip-move", async (id, destination) => {
      const clipId = idSchema.parse(id);
      const moved = await collections.moveClip(clipId, folderPathSchema.parse(destination));
      if (moved) action("move", clipId);
      return moved;
   });
   handle("folder-delete", async (path) => {
      assertFolderChangesAllowed();
      const selected = folderPathSchema.parse(path);
      const contents = await collections.inspectFolder(selected);
      const result = await dialog.showMessageBox({
         type: "warning",
         message: `Move "${selected.split(/[\\/]/).at(-1)}" and all its contents to the trash?`,
         detail: `${contents.clips} ${contents.clips === 1 ? "clip" : "clips"}, ${contents.otherFiles} other ${contents.otherFiles === 1 ? "file" : "files"}, ${contents.folders} ${contents.folders === 1 ? "subfolder" : "subfolders"}.`,
         buttons: ["Cancel", "Move to trash"],
         defaultId: 0,
         cancelId: 0,
      });
      if (result.response !== 1) return false;
      await collections.trashFolder(selected, contents.fingerprint, (directory) => shell.trashItem(directory));
      action("folder-delete");
      return true;
   });
   handle("delete", async (id, shareId, scope) => {
      const clipId = idSchema.parse(id);
      const shareableId = shareId === undefined ? undefined : idSchema.parse(shareId);
      const selection = scope === undefined ? undefined : z.literal("shareables").parse(scope);
      if (collections.pendingJobs.some((j) => j.clipId === clipId))
         throw new Error("Wait for the shareable to finish, or cancel it, before removing this clip.");
      const result = await dialog.showMessageBox({
         type: "warning",
         message: shareableId
            ? "Move this shareable to the trash?"
            : selection === "shareables"
              ? "Move all shareables for this clip to the trash?"
              : "Move this clip and its shareables to the trash?",
         buttons: ["Cancel", "Move to trash"],
         defaultId: 0,
         cancelId: 0,
      });
      if (result.response !== 1) return;
      const before = collections.clips.find((item) => item.id === clipId);
      const deleted: string[] = [];
      try {
         for (const path of await collections.filesForDeletion(clipId, shareableId, selection)) {
            await shell.trashItem(path);
            deleted.push(path);
         }
      } finally {
         await collections.removeDeleted(clipId, deleted);
         if (before && deleted.length)
            stats.record({
               type: "delete",
               clipId,
               scope: shareableId ? "shareable" : selection === "shareables" ? "shareables" : "clip",
               clipCreatedAt: before.createdAt,
               duration: before.duration,
               watched: !!before.watched,
               ...(before.applicationId ? { application: before.applicationId } : {}),
            });
      }
   });
   handle("category-reorder", (id, beforeId) => collections.reorderCategory(idSchema.parse(id), idSchema.nullable().parse(beforeId)));
   handle("category", async (operation, value) => {
      const request = categoryRequest.parse(value);
      // Tag counts compare before and after, so a no-op assignment records nothing.
      const tagsOf = (clipId: string) => new Set(collections.clips.find((clip) => clip.id === clipId)?.categories ?? []);
      const recordTags = (clipId: string, before: Set<string>) => {
         const after = tagsOf(clipId);
         if ([...after].some((id) => !before.has(id))) action("tag", clipId);
         if ([...before].some((id) => !after.has(id))) action("untag", clipId);
      };
      switch (z.enum(["create", "update", "delete", "assign", "toggle"]).parse(operation)) {
         case "create": {
            const clipId = request.clipId === undefined ? undefined : idSchema.parse(request.clipId);
            const before = clipId === undefined ? undefined : tagsOf(clipId);
            await collections.createCategory(request.name ?? "New tag", request.color ?? "#b197fc", request.icon ?? "tag", clipId);
            action("tag-create");
            if (clipId !== undefined && before) recordTags(clipId, before);
            return;
         }
         case "update":
            return collections.updateCategory(idSchema.parse(request.id), request.name ?? "", request.color ?? "#b197fc", request.icon ?? "tag");
         case "delete":
            await collections.deleteCategory(idSchema.parse(request.id));
            action("tag-delete");
            return;
         case "assign": {
            const clipId = idSchema.parse(request.clipId);
            const before = tagsOf(clipId);
            await collections.assignCategories(clipId, request.categoryIds ?? []);
            recordTags(clipId, before);
            return;
         }
         case "toggle": {
            const clipId = idSchema.parse(request.clipId);
            const before = tagsOf(clipId);
            await collections.toggleCategory(clipId, idSchema.parse(request.id));
            recordTags(clipId, before);
            return;
         }
      }
   });
   handle("clip-viewed", (id) => collections.markViewed(idSchema.parse(id)));
   handle("keyframes", (id) => collections.keyframeStrip(idSchema.parse(id)));
   handle("stats-view", (value) => {
      const event = viewEventSchema.parse(value);
      if (collections.clips.some((clip) => clip.id === event.clipId)) stats.record(event);
   });
   handle("cache-clear", async () => {
      // Rebuilding every thumbnail runs the media tools hard, which must not compete with a game.
      if (captureActive()) throw new Error("Stop capturing before clearing the cache.");
      await clearBrowserCache();
      await collections.clearCache();
      log("maintenance: cache cleared");
   });
   handle("history-clear", async (value) => {
      const parts = historyPartsSchema.parse(value);
      if (parts.stats && collections.root) await stats.clear(collections.root);
      if (parts.logs) await diagnostics.clear();
      log(`maintenance: cleared ${[parts.logs ? "logs" : "", parts.stats ? "usage stats" : ""].filter(Boolean).join(" and ")}`, "warn");
   });
   handle("factory-reset", async (value) => {
      const parts = resetPartsSchema.parse(value);
      const options = {
         type: "warning" as const,
         title: "Factory reset",
         message: "Reset AcroClip?",
         detail: factoryResetDetail(parts),
         buttons: ["Cancel", "Reset and restart"],
         defaultId: 0,
         cancelId: 0,
      };
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
      if (response !== 1 || !(await prepareExit())) return false;
      endCaptureSession("exit");
      trackWindow(false);
      await stats.flush();
      quitting = true;
      log(`maintenance: factory reset of ${parts.join(", ")}`, "warn");
      await factoryReset(parts);
      releaseServices();
      // Tests check what the reset left behind. A relaunch would start a second app under them.
      if (process.env["ACROCLIP_TEST"] !== "1") app.relaunch();
      app.quit();
      return true;
   });
   handle("stats-summary", async (from) => {
      const since = z.number().int().min(0).optional().parse(from);
      const events = collections.root ? await stats.read(collections.root) : [];
      // Older logs don't say which monitor or capture mode a save used; the setup in use now is the guess.
      const current = currentScreen();
      return summarizeStats(events, collections.clips, {
         ...(since === undefined ? {} : { from: since }),
         assume: { auto: preferences.sourceKind === "auto", ...(current ? { screen: current } : {}) },
      });
   });
   handle("diagnostics-error", (value) => {
      const report = rendererErrorSchema.parse(value);
      log(`renderer ${report.kind}: ${report.message}${report.stack ? `\n${report.stack}` : ""}${report.source ? `\n${report.source}` : ""}`, "error");
   });
   handle("logs-export", async () => {
      const picked = await dialog.showSaveDialog({
         title: "Export logs",
         defaultPath: join(exportDirectory(), logArchiveName(new Date())),
         filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
      if (picked.canceled || !picked.filePath) return null;
      await writeLogArchive(picked.filePath);
      shell.showItemInFolder(picked.filePath);
      return picked.filePath;
   });
   handle("bug-report", async () => {
      const directory = exportDirectory();
      const path = join(directory, logArchiveName(new Date()));
      await mkdir(directory, { recursive: true });
      await writeLogArchive(path);
      shell.showItemInFolder(path);
      await openExternal(bugReportUrl({ version: app.getVersion(), archive: path.split(/[\\/]/).at(-1)! }));
      return path;
   });
   handle("copy-file", async (path) => {
      const selected = trustedPath(path);
      await copyFileToClipboard(selected, process.platform === "win32" ? helperPath("acroclip-notifier") : undefined);
      // The file is on the clipboard now. Noting that it was shared doesn't hold up the answer.
      void collections.markShared(selected).catch(() => undefined);
      const owner = fileOwner(selected);
      if (owner) stats.record({ type: "copy", ...owner, method: "clipboard" });
   });
   handle("reveal", (path) => {
      const selected = trustedPath(path);
      if (samePath(selected, collections.root)) void openPath(selected);
      else shell.showItemInFolder(selected);
      const owner = fileOwner(selected);
      if (owner) action("reveal", owner.clipId);
   });
   // Opens a clip or shareable in whatever the system opens videos with: an editor, a player, AttaCut.
   handle("open-file", async (path) => {
      const selected = trustedPath(path);
      const failure = await openPath(selected);
      if (failure)
         throw new Error(
            `Couldn't open ${basename(selected)}. Choose a default app for ${extname(selected).toLowerCase() || "these"} files in your system settings.`
         );
      const owner = fileOwner(selected);
      if (owner) action("open", owner.clipId);
   });
   const openWith = new OpenWith(
      openWithPlatform({
         helper: helperPath("acroclip-notifier"),
         icon: async (path) => (await app.getFileIcon(path, { size: "normal" })).toDataURL(),
      })
   );
   handle("open-with-list", (path) => openWith.list(trustedPath(path)));
   handle("open-with", async (path, appId) => {
      const selected = trustedPath(path);
      await openWith.open(selected, z.string().min(1).max(4096).parse(appId));
      const owner = fileOwner(selected);
      if (owner) action("open", owner.clipId);
   });
   handle("open-with-choose", (path) => openWith.choose(trustedPath(path)));
   handle("trim", async (id, start, end, mode) => {
      const clipId = idSchema.parse(id);
      const range = z.object({ start: z.number().finite().min(0), end: z.number().finite().positive() }).parse({ start, end });
      const result = await collections.trimClip(clipId, range.start, range.end, z.enum(["copy", "replace"]).parse(mode), (path) => shell.trashItem(path));
      if (result) action("trim", clipId);
      return result;
   });
   // Envelopes are small. They stay in memory for the session by path, size and modification time.
   // A clip's envelope is also kept in its collection, which measures the rest in the background.
   const loudness = new Map<string, Promise<number[]>>();
   app.once("will-quit", () => void collections.flushLoudness());
   // Each envelope decodes the clip's whole audio track. The player asks for one clip at a time,
   // so a newer request cancels an older decode instead of stacking reads of large files on top
   // of the one playing.
   let loudnessJob: { key: string; envelope: Promise<number[]>; controller: AbortController } | undefined;
   handle("loudness", async (path) => {
      const source = trustedPath(path);
      const file = await stat(source);
      const key = LoudnessCache.key(process.platform === "win32" ? source.toLowerCase() : source, file.size, file.mtimeMs);
      const cached = loudness.get(key);
      if (cached) return cached;
      const stored = await collections.storedLoudness(source);
      if (stored?.levels) {
         loudness.set(key, Promise.resolve(stored.levels));
         return stored.levels;
      }
      if (loudnessJob) {
         loudnessJob.controller.abort();
         if (loudness.get(loudnessJob.key) === loudnessJob.envelope) loudness.delete(loudnessJob.key);
      }
      const controller = new AbortController();
      const { signal } = controller;
      // The library already read most clips, which spares a probe of the file.
      const known = collections.clips.find((clip) => samePath(clip.path, source));
      const measured =
         known && known.duration > 0 && known.tracks.length
            ? Promise.resolve({ duration: known.duration, tracks: known.tracks.length })
            : probe(source, { signal, belowNormal: true }).then((info) => ({ duration: info.duration, tracks: info.tracks.length }));
      const envelope = measured.then(({ duration, tracks }) => (tracks ? loudnessEnvelope(source, duration, 240, { signal }) : []));
      const job = { key, envelope, controller };
      loudnessJob = job;
      loudness.set(key, envelope);
      try {
         const levels = await envelope;
         if (stored) void collections.storeLoudness(stored.key, levels).catch(() => undefined);
         return levels;
      } catch (error) {
         if (loudness.get(key) === envelope) loudness.delete(key);
         // The player moved on to another clip, which has nothing to show for this one.
         if (signal.aborted) return [];
         throw error;
      } finally {
         if (loudnessJob === job) loudnessJob = undefined;
      }
   });
   handle("playback", async (path, track, requestId, options) => {
      const source = trustedPath(path);
      const selection =
         track === undefined ? undefined : z.union([z.number().int().min(0).max(63), z.array(z.number().int().min(0).max(63)).min(1).max(64)]).parse(track);
      const preparation = z.object({ compatible: z.boolean().optional() }).strict().optional().parse(options) ?? {};
      if (requestId === undefined) return collections.playback(source, selection, undefined, preparation);
      const id = z.string().uuid().parse(requestId);
      playbackRequest?.controller.abort();
      const request = { id, controller: new AbortController() };
      playbackRequest = request;
      try {
         return await collections.playback(source, selection, request.controller.signal, preparation);
      } catch (error) {
         // The viewer moved on, so there is nothing to report. Rejecting would log a stack trace for every quick clip switch.
         if (request.controller.signal.aborted) return null;
         throw error;
      } finally {
         if (playbackRequest === request) playbackRequest = undefined;
      }
   });
   handle("cancel-playback", (requestId) => {
      if (playbackRequest?.id === z.string().uuid().parse(requestId)) playbackRequest.controller.abort();
   });
   handle("refresh", async () => {
      await collections.refresh();
   });
   handle("update-check", () => updates.check());
   handle("update-download", () => updates.download());
   handle("update-reveal", () => updates.reveal());
   handle("update-release", () => updates.release());
   handle("update-install", () => updates.install({ prepare: prepareUpdateExit, recover: recoverUpdateExit }));
   handle("exit", () => requestExit());
   ipcMain.on("window", (event, action) => {
      if (!mainWindow || event.sender !== mainContents()) return;
      switch (action) {
         case "minimize":
            mainWindow.minimize();
            break;
         case "maximize":
            if (mainWindow.isMaximized()) mainWindow.unmaximize();
            else mainWindow.maximize();
            break;
         case "close":
            mainWindow.close();
            break;
      }
   });
   ipcMain.on("page-visibility", (event, hidden) => {
      if (event.sender !== mainContents() || typeof hidden !== "boolean" || hidden === pageHidden) return;
      pageHidden = hidden;
      visibilityChanged();
   });
   handle("portal-restore", () =>
      recorder.restorePortal().catch((error: unknown) => {
         log(`portal: couldn't share the last pick again: ${errorMessage(error)}`, "warn");
         return false;
      })
   );
   handle("portal-forget", async (value) => {
      await recorder.forgetPortal(portalKind.parse(value));
      captureSources.invalidate();
   });
   ipcMain.on("preview-frame-done", (event) => {
      if (event.sender === mainContents()) previewFramePending = false;
   });
   ipcMain.on("meters", (event, shown) => {
      if (event.sender !== mainContents()) return;
      metersShown = shown === true;
      recorder.setMeters(metersShown && windowShown());
   });
   ipcMain.on("drag", (event, path) => {
      if (event.sender !== mainContents()) return;
      try {
         const selected = trustedPath(path);
         event.sender.startDrag({ file: selected, icon: trayIcon() });
         void collections.markShared(selected).catch(() => undefined);
         const owner = fileOwner(selected);
         if (owner) stats.record({ type: "copy", ...owner, method: "drag" });
      } catch (e) {
         notice(errorMessage(e), true, "info", "action");
      }
   });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
   // Before Chromium reaches the portal, which only knows apps that have a desktop entry.
   let desktopIdentityError = "";
   if (process.platform === "linux" && process.env["ACROCLIP_TEST"] !== "1") {
      try {
         const data = xdgDirectory(process.env["XDG_DATA_HOME"], join(app.getPath("home"), ".local", "share"));
         const appImage = process.env["APPIMAGE"];
         const systemData = (process.env["XDG_DATA_DIRS"] || "/usr/local/share:/usr/share").split(":").filter(isAbsolute);
         if (!isPackagedApp()) linuxDevelopmentDesktopIdentity([data, ...systemData], process.execPath, [app.getAppPath()], iconPath());
         // Outside an AppImage, a package such as acroclip-bin installs the desktop entry.
         else if (appImage) linuxDesktopIdentity(data, appImage, iconPath());
         else removeLinuxDesktopIdentity(data);
      } catch (error) {
         desktopIdentityError = errorMessage(error);
      }
   }
   app.on("second-instance", (_event, arguments_) => {
      if (closingRequested || quitting) return;
      if (arguments_.includes("--clip")) {
         void saveClip("command").catch(captureActionError);
         return;
      }
      // A second login item, like the autostart entry and the systemd unit both, finds AcroClip running.
      if (arguments_.includes(startupArgument)) return;
      if (!mainWindow || mainWindow.isDestroyed()) {
         if (app.isReady()) createWindow();
         return;
      }
      mainWindow.show();
      mainWindow.focus();
   });
   app.on("before-quit", (event) => {
      if (!quitting) {
         event.preventDefault();
         void requestExit();
      } else releaseServices();
   });
   app.on("child-process-gone", (_event, details) => {
      if (details.reason !== "clean-exit")
         log(`${details.type} process gone (${details.reason}, exit code ${details.exitCode}${details.name ? `, ${details.name}` : ""})`, "error");
   });
   app.on("window-all-closed", () => {
      /* The recorder and tray own the app lifecycle. */
   });
   app.on("activate", () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow();
      else mainWindow.show();
   });
   void app
      .whenReady()
      .then(async () => {
         const previousSession = await diagnostics.begin().catch((): SessionRecord | null => null);
         log(`session: AcroClip ${app.getVersion()} on ${systemDescription()}, Electron ${process.versions.electron}${isPackagedApp() ? "" : ", development"}`);
         if (previousSession && !previousSession.clean)
            log(
               `session: the previous run (${previousSession.version}, started ${new Date(previousSession.startedAt).toISOString()}) did not close cleanly${previousSession.crash ? `: ${previousSession.crash}` : ""}`,
               "warn"
            );
         registerWindowsIdentity(process.execPath);
         if (process.platform === "darwin") app.dock?.setIcon(iconPath());
         preferencePath = join(app.getPath("userData"), "preferences.json");
         preferences = await readPreferences(preferencePath, process.env["ACROCLIP_COLLECTION"] ?? join(app.getPath("videos"), "AcroClip"));
         // Opening creates the folder, so a first run leaves the disk alone until setup confirms where clips go.
         collectionReady = preferences.setupComplete ? collections.open(preferences.collection) : Promise.resolve();
         feedback.start();
         const previewAllowed = () => !!previewSourceId && windowShown() && !closingRequested && !isWaylandSession() && !sharedDesktop;
         session.defaultSession.setDisplayMediaRequestHandler(
            (request, callback) => {
               if (request.frame !== mainContents()?.mainFrame || !request.videoRequested || request.audioRequested || !previewAllowed()) {
                  callback(null);
                  return;
               }
               const requested = previewSourceId;
               const owner = previewOwner;
               const sourceKind = preferences.sourceKind;
               const sourceId = preferences.sourceId;
               void captureSources
                  .preview(requested!)
                  .then((available) => {
                     if (
                        !previewAllowed() ||
                        previewSourceId !== requested ||
                        previewOwner !== owner ||
                        preferences.sourceKind !== sourceKind ||
                        preferences.sourceId !== sourceId ||
                        (sourceKind === "auto" &&
                           (!capturing() ||
                              (recorder.status.sourceKind === "screen" && !preferences.desktopFallback) ||
                              (recorder.status.sourceId !== requested &&
                                 !(requested?.startsWith("window:") && requested.split(":")[1] === recorder.status.sourceId?.split(":")[1]))))
                     ) {
                        callback(null);
                        return;
                     }
                     const selected = available.find((source) => source.id === requested);
                     callback(selected ? { video: selected } : null);
                  })
                  .catch((error: unknown) => {
                     log(`Preview source failed: ${errorMessage(error)}`, "warn");
                     callback(null);
                  });
            },
            { useSystemPicker: false }
         );
         session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) =>
            callback(
               webContents === mainContents() &&
                  ((permission === "fullscreen" && details.isMainFrame && !!mainWindow?.isVisible()) ||
                     (permission === "display-capture" && previewAllowed()) ||
                     (permission === "media" && details.isMainFrame && "mediaTypes" in details && details.mediaTypes?.length === 0 && previewAllowed()) ||
                     (permission === "media" && "mediaTypes" in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === "audio"))
            )
         );
         session.defaultSession.setPermissionCheckHandler(
            (webContents, permission, _origin, details) =>
               webContents === mainContents() &&
               ((permission === "fullscreen" && details.isMainFrame && !!mainWindow?.isVisible()) ||
                  (permission === "display-capture" && details.isMainFrame && previewAllowed()) ||
                  (permission === "media" && details.mediaType === "audio"))
         );
         protocol.handle("acroclip-media", async (request) => {
            const url = new URL(request.url);
            const path = mediaFiles.get(url.pathname.slice(1));
            if (url.hostname !== "local" || !path) return new Response(null, { status: 403 });
            try {
               const actual = await realpath(path);
               if (!withinRoot(collections.root, actual)) return new Response(null, { status: 403 });
               const response = await serveMedia(actual, request);
               response.headers.set("Access-Control-Allow-Origin", "*");
               return response;
            } catch {
               return new Response(null, { status: 404 });
            }
         });
         registerIPC();
         createWindow();
         // The status updater holds the tray from here on, which also keeps its icon from being collected.
         const tray = new Tray(trayIcon());
         tray.on("double-click", () => mainWindow?.show());
         showTrayStatus = trayStatus(tray, {
            open: () => {
               mainWindow?.show();
               mainWindow?.focus();
            },
            toggleRecording: () => void (capturing() ? stopRecording() : startRecording()).catch(captureActionError),
            saveClip: () => void saveClip("tray").catch(captureActionError),
            exit: () => void requestExit(),
            showCapturing: (capturing) => showCapturing(tray, capturing),
         });
         updateTray();
         updatePresence();
         if (desktopIdentityError) notice(desktopIdentityError, true);
         // AppImage updates can replace the versioned executable path, and older login items lack the startup argument.
         if (isPackagedApp() && preferences.startWithOS) await applyStartup(true).catch((error: unknown) => notice(errorMessage(error), true));
         installShortcuts(preferences, null);
         for (const item of shortcutRegistry.filter((entry) => entry.scope === "global")) {
            const problem = globalShortcutProblem(bindingFor(preferences, item.id));
            if (problem) notice(`${item.label}: ${problem} Change it in Settings.`, true);
         }
         if (process.argv.includes("--clip")) void saveClip("command").catch(captureActionError);
         // With the window open, starting capture shows on screen. Starting into the tray, the banner is the only sign.
         if (preferences.autoRecord && preferences.setupComplete && process.env["ACROCLIP_TEST"] !== "1")
            void startRecording({ quiet: !(preferences.startInTray && launchedAtLogin()) }).catch(captureActionError);
         // Detection only refreshed the catalogue while it ran, so a machine that never detected a
         // game kept the built-in stand-in. Fetch it once at launch; it then refreshes weekly.
         if (process.env["ACROCLIP_TEST"] !== "1") setTimeout(() => void recorder.gameCatalog().catch(() => undefined), 5000).unref();
         await collectionReady;
         stats.record({
            type: "launch",
            version: app.getVersion(),
            ...(previousSession && previousSession.version !== app.getVersion() ? { previousVersion: previousSession.version } : {}),
            unclean: !!previousSession && !previousSession.clean,
            command: process.argv.includes("--clip"),
         });
         const previousInstall = await updates.reviewPreviousInstall();
         if (previousInstall) notice(previousInstall, true);
         if (isPackagedApp() && (process.env["ACROCLIP_TEST"] !== "1" || testUpdateServer())) {
            const check = () => {
               if (preferences.updateCheck) void updates.check(false);
            };
            setTimeout(check, 10000).unref();
            // A tray recorder can run for days; keep offering releases published meanwhile.
            setInterval(check, BACKGROUND_CHECK_INTERVAL).unref();
         }
      })
      .catch((e) => {
         log(`startup failed: ${e instanceof Error ? (e.stack ?? e.message) : errorMessage(e)}`, "error");
         void dialog.showMessageBox({ type: "error", message: "AcroClip couldn't start", detail: errorMessage(e) }).then(() => {
            quitting = true;
            app.quit();
         });
      });
}
