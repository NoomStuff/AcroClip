import { glibcProblem, linuxRecorderEnvironment } from "./linux-runtime";
import {
   captureSourceFor,
   portalScreenId,
   portalWindowId,
   selectedCaptureSource,
   type PortalPicks,
   type PickerState,
   type WaylandScreen,
} from "../shared/capture-policy";
import { applicationId } from "./application-identity";
import { promisify } from "node:util";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { stoppedRecorder } from "../shared/defaults";
import type {
   AdditionalAudioSource,
   ApplicationArtwork,
   AudioLevels,
   CaptureSource,
   CustomGame,
   GameCandidate,
   Preferences,
   PreviewFrame,
   RecorderState,
   RecordingCapabilities,
   SourceKind,
} from "../shared/types";
import { GameCatalog, selectGame } from "./games";
import type { ClipTag } from "../shared/clip-tag";
import { nativeAudioPreferences } from "../shared/audio-model";
import type { AudioFilter } from "../shared/audio-filters";
import { missingAudioIssues, resolveAudioSources } from "./audio-sources";
import { resolveReplayMemoryMB } from "../shared/replay-memory";
import { POLL_TICK_MS, pollDue, type PollState } from "./poll-plan";
import { PreviewFrameReader } from "./preview-frames";
import { allowPlasmaCapture } from "./plasma-capture";

export type RecorderErrorContext = "capture" | "save" | "saved-clip";
/** The helper never answered. Unlike a refusal, the request may still complete. */
export class CaptureTimeout extends Error {
   override readonly name = "CaptureTimeout";
}
/** AcroClip closed the helper on purpose, such as to exit or update, while a request was waiting. */
export class CaptureClosed extends Error {
   override readonly name = "CaptureClosed";
}

interface RecorderOptions {
   nativePath?: string;
   gameCatalogPath?: string;
   /** Reaches the app log only: capture still works on the built-in list and added games. */
   onCatalogWarning?: (message: string) => void;
   onState: (state: RecorderState) => void;
   onSaved: (
      file: string,
      source: string,
      requestId: string,
      capture: { previousFootage: boolean; secondsSinceCapture: number; application?: ApplicationArtwork }
   ) => void | Promise<void>;
   onError: (message: string, context: RecorderErrorContext) => void;
   /** A problem worth a line in the app log that changes nothing for the user. */
   onWarning?: (message: string) => void;
   onAudioMonitorError?: (message: string, listeningError?: string) => void;
   onAudioLevels?: (levels: AudioLevels) => void;
   /** A frame of the recorder's own preview. Frames arrive only between setPreview(true) and setPreview(false). */
   onPreviewFrame?: (frame: PreviewFrame) => void;
   /** The helper's own log (OBS's), for the local recorder log. Never shown to the user. */
   onOutput?: (text: string) => void;
   /**
    * The Wayland screen portal's restore token. With one, the system picker can reuse the last
    * choice instead of asking every time capture starts. Each use returns a new token.
    */
   portalToken?: PortalToken;
   /** The same for a single shared window. */
   portalWindowToken?: PortalToken;
   /** The screens the remembered one was chosen among, and what is connected now. */
   portalLayout?: PortalToken;
   screenLayout?: () => string;
   /** Whether a Wayland session should use the desktop's picker where it could do without. Read when the recorder starts. */
   systemPicker?: () => boolean;
   /** A screen or window the desktop's picker shares became available or went away. */
   onPortalPicks?: () => void;
   /** The helper started or ended, for the app log. */
   /** The shared poll clock's turn to sample which game fills a desktop capture. */
   onDesktopGameTick?: () => void;
   onLifecycle?: (event: { kind: "started"; executable: string } | { kind: "closed"; code: number | null; signal: string | null; expected: boolean }) => void;
}
interface PortalToken {
   read: () => string;
   write: (token: string) => void;
   clear: () => Promise<void>;
}
type PortalKind = "screen" | "app";
/** What the recorder previews while nothing captures. */
export interface PreviewTarget {
   sourceKind: "screen" | "app";
   sourceId: string;
   pid?: number;
}
/** How long a screen shared only for the preview stays shared after the Capture page is out of sight. */
const PORTAL_IDLE_MS = 60_000;
interface NativeMessage {
   event: string;
   id?: string;
   message?: string;
   path?: string;
   source?: string;
   requestId?: string;
   active?: boolean;
   availableSeconds?: number;
   pendingSaves?: number;
   windows?: Array<{ name: string; value: string }>;
   fullscreen?: boolean;
   waiting?: boolean;
   action?: string;
   devices?: Array<{ id: string; name: string }>;
   capture?: number;
   microphone?: number;
   additional?: Record<string, unknown>;
   previousFootage?: boolean;
   secondsSinceCapture?: number;
   candidates?: GameCandidate[];
   sourceId?: string;
   sourceKind?: "screen" | "app" | "waiting";
   encoders?: string[];
   captureBackend?: string;
   applicationBackend?: string;
   sourceKinds?: unknown;
   portalPicker?: boolean;
   portalWindows?: boolean;
   /** The source being captured is a window the desktop's picker shares. */
   portalWindow?: boolean;
   width?: number;
   height?: number;
   /** A portal-choice event: which picker answered, and whether something was chosen. */
   window?: boolean;
   chosen?: boolean;
   screens?: unknown;
   preview?: boolean;
   audioMonitor?: boolean;
   audioListen?: boolean;
   monitorMessage?: string;
   listeningMessage?: string;
   audioIssues?: Record<string, string>;
   audioWarning?: string;
   historyWarning?: string;
   bufferedSource?: string;
   bufferedSourceId?: string;
   bufferedSourceKind?: "screen" | "app";
   portalRestoreToken?: string;
   /** A Windows security screen covers the desktop. */
   desktopCovered?: boolean;
   /** The system picker is open and nobody has chosen a screen yet. */
   portalPicking?: boolean;
}

/** Requests the app repeats on its own. Their errors are never answered by the user. */
const pollActions = new Set(["status", "windows", "candidates", "audio-devices"]);
/** How long one application discovery answers repeated questions. */
const APPLICATION_REUSE_MS = 500;
/** The running recorder lists apps in about 0.5 ms. Past this, discovery starts its own process. */
const RECORDER_LISTING_TIMEOUT_MS = 1000;
/** How long discovery uses its own process after the recorder missed that timeout. */
const RECORDER_LISTING_RETRY_MS = 30_000;
/** How long the helper may take to exit after every save has finished. */
export const RECORDER_EXIT_TIMEOUT_MS = 5000;

export class Recorder {
   private readonly options: RecorderOptions;
   private process: ChildProcessWithoutNullStreams | null = null;
   private expectedExit = false;
   private timer: ReturnType<typeof setInterval> | null = null;
   private current: RecorderState = { ...stoppedRecorder };
   private windows: Array<{ name: string; value: string }> = [];
   private ready: Promise<void> | null = null;
   private readyResolve: (() => void) | null = null;
   private readyReject: ((reason: Error) => void) | null = null;
   private source = "Screen";
   private pollWarning = "";
   /** Application audio sources that weren't open when capture started, by source id. Their tracks stay silent. */
   private missingAudio: Record<string, string> = {};
   /** Application sources that weren't open when capture started. Windows attaches each once its app opens. */
   private pendingAudio: AdditionalAudioSource[] = [];
   /** The window each pending source was last refused for, by source id. A new window of the app is tried again. */
   private refusedAudio = new Map<string, { target: string; pause: number; until: number }>();
   private attachingAudio = false;
   private requests = new Map<string, string>();
   // Saved clips reach the app one at a time and in order, so a later save never lands before an earlier one.
   private landing: Promise<void> = Promise.resolve();
   private fullscreen = false;
   private windowsResolve: (() => void) | null = null;
   private devicesResolve: ((devices: Array<{ id: string; name: string }>) => void) | null = null;
   private deviceQueries: Promise<unknown> = Promise.resolve();
   private commands = new Map<
      string,
      { resolve: () => void; reject: (error: Error) => void; onNotAccepted: () => void; timeout: ReturnType<typeof setTimeout> }
   >();
   private readonly catalog: GameCatalog;
   private candidatesPending: Promise<GameCandidate[]> | null = null;
   private applicationsPending: Promise<GameCandidate[]> | null = null;
   private recentApplications: { at: number; items: GameCandidate[] } | null = null;
   private candidatesResolve: ((items: GameCandidate[]) => void) | null = null;
   private autoPreferences: Preferences | null = null;
   private forgottenPortalToken = "";
   /** An app source whose app isn't open yet. Capture waits and starts once it opens. */
   private waitingApp: Preferences | null = null;
   /** Linux: the chosen application and its process. Its window goes with that process, so a new one has to be found. */
   private chosenApp: { preferences: Preferences; pid: number } | null = null;
   private autoSources: CaptureSource[] = [];
   private autoKey = "";
   private autoBusy = false;
   private autoFailure = "";
   private autoGeneration = 0;
   private focused = new Map<string, number>();
   /** The game in front and since when, so capture waits before following a quick alt-tab. */
   private foregroundSince: { id: string; at: number } | undefined;
   private encoders: string[] = [];
   private captureBackend: "wayland-direct" | "wayland-portal" | undefined;
   private applicationBackend: "wayland" | "xwayland" | undefined;
   private sourceKinds: SourceKind[] = ["screen", "app", "auto"];
   private portalPicker = false;
   private portalWindows = false;
   /** The picker is open before capture, and this answers whoever opened it. */
   private portalChoice: { kind: PortalKind; resolve: (chosen: boolean) => void } | null = null;
   /** What the picker shares while nothing captures, for the preview and the next start. */
   private portalHeld: PortalKind | null = null;
   private portalSize: { width: number; height: number } | null = null;
   /** Tokens the desktop no longer honours without asking. */
   private readonly lostTokens = new Set<string>();
   private portalRelease: NodeJS.Timeout | null = null;
   private screensResolve: ((screens: WaylandScreen[]) => void) | null = null;
   private screensPending: Promise<WaylandScreen[]> | null = null;
   /** The recorder streams its own preview frames (Linux). */
   private nativePreview = false;
   private audioMonitor = false;
   private audioListen = false;
   private monitorKey = "";
   /** The monitor settings last sent, so asking again for apps that opened doesn't resend every level. */
   private monitorSent = "";
   private requestArtwork = new Map<string, { application: ApplicationArtwork; sourceId: string }>();
   private sourceAudioId: string | null = null;
   private monitorGeneration = 0;
   private monitorLevels: AudioLevels = { capture: 0, microphone: 0 };
   /** When each monitored level last arrived. A source that goes quiet stops reporting, and its bar falls to silence instead of holding its last level. */
   private monitorHeardAt = { capture: 0, microphone: 0 };
   private fastStatusUntil = 0;
   private background = false;
   constructor(options: RecorderOptions) {
      this.options = options;
      this.catalog = new GameCatalog(options.gameCatalogPath ?? path.join(process.cwd(), ".cache", "game-catalog.json"), options.onCatalogWarning);
      this.current.supported =
         (process.platform === "win32" || process.platform === "linux" || process.platform === "darwin") &&
         (existsSync(this.executable) || (!options.nativePath && existsSync(this.developmentExecutable)));
      if (!this.current.supported) this.current.message = "The recorder isn't available in this build";
   }
   private get executable(): string {
      const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
      return (
         this.options.nativePath ??
         path.join(resources ?? process.cwd(), "recorder", process.platform === "win32" ? "acroclip-recorder.exe" : "acroclip-recorder")
      );
   }
   private get developmentExecutable(): string {
      return path.join(process.cwd(), "resources", "recorder", process.platform === "win32" ? "acroclip-recorder.exe" : "acroclip-recorder");
   }
   get status(): RecorderState {
      return { ...this.current };
   }
   updatePreferences(preferences: Preferences): void {
      if (this.autoPreferences && preferences.sourceKind === "auto") this.autoPreferences = preferences;
   }
   /** While AcroClip is in the background, status and game checks run every 2 s instead of every second. */
   setBackground(background: boolean): void {
      this.background = background;
   }
   async foregroundFullscreen(): Promise<boolean> {
      this.poll();
      return this.fullscreen;
   }
   async audioDevices(kind: "input" | "output" = "input"): Promise<Array<{ id: string; name: string }>> {
      if (!this.current.supported) return [];
      await this.initialize();
      const query = this.deviceQueries
         .catch(() => undefined)
         .then(
            () =>
               new Promise<Array<{ id: string; name: string }>>((resolve) => {
                  const timeout = setTimeout(() => {
                     this.devicesResolve = null;
                     resolve([]);
                  }, 3000);
                  this.devicesResolve = (devices) => {
                     clearTimeout(timeout);
                     resolve(devices);
                  };
                  this.send({ action: "audio-devices", kind });
               })
         );
      this.deviceQueries = query;
      return query;
   }
   async capabilities(): Promise<RecordingCapabilities> {
      if (!this.current.supported)
         return { supported: false, hardwareEncoders: [], recommended: "standard", message: "The recorder is missing from this build." };
      try {
         await this.initialize();
         const hardwareEncoders = [...this.encoders];
         return {
            supported: true,
            hardwareEncoders,
            recommended: hardwareEncoders.length ? "standard" : "low",
            message: hardwareEncoders.length ? "" : "No supported hardware encoder was found. Software encoding uses your CPU.",
            sourceKinds: [...this.sourceKinds],
            portalPicker: this.portalPicker,
            ...(this.portalWindows ? { portalWindows: true } : {}),
            ...(this.nativePreview ? { nativePreview: true } : {}),
            memoryBytes: totalmem(),
            ...(this.captureBackend ? { captureBackend: this.captureBackend } : {}),
            ...(this.applicationBackend ? { applicationBackend: this.applicationBackend } : {}),
         };
      } catch (failure) {
         return {
            supported: false,
            hardwareEncoders: [],
            recommended: "standard",
            message: failure instanceof Error ? failure.message : "The recorder couldn't start.",
         };
      }
   }
   /**
    * The full catalogue for the Games page. Until one has been downloaded only the short built-in
    * list exists, so that case waits for the download instead of showing the stand-in.
    */
   async gameCatalog() {
      const listed = await this.catalog.list();
      if (listed.source === "built-in") await this.catalog.refresh();
      else void this.catalog.refresh();
      return this.catalog.list();
   }
   /** Discord's application and icon for a recognized game, from the catalog as loaded so far. */
   gameIcon(applicationId: string): { id: string; icon: string } | undefined {
      return this.catalog.icon(applicationId);
   }
   async games(additions: CustomGame[] = []): Promise<GameCandidate[]> {
      if (!this.current.supported) return [];
      await this.catalog.load();
      void this.catalog.refresh();
      const candidates = (await this.capturableApplications()).filter((candidate) => candidate.pid !== process.pid);
      const games = this.catalog.match(candidates, additions);
      return candidates.map((candidate) => {
         const game = games.find((item) => item.id === candidate.id);
         return game ? { ...candidate, gameId: game.gameId, gameName: game.gameName } : candidate;
      });
   }
   /** Adds the catalog game to each recognized window, so clips can follow the game rather than its install path. */
   async identifyGames(candidates: GameCandidate[]): Promise<GameCandidate[]> {
      await this.catalog.load();
      const games = this.catalog.match(candidates, []);
      return candidates.map((candidate) => {
         const game = games.find((item) => item.id === candidate.id);
         return game ? { ...candidate, gameId: game.gameId, gameName: game.gameName } : candidate;
      });
   }
   async capturableApplications(): Promise<GameCandidate[]> {
      // Auto capture and the open Capture page both ask every second. Discovery
      // spawns a helper on Windows, so they share one result for a moment.
      if (this.recentApplications && Date.now() - this.recentApplications.at < APPLICATION_REUSE_MS) return this.recentApplications.items;
      if (this.applicationsPending) return this.applicationsPending;
      this.applicationsPending = (async () => {
         for (let attempt = 0; ; attempt++) {
            try {
               const items = await this.queryApplications();
               this.recentApplications = { at: Date.now(), items };
               return items;
            } catch (error) {
               if (attempt === 2) throw error;
               await new Promise<void>((resolve) => setTimeout(resolve, attempt === 0 ? 150 : 450));
            }
         }
      })().finally(() => {
         this.applicationsPending = null;
      });
      return this.applicationsPending;
   }
   private async queryApplications(): Promise<GameCandidate[]> {
      if (!this.current.supported) return [];
      if (process.platform === "win32") {
         // The running recorder answers in about 0.5 ms. A new recorder process costs about 28 ms
         // and 24 ms of CPU, with spikes past 100 ms, which a game would feel every second.
         // Discovery must not wait behind capture startup or audio commands, so a busy or
         // missing recorder still gets its own process.
         const asked = this.process;
         const cooling = this.listingFailure?.process === asked && Date.now() - this.listingFailure.at < RECORDER_LISTING_RETRY_MS;
         if (asked && this.recorderIdle() && !cooling) {
            try {
               const items = await this.candidates(RECORDER_LISTING_TIMEOUT_MS);
               // A recorder that exited mid-listing answers with nothing, which isn't a real list.
               if (this.process === asked) return items;
            } catch {
               // A recorder busy past the timeout, say restarting an encoder, gets a rest, not a ban.
               this.listingFailure = { process: asked, at: Date.now() };
            }
         }
         const executable = existsSync(this.executable) ? this.executable : this.developmentExecutable;
         try {
            const { stdout } = await promisify(execFile)(executable, [path.dirname(executable), "--candidates"], {
               windowsHide: true,
               timeout: 5000,
               maxBuffer: 2 * 1024 * 1024,
            });
            const parsed: unknown = JSON.parse(stdout);
            return parsed && typeof parsed === "object" && "windows" in parsed && Array.isArray(parsed.windows)
               ? parsed.windows.filter(
                    (item): item is GameCandidate =>
                       !!item && typeof item === "object" && typeof item.id === "string" && typeof item.pid === "number" && typeof item.name === "string"
                 )
               : [];
         } catch {
            throw new Error("Couldn't list open apps. Refresh to try again.");
         }
      }
      await this.initialize();
      return this.candidates();
   }
   /** A running recorder that failed to list apps in time, so discovery uses its own process for a while. */
   private listingFailure: { process: ChildProcessWithoutNullStreams; at: number } | null = null;
   /** Whether the app shows level meters, so the recorder sends level messages. */
   private metersWanted = false;
   private metersSent: boolean | null = null;
   /** Tells the recorder whether anyone sees the level meters. It sends no level messages otherwise. */
   setMeters(shown: boolean): void {
      this.metersWanted = shown;
      this.sendMeters();
   }
   private sendMeters(): void {
      if (!this.process?.stdin.writable || this.readyResolve || this.metersSent === this.metersWanted) return;
      this.metersSent = this.metersWanted;
      this.send({ action: "meters", shown: this.metersWanted });
   }
   private previewWanted = false;
   private previewSent = false;
   private previewTarget: PreviewTarget | null = null;
   private previewTargetSent = "";
   /**
    * Asks the recorder for its own preview frames, or stops them. The recorder renders nothing for
    * the preview until asked, and drops frames the app reads too slowly.
    */
   setPreview(shown: boolean, target: PreviewTarget | null = null): void {
      this.previewWanted = shown;
      this.previewTarget = target;
      this.sendPreview();
      this.releaseUnseenPortal();
   }
   /** A pick shared only for the preview doesn't stay shared long once nobody can see it. */
   private releaseUnseenPortal(): void {
      if (this.portalRelease) clearTimeout(this.portalRelease);
      this.portalRelease = null;
      const shown = this.previewTarget?.sourceId === (this.portalHeld === "app" ? portalWindowId : portalScreenId);
      if ((this.previewWanted && shown) || !this.portalHeld) return;
      this.portalRelease = setTimeout(() => {
         this.portalRelease = null;
         if (!this.portalHeld || ["starting", "recording", "waiting"].includes(this.current.state)) return;
         this.portalHeld = null;
         if (this.process?.stdin.writable) this.send({ action: "portal-release" });
         this.options.onPortalPicks?.();
      }, PORTAL_IDLE_MS);
   }
   private sendPreview(): void {
      const wanted = this.previewWanted && this.nativePreview;
      const target = wanted && this.previewTarget ? JSON.stringify(this.previewTarget) : "";
      if (!this.process?.stdin.writable || this.readyResolve || (this.previewSent === wanted && this.previewTargetSent === target)) return;
      this.previewSent = wanted;
      this.previewTargetSent = target;
      this.send({ action: "preview", shown: wanted, ...(target ? { target: this.previewTarget } : {}) });
   }
   /** The screens of a Wayland desktop that lets AcroClip capture them itself. */
   async waylandScreens(): Promise<WaylandScreen[]> {
      await this.initialize();
      this.screensPending ??= new Promise<WaylandScreen[]>((resolve, reject) => {
         const timeout = setTimeout(() => {
            this.screensResolve = null;
            reject(new Error("Finding screens took too long. Refresh the source list."));
         }, 3000);
         this.screensResolve = (screens) => {
            clearTimeout(timeout);
            resolve(screens);
         };
         this.send({ action: "screens" });
      }).finally(() => {
         this.screensPending = null;
      });
      return this.screensPending;
   }
   /** What the desktop's picker has to offer: nothing yet, its last pick, or one it shares right now. */
   portalPicks(): PortalPicks {
      const capturing = ["recording", "waiting"].includes(this.current.state) && !this.current.portalPicking ? this.current.sourceId : undefined;
      const state = (kind: PortalKind, id: string, token: PortalToken | undefined): PickerState =>
         this.portalHeld === kind || capturing === id ? "shared" : !token?.read() ? "choose" : this.lostTokens.has(token.read()) ? "lost" : "remembered";
      return {
         ...(this.portalSize && this.portalHeld ? { size: this.portalSize } : {}),
         screen: state("screen", portalScreenId, this.options.portalToken),
         app: state("app", portalWindowId, this.options.portalWindowToken),
      };
   }
   /** The recorder is running, ready, and has no command in flight that discovery could wait behind. */
   private recorderIdle(): boolean {
      return !!this.process?.stdin.writable && !!this.ready && !this.readyResolve && this.commands.size === 0;
   }
   async applicationCandidates(): Promise<GameCandidate[]> {
      if (!this.current.supported) return [];
      return (await this.capturableApplications()).filter((candidate) => candidate.pid !== process.pid);
   }
   private candidates(timeoutMs = 3000): Promise<GameCandidate[]> {
      if (this.candidatesPending) return this.candidatesPending;
      this.candidatesPending = new Promise<GameCandidate[]>((resolve, reject) => {
         const timeout = setTimeout(() => {
            this.candidatesResolve = null;
            reject(new Error("Finding open apps took too long. Refresh the source list."));
         }, timeoutMs);
         this.candidatesResolve = (items) => {
            clearTimeout(timeout);
            resolve(items);
         };
         this.send({ action: "candidates" });
      }).finally(() => {
         this.candidatesPending = null;
      });
      return this.candidatesPending;
   }
   private async autoConfiguration(preferences: Preferences, sources: CaptureSource[]): Promise<Record<string, unknown>> {
      await this.catalog.load();
      void this.catalog.refresh();
      const candidates = (await this.capturableApplications()).filter((candidate) => candidate.pid !== process.pid);
      const games = this.catalog.match(candidates, preferences.customGames);
      for (const game of games) if (game.foreground) this.focused.set(game.id, Date.now());
      const foreground = games.find((game) => game.foreground);
      if (foreground?.id !== this.foregroundSince?.id) this.foregroundSince = foreground ? { id: foreground.id, at: Date.now() } : undefined;
      const selected = selectGame(games, this.current.sourceKind === "app" ? (this.current.sourceId ?? null) : null, this.focused, this.foregroundSince);
      if (selected)
         return {
            ...nativeAudioPreferences(preferences),
            resolvedKind: "app",
            sourceId: selected.id,
            sourceName: selected.gameName,
            pid: selected.pid,
            pixelSize: selected.pixelSize,
            preferGameCapture: true,
         };
      if (preferences.desktopFallback) {
         const screen = selectedCaptureSource(sources, { sourceKind: "screen", sourceId: preferences.sourceId });
         if (screen)
            return {
               ...nativeAudioPreferences(preferences),
               resolvedKind: "screen",
               sourceId: screen.id,
               sourceName: "Desktop",
               bounds: screen.bounds,
               displayId: screen.displayId,
               screenIndex: sources.filter((item) => item.kind === "screen").findIndex((item) => item.id === screen.id),
            };
      }
      return { ...nativeAudioPreferences(preferences), resolvedKind: "waiting", sourceId: "", sourceName: "Waiting for game" };
   }
   private async followGame(): Promise<void> {
      if (!this.autoPreferences) return this.followApplication();
      if (this.autoBusy || !this.autoPreferences || !["recording", "waiting"].includes(this.current.state)) return;
      const generation = this.autoGeneration;
      this.autoBusy = true;
      try {
         const configuration = await this.autoConfiguration(this.autoPreferences, this.autoSources);
         if (generation !== this.autoGeneration) return;
         const key = this.configurationKey(configuration);
         if (key !== this.autoKey) {
            this.fastStatusUntil = Date.now() + 8000;
            await this.command({ action: "source", ...configuration });
            if (generation === this.autoGeneration) this.autoKey = key;
         }
         if (generation === this.autoGeneration) this.autoFailure = "";
      } catch (error) {
         if (generation === this.autoGeneration) this.autoFailure = error instanceof Error ? error.message : "Waiting for game";
      } finally {
         this.autoBusy = false;
      }
   }
   private chooseApp(preferences: Preferences, sources: CaptureSource[]): void {
      const pid = preferences.sourceKind === "app" ? captureSourceFor(sources, preferences)?.processId : undefined;
      this.chosenApp = process.platform === "linux" && pid && preferences.sourceApplicationId ? { preferences, pid } : null;
   }
   /** Looks for the chosen application again once its process has ended. */
   private awaitClosedApp(): void {
      if (!this.chosenApp || this.waitingApp || this.current.state !== "waiting") return;
      try {
         process.kill(this.chosenApp.pid, 0);
      } catch (error) {
         if ((error as NodeJS.ErrnoException).code === "ESRCH") this.waitingApp = this.chosenApp.preferences;
      }
   }
   /** Starts an app source's capture once its app opens, the way Auto capture finds a game. */
   private async followApplication(): Promise<void> {
      const preferences = this.waitingApp;
      if (this.autoBusy || !preferences || !preferences.sourceApplicationId || !["recording", "waiting"].includes(this.current.state)) return;
      const generation = this.autoGeneration;
      this.autoBusy = true;
      try {
         const candidates = await this.identifyGames((await this.capturableApplications()).filter((candidate) => candidate.pid !== process.pid));
         const found = candidates.find(
            (candidate) => !!candidate.executable && applicationId(candidate.executable, candidate.gameId) === preferences.sourceApplicationId
         );
         if (!found || generation !== this.autoGeneration) return;
         await this.refreshWindows();
         const source: CaptureSource = {
            id: found.id,
            kind: "app",
            name: found.name,
            thumbnail: "",
            applicationId: preferences.sourceApplicationId,
            applicationName: found.gameName ?? preferences.sourceApplicationName,
            ...(found.pixelSize ? { pixelSize: found.pixelSize } : {}),
         };
         const configuration = await this.configuration(preferences, [source]);
         if (generation !== this.autoGeneration || configuration["resolvedKind"] === "waiting") return;
         this.fastStatusUntil = Date.now() + 8000;
         await this.command({ action: "source", ...configuration });
         if (generation === this.autoGeneration) {
            this.waitingApp = null;
            this.chooseApp({ ...preferences, sourceId: found.id }, [{ ...source, processId: found.pid }]);
            this.autoKey = this.configurationKey(configuration);
         }
      } catch (error) {
         this.options.onWarning?.(`Waiting for ${preferences.sourceApplicationName || "the app"}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
         this.autoBusy = false;
      }
   }
   /**
    * Gives a silent application track its audio once the app opens, without restarting capture. Only
    * runs while a source is still waiting, so it costs nothing otherwise. A window the helper refuses,
    * such as one still opening, is tried again after a pause that grows to a minute, and the app's
    * next window gets its own try at once.
    */
   private async attachPendingAudio(): Promise<void> {
      if (this.attachingAudio || !this.pendingAudio.length || process.platform !== "win32" || !["recording", "waiting"].includes(this.current.state)) return;
      this.attachingAudio = true;
      try {
         const { sources } = resolveAudioSources(this.pendingAudio, await this.capturableApplications());
         for (const source of sources.filter((item) => item.enabled)) {
            const target = `${source.sourceId}:${source.pid ?? ""}`;
            const refused = this.refusedAudio.get(source.id);
            if (refused?.target === target && Date.now() < refused.until) continue;
            try {
               await this.command({ action: "attach-audio", settings: source });
               this.pendingAudio = this.pendingAudio.filter((item) => item.id !== source.id);
               this.refusedAudio.delete(source.id);
            } catch (error) {
               const pause = refused?.target === target ? Math.min(refused.pause * 2, 60_000) : 2000;
               this.refusedAudio.set(source.id, { target, pause, until: Date.now() + pause });
               // Trying the same window again isn't news.
               if (refused?.target === target) continue;
               this.options.onWarning?.(`${source.name} opened, but its audio couldn't be added: ${error instanceof Error ? error.message : String(error)}`);
            }
         }
         // The next status report carries the shorter list.
         this.missingAudio = missingAudioIssues(this.pendingAudio, true);
      } catch {
         /* Discovery failing just waits for the next tick. */
      } finally {
         this.attachingAudio = false;
      }
   }
   private configurationKey(configuration: Record<string, unknown>): string {
      return `${configuration["resolvedKind"]}:${configuration["sourceId"]}:${configuration["pid"] ?? ""}`;
   }
   /** Apps capture was waiting for. Once it ends nothing attaches them, so their issues end too. */
   private forgetPendingAudio(): void {
      this.missingAudio = {};
      this.pendingAudio = [];
      this.refusedAudio.clear();
   }
   /** Meters use their own ids for Source audio and the microphone while nothing records. The mixer knows the tracks. */
   private trackIssues(issues: Record<string, string>): Record<string, string> {
      return { ...this.missingAudio, ...Object.fromEntries(Object.entries(issues).map(([id, issue]) => [id.replace(/^monitor-/, ""), issue])) };
   }
   private updateAudioIssues(issues: Record<string, string>): void {
      const next = this.trackIssues(issues);
      if (JSON.stringify(next) !== JSON.stringify(this.current.audioIssues ?? {})) this.update({ audioIssues: next });
   }
   private update(value: Partial<RecorderState>): void {
      this.current = { ...this.current, ...value };
      this.options.onState(this.status);
   }
   private error(message: string, context: RecorderErrorContext = "capture"): void {
      this.options.onError(message, context);
   }
   /**
    * Asks for status without expecting an answer. A timer can fire while the helper exits, and a
    * throw from a timer would crash the app, so a closed pipe just skips this poll.
    */
   private poll(): void {
      if (this.process?.stdin.writable) this.send({ action: "status" });
   }
   private send(value: Record<string, unknown>): void {
      if (!this.process?.stdin.writable) throw new Error("Capture isn't running. Start capturing and try again.");
      this.process.stdin.write(`${JSON.stringify(value)}\n`);
   }
   /** Answers every waiting request once the helper is gone. */
   private rejectCommands(): void {
      for (const command of this.commands.values()) {
         clearTimeout(command.timeout);
         command.reject(this.expectedExit ? new CaptureClosed("Capture closed before this finished.") : new Error("Capture stopped unexpectedly."));
      }
      this.commands.clear();
   }
   private command(value: Record<string, unknown>, onNotAccepted: () => void = () => undefined): Promise<void> {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
         const timeout = setTimeout(() => {
            this.commands.delete(id);
            reject(new CaptureTimeout("Capture didn't respond in time."));
         }, 20_000);
         this.commands.set(id, { resolve, reject, timeout, onNotAccepted });
         try {
            const portal =
               value["action"] === "start" || value["action"] === "source"
                  ? { portalRestoreToken: this.options.portalToken?.read() ?? "", portalWindowToken: this.options.portalWindowToken?.read() ?? "" }
                  : {};
            this.send({ ...value, ...portal, id });
         } catch (error) {
            clearTimeout(timeout);
            this.commands.delete(id);
            onNotAccepted();
            reject(error instanceof Error ? error : new Error("Capture stopped responding."));
         }
      });
   }
   /** Plasma learns which program may capture before the recorder asks it. */
   private preparing: Promise<boolean> | null = null;
   private async initialize(): Promise<void> {
      if (this.ready) return this.ready;
      let executable = this.executable;
      // Unpackaged development uses the same staged runtime as packaged builds.
      if (!existsSync(executable) && !this.options.nativePath) executable = this.developmentExecutable;
      if ((process.platform !== "win32" && process.platform !== "linux" && process.platform !== "darwin") || !existsSync(executable))
         throw new Error("Capture isn't supported on this system yet.");
      const root = path.dirname(executable);
      if (process.platform === "linux") {
         const problem = glibcProblem(root);
         if (problem) throw new Error(problem);
         this.preparing ??= allowPlasmaCapture(executable).finally(() => {
            this.preparing = null;
         });
         await this.preparing;
         // Whoever waited for the same preparation has started the recorder by now.
         if (this.ready) return this.ready;
      }
      this.expectedExit = false;
      // Linux recorders send preview frames on a fourth descriptor, away from the JSON channel.
      const linux = process.platform === "linux";
      const child = spawn(executable, [root], {
         cwd: root,
         windowsHide: true,
         stdio: linux ? ["pipe", "pipe", "pipe", "pipe"] : "pipe",
         env: linux
            ? { ...linuxRecorderEnvironment(root), ACROCLIP_PREVIEW_FD: "3", ...(this.options.systemPicker?.() ? { ACROCLIP_SYSTEM_PICKER: "1" } : {}) }
            : process.env,
      });
      this.process = child;
      const previewStream = linux ? child.stdio[3] : null;
      if (previewStream) {
         const reader = new PreviewFrameReader(
            (frame) => {
               // A frame already in the pipe when the preview stopped belongs to nobody.
               if (this.previewSent && this.process === child) this.options.onPreviewFrame?.(frame);
            },
            (reason) => this.options.onWarning?.(reason)
         );
         previewStream.on("data", (chunk: Buffer) => reader.push(chunk));
         previewStream.on("error", () => undefined);
      }
      this.options.onLifecycle?.({ kind: "started", executable });
      this.ready = new Promise<void>((resolve, reject) => {
         this.readyResolve = resolve;
         this.readyReject = reject;
      });
      const ready = this.ready;
      child.stdin.on("error", (error: Error) => {
         this.readyReject?.(error);
         this.rejectCommands();
         // A write racing a deliberate exit or kill breaks the pipe; that is not a capture failure.
         if (!this.expectedExit) this.error("Capture stopped unexpectedly.");
      });
      createInterface({ input: child.stdout }).on("line", (line: string) => {
         try {
            const value: unknown = JSON.parse(line);
            if (value && typeof value === "object" && "event" in value && typeof value.event === "string") this.message(value as NativeMessage);
         } catch {
            this.error("Capture stopped unexpectedly.");
         }
      });
      // Diagnostic text remains local and is never forwarded as user-facing errors.
      let testDiagnostics = "";
      child.stderr.on("data", (data: Buffer) => {
         this.options.onOutput?.(data.toString("utf8"));
         if (process.env["ACROCLIP_TEST"] === "1") testDiagnostics = (testDiagnostics + data.toString("utf8")).slice(-16000);
         if (process.env["ACROCLIP_TEST"] === "1" && this.expectedExit) console.log(`Test shutdown: native ${data.toString("utf8").slice(-8000)}`);
      });
      child.on("error", (error) => {
         this.readyReject?.(error);
         this.update({ state: "error", message: error.message });
         this.error(error.message);
      });
      // Failed launches emit close without exit. Close also follows drained stdout,
      // so buffered save responses are handled before termination clears requests.
      const closed = new Promise<void>((resolve) =>
         child.once("close", (code, signal) => {
            if (process.env["ACROCLIP_TEST"] === "1") console.log(`Test native: closed with code ${code}, signal ${signal}\n${testDiagnostics}`);
            this.options.onLifecycle?.({ kind: "closed", code, signal, expected: this.expectedExit });
            this.readyReject?.(new Error("Capture couldn't start. Try again, or restart AcroClip."));
            this.readyResolve = null;
            this.readyReject = null;
            this.process = null;
            this.ready = null;
            if (this.timer) clearInterval(this.timer);
            this.timer = null;
            this.autoPreferences = null;
            this.autoGeneration++;
            this.candidatesResolve?.([]);
            this.candidatesResolve = null;
            this.devicesResolve?.([]);
            this.devicesResolve = null;
            this.screensResolve?.([]);
            this.screensResolve = null;
            this.endPortalChoice();
            this.portalHeld = null;
            this.windowsResolve?.();
            this.windowsResolve = null;
            this.windows = [];
            this.fullscreen = false;
            this.monitorKey = "";
            this.monitorGeneration++;
            const unexpected = !this.expectedExit && (this.current.state !== "stopped" || this.requests.size > 0);
            const message = unexpected
               ? this.current.state === "error" && this.current.message
                  ? this.current.message
                  : `Capture stopped unexpectedly.${code ? ` The recorder exited with code ${code}.` : ""}`
               : "";
            if (unexpected && this.current.state !== "error") this.error(message);
            this.requests.clear();
            this.requestArtwork.clear();
            this.rejectCommands();
            this.update({ state: unexpected ? "error" : "stopped", message, availableSeconds: 0, startedAt: null, pendingSaves: 0 });
            resolve();
         })
      );
      const timeout = setTimeout(() => {
         this.readyReject?.(new Error("Capture took too long to start."));
         child.kill();
      }, 20_000);
      try {
         await ready;
      } catch (error) {
         child.kill();
         await closed;
         throw error;
      } finally {
         clearTimeout(timeout);
      }
      await this.refreshWindows();
      // Status polls also advance the native canvas fit, so they run quickly while a source is
      // starting. poll-plan.ts sets every rate and keeps status and app listings on separate ticks.
      let tick = 0;
      this.timer = setInterval(() => {
         const due = new Set(pollDue(tick++, this.pollState()));
         if (due.has("status")) this.poll();
         if (due.has("followGame")) void this.followGame();
         if (due.has("pendingAudio")) void this.attachPendingAudio();
         if (due.has("desktopGame")) this.options.onDesktopGameTick?.();
      }, POLL_TICK_MS);
   }
   private pollState(): PollState {
      const capturing = ["recording", "waiting"].includes(this.current.state);
      return {
         background: this.background,
         // Status drives a lost screen's recovery, so footage waits on every slow poll until it's back.
         fastStatus: Date.now() < this.fastStatusUntil || (this.current.state === "waiting" && this.current.sourceKind === "screen"),
         capturing,
         following: !!this.autoPreferences || !!this.waitingApp,
         searching: (!!this.autoPreferences && (this.current.state === "waiting" || !!this.autoFailure)) || !!this.waitingApp,
         pendingAudio: this.pendingAudio.length > 0,
      };
   }
   private message(value: NativeMessage): void {
      if (value.id && (value.event === "response" || value.event === "error")) {
         const command = this.commands.get(value.id);
         if (command) {
            clearTimeout(command.timeout);
            this.commands.delete(value.id);
            if (value.event === "error") {
               command.onNotAccepted();
               command.reject(new Error(value.message ?? "Capture action failed"));
               // The caller owns command failures. Monitor setup and rejected
               // source switches must not turn a healthy recording into an error.
               return;
            } else command.resolve();
         }
      }
      if (value.event === "ready") {
         this.audioMonitor = value.audioMonitor === true;
         this.audioListen = value.audioListen === true;
         this.current.supported = true;
         this.encoders = Array.isArray(value.encoders) ? value.encoders.filter((value) => typeof value === "string" && value.length < 200) : [];
         this.captureBackend = value.captureBackend === "wayland-portal" || value.captureBackend === "wayland-direct" ? value.captureBackend : undefined;
         this.applicationBackend =
            this.captureBackend && (value.applicationBackend === "xwayland" || value.applicationBackend === "wayland") ? value.applicationBackend : undefined;
         this.sourceKinds = Array.isArray(value.sourceKinds)
            ? value.sourceKinds.filter((kind): kind is SourceKind => kind === "screen" || kind === "app" || kind === "auto")
            : this.captureBackend
              ? ["screen"]
              : ["screen", "app", "auto"];
         this.portalWindows = this.captureBackend === "wayland-portal" && value.portalWindows === true;
         if (this.captureBackend && !this.applicationBackend)
            this.sourceKinds = this.sourceKinds.filter((kind) => kind === "screen" || (kind === "app" && this.portalWindows));
         this.portalPicker = value.portalPicker === true;
         this.readyResolve?.();
         this.readyResolve = null;
         this.readyReject = null;
         this.nativePreview = value.preview === true;
         // A new recorder sends level messages until it hears otherwise.
         this.metersSent = null;
         this.sendMeters();
         // ...and sends no preview until asked.
         this.previewSent = false;
         this.previewTargetSent = "";
         this.sendPreview();
      }
      if (value.event === "screens" && Array.isArray(value.screens)) {
         const number = (input: unknown) => (typeof input === "number" && Number.isFinite(input) ? input : 0);
         this.screensResolve?.(
            value.screens
               .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
               .filter((item) => typeof item["id"] === "string" && !!item["id"])
               .map((item) => ({
                  id: String(item["id"]),
                  name: typeof item["name"] === "string" ? item["name"] : "",
                  x: number(item["x"]),
                  y: number(item["y"]),
                  width: number(item["width"]),
                  height: number(item["height"]),
               }))
         );
         this.screensResolve = null;
      }
      if (value.event === "portal-choice") {
         const kind: PortalKind = value.window ? "app" : "screen";
         this.portalHeld = value.chosen ? kind : null;
         this.portalSize = value.chosen && value.width && value.height ? { width: value.width, height: value.height } : null;
         if (value.chosen && value.portalRestoreToken) this.portalTokenOf(kind)?.write(value.portalRestoreToken);
         if (value.chosen && kind === "screen") this.options.portalLayout?.write(this.options.screenLayout?.() ?? "");
         this.releaseUnseenPortal();
         const choice = this.portalChoice;
         this.portalChoice = null;
         choice?.resolve(value.chosen === true && choice.kind === kind);
         this.options.onPortalPicks?.();
      }
      if (value.event === "windows" && Array.isArray(value.windows)) {
         this.windows = value.windows;
         this.windowsResolve?.();
         this.windowsResolve = null;
      }
      const candidates: unknown = value.candidates ?? value.windows;
      if (value.event === "candidates" && Array.isArray(candidates)) {
         this.candidatesResolve?.(
            candidates.filter(
               (item: unknown): item is GameCandidate =>
                  !!item &&
                  typeof item === "object" &&
                  "id" in item &&
                  typeof item.id === "string" &&
                  "name" in item &&
                  typeof item.name === "string" &&
                  "executable" in item &&
                  typeof item.executable === "string" &&
                  "pid" in item &&
                  Number.isSafeInteger(item.pid) &&
                  "foreground" in item &&
                  typeof item.foreground === "boolean" &&
                  "fullscreen" in item &&
                  typeof item.fullscreen === "boolean"
            )
         );
         this.candidatesResolve = null;
      }
      if (value.event === "audio-devices" && Array.isArray(value.devices)) {
         this.devicesResolve?.(value.devices.filter((device) => typeof device.id === "string" && typeof device.name === "string"));
         this.devicesResolve = null;
      }
      if (value.event === "audio-levels") {
         const idle = !["starting", "recording", "waiting"].includes(this.current.state);
         if (idle) {
            const now = Date.now();
            if (typeof value.additional?.["monitor-capture"] === "number") {
               this.monitorLevels.capture = value.additional["monitor-capture"];
               this.monitorHeardAt.capture = now;
            }
            if (typeof value.additional?.["monitor-microphone"] === "number") {
               this.monitorLevels.microphone = value.additional["monitor-microphone"];
               this.monitorHeardAt.microphone = now;
            }
            if (now - this.monitorHeardAt.capture > 250) this.monitorLevels.capture = 0;
            if (now - this.monitorHeardAt.microphone > 250) this.monitorLevels.microphone = 0;
         }
         this.options.onAudioLevels?.({
            capture: idle ? this.monitorLevels.capture : Number.isFinite(value.capture) ? Math.max(0, Math.min(1, value.capture!)) : 0,
            microphone: idle ? this.monitorLevels.microphone : Number.isFinite(value.microphone) ? Math.max(0, Math.min(1, value.microphone!)) : 0,
            ...(value.additional && typeof value.additional === "object" && !Array.isArray(value.additional)
               ? {
                    additional: Object.fromEntries(
                       Object.entries(value.additional)
                          .filter(([id, level]) => id.length <= 200 && typeof level === "number" && Number.isFinite(level))
                          .map(([id, level]) => [id, Math.max(0, Math.min(1, level as number))])
                    ),
                 }
               : {}),
         });
      }
      if (value.event === "recording")
         this.update({
            state: "recording",
            startedAt: Date.now(),
            availableSeconds: 0,
            message: "",
            supported: true,
            audioWarning: "",
            audioIssues: {},
            historyWarning: "",
            bufferedSourceName: "",
            bufferedSourceId: "",
         });
      if (value.event === "stopped" || value.event === "fatal") this.forgetPendingAudio();
      if (value.event === "stopped")
         this.update({
            state: "stopped",
            startedAt: null,
            availableSeconds: 0,
            message: "",
            audioWarning: "",
            audioIssues: {},
            historyWarning: "",
            bufferedSourceName: "",
            bufferedSourceId: "",
         });
      if (value.event === "audio-monitor") {
         this.options.onAudioMonitorError?.(value.monitorMessage ?? "", value.listeningMessage ?? "");
         if (value.audioIssues) this.updateAudioIssues(value.audioIssues);
      }
      if (value.event === "status") {
         // A forgotten choice's token can still arrive from a status sent before the switch.
         const token = value.portalRestoreToken;
         const store = this.portalTokenOf(value.portalWindow ? "app" : "screen");
         if (token && token !== this.forgottenPortalToken && token !== store?.read()) store?.write(token);
         if (typeof value.monitorMessage === "string") this.options.onAudioMonitorError?.(value.monitorMessage, value.listeningMessage ?? "");
         this.fullscreen = value.fullscreen === true;
         this.update({
            foregroundFullscreen: this.fullscreen,
            ...(value.active && this.current.state !== "error"
               ? {
                    state: value.waiting ? ("waiting" as const) : ("recording" as const),
                    message: value.waiting
                       ? // The helper's default waiting text names a game, which is wrong for a chosen application.
                         (value.message && (this.autoPreferences || value.message !== "Waiting for game") ? value.message : "") ||
                         this.autoFailure ||
                         (this.autoPreferences ? "Waiting for game" : value.sourceKind === "screen" ? "Waiting for the screen" : "Waiting for application")
                       : this.autoFailure
                         ? `Capturing current source. ${this.autoFailure}`
                         : value.sourceKind === "screen" && this.autoPreferences
                           ? "Capturing screen fallback"
                           : "",
                 }
               : {}),
            availableSeconds: Number.isFinite(value.availableSeconds) ? value.availableSeconds! : 0,
            pendingSaves: this.requests.size,
            ...(value.sourceId !== undefined ? { sourceId: value.sourceId } : {}),
            ...(value.source !== undefined ? { sourceName: value.source } : {}),
            ...(value.sourceKind !== undefined ? { sourceKind: value.sourceKind } : {}),
            ...(value.audioWarning !== undefined ? { audioWarning: value.audioWarning } : {}),
            ...(value.audioIssues !== undefined ? { audioIssues: this.trackIssues(value.audioIssues) } : {}),
            ...(value.historyWarning !== undefined ? { historyWarning: value.historyWarning } : {}),
            ...(value.bufferedSource !== undefined ? { bufferedSourceName: value.bufferedSource } : {}),
            ...(value.bufferedSourceId !== undefined ? { bufferedSourceId: value.bufferedSourceId } : {}),
            ...(value.bufferedSourceKind !== undefined ? { bufferedSourceKind: value.bufferedSourceKind } : {}),
            portalPicking: value.portalPicking === true,
            desktopCovered: value.desktopCovered === true,
         });
         this.awaitClosedApp();
      }
      if (value.event === "saved" && value.path) {
         const savedPath = value.path;
         const landed = this.landing.then(async () => {
            await this.options.onSaved(savedPath, value.source ?? this.source, value.requestId ?? "", {
               previousFootage: value.previousFootage ?? false,
               secondsSinceCapture: value.secondsSinceCapture ?? 0,
               ...(value.requestId &&
               this.requestArtwork.has(value.requestId) &&
               (value.sourceId === undefined || value.sourceId === this.requestArtwork.get(value.requestId)!.sourceId)
                  ? { application: this.requestArtwork.get(value.requestId)!.application }
                  : {}),
            });
         });
         this.landing = landed.catch(() => undefined);
         void landed
            .catch((error: unknown) => this.error(error instanceof Error ? error.message : "Couldn't add the saved clip to the library", "saved-clip"))
            .finally(() => {
               if (value.requestId) {
                  this.requests.delete(value.requestId);
                  this.requestArtwork.delete(value.requestId);
               }
               this.update({ pendingSaves: this.requests.size });
            });
      }
      // Status polls and queries carry no command id. Their next answer reports the real state, so a
      // failure in one, like a source that closed between polls, is not a capture failure.
      if (value.event === "error" && !value.id && !value.requestId && value.action && pollActions.has(value.action)) {
         const warning = `${value.action}: ${value.message ?? "failed"}`;
         // A poll repeats every second. The log keeps one line per new problem.
         if (warning !== this.pollWarning) this.options.onWarning?.(warning);
         this.pollWarning = warning;
         return;
      }
      if (value.event === "status") this.pollWarning = "";
      if (value.event === "error") {
         if (value.requestId) {
            this.requests.delete(value.requestId);
            this.requestArtwork.delete(value.requestId);
         } else if (this.current.state === "starting") this.update({ state: "error", startedAt: null, message: value.message ?? "Capture couldn't start" });
         this.update({ pendingSaves: this.requests.size });
         this.error(value.message ?? "Capture failed", value.requestId ? "save" : "capture");
      }
      if (value.event === "fatal") {
         this.update({ state: "error", message: value.message ?? "Capture stopped unexpectedly" });
         this.error(this.current.message);
      }
   }
   private async refreshWindows(): Promise<void> {
      await new Promise<void>((resolve) => {
         const timeout = setTimeout(() => {
            this.windowsResolve = null;
            resolve();
         }, 2000);
         this.windowsResolve = () => {
            clearTimeout(timeout);
            resolve();
         };
         this.send({ action: "windows" });
      });
   }
   private async configuration(preferences: Preferences, sources: CaptureSource[]): Promise<Record<string, unknown>> {
      this.sourceAudioId = preferences.audioSources.find((source) => source.kind === "source")?.id ?? null;
      if (!this.sourceKinds.includes(preferences.sourceKind)) throw new Error("This desktop can only share whole screens. Choose Screen instead.");
      if (preferences.sourceKind === "auto") return this.autoConfiguration(preferences, sources);
      const selected = captureSourceFor(sources, preferences);
      // A closed app is something to wait for, not an error. A choice saved without its app can't be
      // found again, so capture waits until the user picks it on the Capture page.
      if (!selected && preferences.sourceKind === "app")
         return {
            ...nativeAudioPreferences(preferences),
            resolvedKind: "waiting",
            sourceId: "",
            sourceName: `Waiting for ${(preferences.sourceApplicationId && preferences.sourceApplicationName) || "the app"}`,
         };
      if (!selected) throw new Error("The selected source is gone. Choose another one.");
      this.source = selected.kind === "screen" ? "Desktop" : selected.id === portalWindowId ? "Shared window" : (selected.applicationName ?? selected.name);
      const screenIndex = sources.filter((s) => s.kind === "screen").findIndex((s) => s.id === selected.id);
      // Match OBS's available window list rather than inventing an executable identity.
      const window = this.windows.find((w) => w.value.split(":")[0] === selected.name || w.name.endsWith(`: ${selected.name}`));
      if (preferences.sourceKind === "app" && !selected.id.startsWith("window:") && selected.id !== portalWindowId)
         throw new Error("This app can't be captured on its own. Choose Screen instead.");
      return {
         ...nativeAudioPreferences(preferences),
         // A saved choice can be empty, which means the first screen. The recorder needs the id that
         // was actually resolved, or a Wayland session can't tell it means the portal picker.
         sourceId: selected.id,
         pixelSize: selected.pixelSize,
         sourceName: this.source,
         displayId: selected.displayId,
         screenIndex: Math.max(0, screenIndex),
         bounds: selected.bounds,
         window: window?.value ?? "",
      };
   }
   async listenAudio(source: string | null, deviceId = "default"): Promise<void> {
      if (source && source === this.sourceAudioId) source = "capture";
      if (!source) {
         if (this.process) await this.command({ action: "listen-audio", source: "" });
         return;
      }
      if (this.current.state === "starting") throw new Error("Wait for capturing to start before listening.");
      await this.initialize();
      if (!this.audioListen) throw new Error("Restart AcroClip to enable source listening.");
      await this.command({
         action: "listen-audio",
         source: !["recording", "waiting"].includes(this.current.state) && ["capture", "microphone"].includes(source) ? `monitor-${source}` : source,
         deviceId,
      });
   }
   async monitorAudio(preferences: Preferences | null): Promise<string[]> {
      const generation = ++this.monitorGeneration;
      try {
         // Without a recorder the status bar already says so; a monitor error would repeat it.
         if (!this.current.supported || ["starting", "recording", "waiting"].includes(this.current.state)) return [];
         if (!preferences) {
            this.monitorKey = "";
            this.monitorLevels = { capture: 0, microphone: 0 };
            if (this.process && this.audioMonitor) await this.command({ action: "monitor-audio", enabled: false });
            return [];
         }
         this.sourceAudioId = preferences.audioSources.find((source) => source.kind === "source")?.id ?? null;
         const audio = nativeAudioPreferences(preferences);
         await this.initialize();
         if (!this.audioMonitor) throw new Error("Restart AcroClip to enable audio monitoring.");
         const candidates = await this.applicationCandidates();
         // An application that isn't open has nothing to meter. The rest still move.
         const sources: Array<Record<string, unknown>> = resolveAudioSources(
            audio.audioSources.filter((source) => source.enabled),
            candidates
         )
            .sources.filter((source) => source.enabled)
            .map((source) => ({ ...source }));
         if (audio.microphone)
            sources.push({
               id: "monitor-microphone",
               name: "Microphone",
               kind: "input",
               deviceId: audio.microphoneDevice || "default",
               volume: audio.microphoneVolume,
               muted: audio.microphoneMuted,
            });
         if (audio.captureAudio) {
            if (preferences.sourceKind === "auto") await this.catalog.load();
            const target =
               preferences.sourceKind === "app" && preferences.sourceId.startsWith("window:")
                  ? candidates.find((item) => item.id.split(":")[1] === preferences.sourceId.split(":")[1])
                  : preferences.sourceKind === "auto"
                    ? selectGame(this.catalog.match(candidates, preferences.customGames), null, this.focused)
                    : undefined;
            // A chosen app that isn't open has no audio to meter. The other sources still move.
            if (target)
               sources.push({
                  id: "monitor-capture",
                  name: "Source audio",
                  kind: "application",
                  sourceId: target.id,
                  pid: target.pid,
                  volume: audio.captureVolume,
                  muted: audio.captureMuted,
                  filters: audio.captureFilters,
               });
            else if (
               preferences.sourceKind === "screen" ||
               preferences.sourceId === portalWindowId ||
               (preferences.sourceKind === "auto" && preferences.desktopFallback)
            )
               sources.push({
                  id: "monitor-capture",
                  name: "Source audio",
                  kind: "output",
                  deviceId: process.platform === "darwin" ? "system" : "default",
                  volume: audio.captureVolume,
                  muted: audio.captureMuted,
                  filters: audio.captureFilters,
               });
         }
         // Windows follows an app by its executable, so another window of the same process changes nothing.
         const live = new Set(["volume", "muted", "filters", ...(process.platform === "win32" ? ["sourceId"] : [])]);
         const sent = JSON.stringify(sources);
         const key = JSON.stringify(sources.map((source) => Object.fromEntries(Object.entries(source).filter(([key]) => !live.has(key)))));
         if (["starting", "recording", "waiting"].includes(this.current.state)) return [];
         if (generation !== this.monitorGeneration) return [];
         if (key !== this.monitorKey) {
            this.monitorKey = "";
            this.monitorLevels = { capture: 0, microphone: 0 };
            await this.command({ action: "monitor-audio", enabled: true, audioSources: sources, applicationPid: process.pid });
            if (generation !== this.monitorGeneration) return [];
            this.monitorKey = key;
            this.monitorSent = sent;
         } else if (sent !== this.monitorSent) {
            for (const source of sources)
               await this.command({
                  action: "audio",
                  source: source["id"],
                  volume: source["volume"],
                  muted: source["muted"],
                  filters: source["filters"] ?? [],
               });
            this.monitorSent = sent;
         }
         return sources.map((source) => String(source["id"]).replace("monitor-", ""));
      } catch (error) {
         if (generation === this.monitorGeneration && !["starting", "recording", "waiting"].includes(this.current.state)) {
            this.monitorKey = "";
            this.monitorLevels = { capture: 0, microphone: 0 };
            if (this.process && this.audioMonitor) await this.command({ action: "monitor-audio", enabled: false }).catch(() => undefined);
         }
         throw error;
      }
   }
   async start(preferences: Preferences, sources: CaptureSource[] = []): Promise<void> {
      // Capture takes over an open picker, and reports its answer.
      this.endPortalChoice();
      this.autoFailure = "";
      this.forgetPendingAudio();
      this.monitorGeneration++;
      this.monitorKey = "";
      this.monitorLevels = { capture: 0, microphone: 0 };
      this.update({ state: "starting", message: "Starting capture" });
      try {
         await this.initialize();
         const configuration = await this.configuration(preferences, sources);
         const audio = resolveAudioSources(
            nativeAudioPreferences(preferences).audioSources,
            preferences.audioSources.some((source) => source.enabled && source.kind === "application") ? await this.capturableApplications() : []
         );
         configuration["audioSources"] = audio.sources;
         this.missingAudio = missingAudioIssues(audio.missing, process.platform === "win32");
         const silent = new Set(audio.sources.filter((source) => !source.enabled).map((source) => source.id));
         this.pendingAudio = nativeAudioPreferences(preferences).audioSources.filter(
            (source) => source.enabled && source.kind === "application" && silent.has(source.id)
         );
         this.fastStatusUntil = Date.now() + 8000;
         await this.command({
            action: "start",
            ...configuration,
            replayMemoryMB: resolveReplayMemoryMB(preferences.replayMemoryMB, totalmem()),
            applicationPid: process.pid,
         });
         this.autoGeneration++;
         this.autoPreferences = preferences.sourceKind === "auto" ? preferences : null;
         this.waitingApp =
            configuration["resolvedKind"] === "waiting" && preferences.sourceKind === "app" && preferences.sourceApplicationId ? preferences : null;
         this.autoSources = sources;
         this.autoKey = this.configurationKey(configuration);
         this.chooseApp(preferences, sources);
      } catch (error) {
         this.update({ state: "error", message: error instanceof Error ? error.message : "Capture couldn't start" });
         throw error;
      }
   }
   async stop(): Promise<void> {
      this.chosenApp = null;
      this.portalHeld = null;
      this.endPortalChoice();
      this.autoFailure = "";
      this.autoPreferences = null;
      this.waitingApp = null;
      this.autoGeneration++;
      if (this.process) await this.command({ action: "stop" });
   }
   async setAudio(value: { source: string; volume: number; muted: boolean; filters: AudioFilter[] }): Promise<void> {
      if (value.source === this.sourceAudioId) value = { ...value, source: "capture" };
      if (!Number.isFinite(value.volume) || value.volume < 0 || value.volume > 4) throw new Error("Audio volume must be between 0 and 400 percent");
      if (this.process) await this.command({ action: "audio", ...value });
   }
   private endPortalChoice(): void {
      this.portalChoice?.resolve(false);
      this.portalChoice = null;
   }
   private portalTokenOf(kind: PortalKind): PortalToken | undefined {
      return kind === "app" ? this.options.portalWindowToken : this.options.portalToken;
   }
   /**
    * Opens the desktop's picker. While that kind of source is capturing, capture itself waits for the
    * answer. Otherwise this does, so something can be chosen and previewed before capture starts.
    */
   async choosePortal(kind: PortalKind, preferences: Preferences, sources: CaptureSource[], reuse = false): Promise<boolean> {
      await this.initialize();
      const id = kind === "app" ? portalWindowId : portalScreenId;
      this.forgottenPortalToken = this.portalTokenOf(kind)?.read() ?? "";
      if (["recording", "waiting"].includes(this.current.state)) {
         const uses = this.current.sourceId === id;
         await this.portalTokenOf(kind)?.clear();
         // Another source records. The caller selects this one next, and that asks.
         if (!uses) return true;
         const configuration = await this.configuration(
            preferences.sourceKind === "auto" ? { ...preferences, sourceKind: "screen", sourceId: portalScreenId } : preferences,
            sources
         );
         this.fastStatusUntil = Date.now() + 8000;
         await this.command({
            action: "source",
            ...configuration,
            ...(preferences.sourceKind === "auto" ? { resolvedKind: "screen" } : {}),
            portalChoose: true,
         });
         return true;
      }
      return this.askPortal(kind, (reuse && this.portalTokenOf(kind)?.read()) || "");
   }
   private async askPortal(kind: PortalKind, restoreToken = "", silent = false): Promise<boolean> {
      // A second request replaces the first one's picker.
      this.endPortalChoice();
      const answer = new Promise<boolean>((resolve) => (this.portalChoice = { kind, resolve }));
      this.portalHeld = null;
      try {
         await this.command({ action: "portal-choose", window: kind === "app", ...(restoreToken ? { restoreToken } : {}), ...(silent ? { silent } : {}) });
      } catch (error) {
         this.endPortalChoice();
         throw error;
      }
      // A start that came in between owns the picker now.
      if (["starting", "recording", "waiting"].includes(this.current.state)) this.endPortalChoice();
      // The recorder reports the answer with its status.
      this.fastStatusUntil = Date.now() + 10 * 60_000;
      const chosen = await answer;
      this.fastStatusUntil = Date.now() + 2000;
      return chosen;
   }
   /**
    * Shares the last screen again so it can be previewed. A desktop that can't bring it back opens its
    * picker instead, which nobody asked for. So this only tries while the same screens are connected,
    * and the recorder withdraws a request that isn't answered at once. A window would ask whenever it's closed.
    */
   async restorePortal(): Promise<boolean> {
      const token = this.options.portalToken?.read() ?? "";
      const idle = () => ["stopped", "error"].includes(this.current.state) && !this.portalChoice && this.portalHeld !== "screen";
      if (!token || this.lostTokens.has(token) || !idle()) return false;
      const sameScreens = this.options.portalLayout?.read() === this.options.screenLayout?.();
      if (sameScreens) {
         await this.initialize();
         if (!idle()) return false;
         if (await this.askPortal("screen", token, true)) return true;
         if (!idle()) return false;
      }
      this.lostTokens.add(token);
      this.options.onPortalPicks?.();
      return false;
   }
   async forgetPortal(kind: PortalKind): Promise<void> {
      if (["starting", "recording", "waiting"].includes(this.current.state)) throw new Error("Stop capturing first.");
      await this.portalTokenOf(kind)?.clear();
      if (this.portalHeld === kind) {
         this.portalHeld = null;
         if (this.process?.stdin.writable) this.send({ action: "portal-release" });
      }
      this.options.onPortalPicks?.();
   }
   async switchSource(preferences: Preferences, sources: CaptureSource[] = []): Promise<void> {
      this.autoFailure = "";
      if (this.process) {
         this.autoPreferences = null;
         this.waitingApp = null;
         this.chosenApp = null;
         this.autoGeneration++;
         await this.refreshWindows();
         const configuration = await this.configuration(preferences, sources);
         this.fastStatusUntil = Date.now() + 8000;
         await this.command({ action: "source", ...configuration });
         this.autoPreferences = preferences.sourceKind === "auto" ? preferences : null;
         this.waitingApp =
            configuration["resolvedKind"] === "waiting" && preferences.sourceKind === "app" && preferences.sourceApplicationId ? preferences : null;
         this.autoSources = sources;
         this.autoKey = this.configurationKey(configuration);
         this.chooseApp(preferences, sources);
      }
   }
   get pendingSavePaths(): readonly string[] {
      return [...this.requests.values()];
   }
   async save(
      file?: string,
      requestedAt = Date.now(),
      application?: ApplicationArtwork,
      details: Pick<ClipTag, "mode" | "screen" | "trigger"> = {}
   ): Promise<void> {
      if (this.current.state !== "recording" && this.current.state !== "waiting") throw new Error("Start capturing before saving a clip");
      if (!file) throw new Error("A destination path is required for the clip");
      const requestId = randomUUID();
      this.requests.set(requestId, file);
      const sourceId = this.current.bufferedSourceId || this.current.sourceId || "";
      if (application) this.requestArtwork.set(requestId, { application, sourceId });
      this.update({ pendingSaves: this.requests.size });
      // The recorder adds the footage's source name and drops the application if the footage predates it.
      const tag = {
         version: 1,
         savedAt: Math.round(requestedAt),
         ...(application ? { application: { id: application.id, ...(application.name ? { name: application.name } : {}) } } : {}),
         ...details,
         sourceId,
      } satisfies ClipTag & { sourceId: string };
      const command = { action: "save", path: file, requestId, requestedAt, requestAgeMs: Math.max(0, Date.now() - requestedAt), tag: JSON.stringify(tag) };
      await this.command(command, () => {
         this.requests.delete(requestId);
         this.requestArtwork.delete(requestId);
         this.update({ pendingSaves: this.requests.size });
      });
   }
   async close(options: { cancel?: boolean } = {}): Promise<void> {
      this.autoPreferences = null;
      this.autoGeneration++;
      if (!this.process) return;
      const child = this.process;
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      if (options.cancel) {
         this.expectedExit = true;
         child.kill();
         await exited;
         return;
      }
      if (!child.pid || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
         await exited;
         return;
      }
      // Stopping drains saves still waiting for their footage. With none, the helper can exit as it is.
      if (this.requests.size) this.send({ action: "stop" });
      while (this.requests.size && this.process) await new Promise<void>((resolve) => setTimeout(resolve, 100));
      if (this.process) {
         this.expectedExit = true;
         this.send({ action: "exit" });
      }
      // Every requested save has finished by now. A helper that hangs while
      // releasing devices must not hold the app (or an update) open indefinitely.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
         exited.then(() => true),
         new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), RECORDER_EXIT_TIMEOUT_MS);
         }),
      ]);
      clearTimeout(timer);
      if (!settled) {
         child.kill();
         await exited;
      }
   }
}
