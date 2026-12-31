import { glibcProblem, linuxRecorderEnvironment } from "./linux-runtime";
import { captureSourceFor, portalScreenId, portalWindowId, type PortalPicks, type PickerState, type NativeScreen } from "../shared/capture-policy";
import { applicationId } from "./application-identity";
import { promisify } from "node:util";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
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
import {
   parseRecorderLine,
   type MonitorSource,
   type RecorderCommand,
   type RecorderEvent,
   type RecorderEventName,
   type RecorderEventOf,
   type SourceConfiguration,
} from "./recorder-protocol";
import { POLL_TICK_MS, pollDue, type PollState } from "./poll-plan";
import { PreviewFrameReader } from "./preview-frames";
import { allowPlasmaCapture } from "./plasma-capture";
import { errorText } from "./error-message";
import { savingPath } from "./safety";

export type RecorderErrorContext = "capture" | "save" | "saved-clip";
export class CaptureTimeout extends Error {
   override readonly name = "CaptureTimeout";
}
export class CaptureClosed extends Error {
   override readonly name = "CaptureClosed";
}

interface RecorderOptions {
   nativePath?: string;
   gameCatalogPath?: string;
   onCatalogWarning?: (message: string) => void;
   onState: (state: RecorderState) => void;
   onSaved: (
      file: string,
      source: string,
      requestId: string,
      capture: { previousFootage: boolean; secondsSinceCapture: number; gapSeconds: number; earlierPartOf?: string; application?: ApplicationArtwork }
   ) => void | Promise<void>;
   onError: (message: string, context: RecorderErrorContext) => void;
   onWarning?: (message: string) => void;
   onAudioMonitorError?: (message: string, listeningError?: string) => void;
   onAudioLevels?: (levels: AudioLevels) => void;
   onFilterLevels?: (filter: string, peak: number, rms: number, window: number) => void;
   onPreviewFrame?: (frame: PreviewFrame) => void;
   onOutput?: (text: string) => void;
   portalToken?: PortalToken;
   portalWindowToken?: PortalToken;
   portalLayout?: PortalToken;
   screenLayout?: () => string;
   systemPicker?: () => boolean;
   onPortalPicks?: () => void;
   onDesktopGameTick?: () => void;
   /** Whether someone can see the replay memory still filling up. */
   fillShown?: (availableSeconds: number) => boolean;
   onLifecycle?: (event: { kind: "started"; executable: string } | { kind: "closed"; code: number | null; signal: string | null; expected: boolean }) => void;
}
interface PendingCommand {
   resolve: (reply: RecorderEvent | undefined) => void;
   reject: (error: Error) => void;
   onNotAccepted: () => void;
   timeout: ReturnType<typeof setTimeout>;
   expects?: RecorderEventName;
   reply?: RecorderEvent;
}
interface PortalToken {
   read: () => string;
   write: (token: string) => void;
   clear: () => Promise<void>;
}
type PortalKind = "screen" | "app";
interface PreviewTarget {
   sourceKind: "screen" | "app";
   sourceId: string;
   pid?: number;
}
const executableName = () => (process.platform === "win32" ? "acroclip-recorder.exe" : "acroclip-recorder");
const nothingReported = { audioWarning: "", audioIssues: {}, historyWarning: "", bufferedSourceName: "", bufferedSourceId: "" };
const PORTAL_IDLE_MS = 60_000;

const APPLICATION_REUSE_MS = 500;
const RECORDER_LISTING_TIMEOUT_MS = 1000;
const RECORDER_LISTING_RETRY_MS = 30_000;
export const RECORDER_EXIT_TIMEOUT_MS = 5000;
/** How long a capturing recorder may leave status polls unanswered before it counts as hung. Writes run beside the part that answers, so a pending save gets longer to land. */
const RECORDER_SILENCE_MS = { capturing: 30_000, saving: 120_000 };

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
   private missingAudio: Record<string, string> = {};
   private pendingAudio: AdditionalAudioSource[] = [];
   private refusedAudio = new Map<string, { target: string; pause: number; until: number }>();
   private attachingAudio = false;
   private requests = new Map<string, string>();
   // Saved clips reach the app one at a time and in order, so a later save never lands before an earlier one.
   private landing: Promise<void> = Promise.resolve();
   /** Requests whose file is complete and only wait for the library, which can take as long as a scan. */
   private written = new Set<string>();
   private fullscreen = false;
   private deviceQueries: Promise<unknown> = Promise.resolve();
   private commands = new Map<string, PendingCommand>();
   private invalidEvents = new Set<string>();
   private readonly catalog: GameCatalog;
   private candidatesPending: Promise<GameCandidate[]> | null = null;
   private applicationsPending: Promise<GameCandidate[]> | null = null;
   private recentApplications: { at: number; items: GameCandidate[] } | null = null;
   private autoPreferences: Preferences | null = null;
   private forgottenPortalToken = "";
   private waitingApp: Preferences | null = null;
   private chosenApp: { preferences: Preferences; pid: number } | null = null;
   private autoSources: CaptureSource[] = [];
   private autoKey = "";
   private autoBusy = false;
   private autoFailure = "";
   private autoGeneration = 0;
   private focused = new Map<string, number>();
   private foregroundSince: { id: string; at: number } | undefined;
   private encoders: string[] = [];
   private captureBackend: "wayland-direct" | "wayland-portal" | undefined;
   private applicationBackend: "wayland" | "xwayland" | undefined;
   private sourceKinds: SourceKind[] = ["screen", "app", "auto"];
   private portalPicker = false;
   private portalWindows = false;
   private portalChoice: { kind: PortalKind; resolve: (chosen: boolean) => void } | null = null;
   private portalHeld: PortalKind | null = null;
   private portalSize: { width: number; height: number } | null = null;
   private readonly lostTokens = new Set<string>();
   private portalRelease: NodeJS.Timeout | null = null;
   private screensPending: Promise<NativeScreen[]> | null = null;
   private nativePreview = false;
   private audioMonitor = false;
   private audioListen = false;
   private monitorKey = "";
   private monitorSent = "";
   private requestArtwork = new Map<string, { application: ApplicationArtwork; sourceId: string }>();
   private sourceAudioId: string | null = null;
   private monitorGeneration = 0;
   private monitorLevels: AudioLevels = { capture: 0, microphone: 0 };
   private monitorHeardAt = { capture: 0, microphone: 0 };
   private fastStatusUntil = 0;
   /** Poll ticks since the last status. Counted instead of timed, so sleep can't look like a hang. */
   private silentTicks = 0;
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
      return this.options.nativePath ?? path.join(resources ?? process.cwd(), "recorder", executableName());
   }
   private get developmentExecutable(): string {
      return path.join(process.cwd(), "resources", "recorder", executableName());
   }
   private get capturing(): boolean {
      return this.current.state === "recording" || this.current.state === "waiting";
   }
   private get busy(): boolean {
      return this.capturing || this.current.state === "starting";
   }
   get status(): RecorderState {
      return { ...this.current };
   }
   updatePreferences(preferences: Preferences): void {
      if (this.autoPreferences && preferences.sourceKind === "auto") this.autoPreferences = preferences;
   }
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
         .then(() => this.query({ action: "audio-devices", kind }, "audio-devices", 3000))
         .then(
            (reply) => reply?.devices ?? [],
            (error: unknown) => {
               this.options.onWarning?.(`audio-devices: ${errorText(error)}`);
               return [];
            }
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
            ...(process.platform === "win32" ? { nvidiaAudio: this.nvidiaAudio } : {}),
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
   async gameCatalog() {
      const listed = await this.catalog.list();
      if (listed.source === "built-in") await this.catalog.refresh();
      else void this.catalog.refresh();
      return this.catalog.list();
   }
   gameIcon(applicationId: string): { id: string; icon: string } | undefined {
      return this.catalog.icon(applicationId);
   }
   async games(additions: CustomGame[] = []): Promise<GameCandidate[]> {
      if (!this.current.supported) return [];
      await this.catalog.load();
      void this.catalog.refresh();
      return this.identifyGames(await this.applicationCandidates(), additions);
   }
   async identifyGames(candidates: GameCandidate[], additions: CustomGame[] = []): Promise<GameCandidate[]> {
      await this.catalog.load();
      const games = this.catalog.match(candidates, additions);
      return candidates.map((candidate) => {
         const game = games.find((item) => item.id === candidate.id);
         return game ? { ...candidate, gameId: game.gameId, gameName: game.gameName } : candidate;
      });
   }
   async capturableApplications(): Promise<GameCandidate[]> {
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
         // Discovery gets its own process so it never queues behind capture startup or audio commands.
         const asked = this.process;
         const cooling = this.listingFailure?.process === asked && Date.now() - this.listingFailure.at < RECORDER_LISTING_RETRY_MS;
         if (asked && this.recorderIdle() && !cooling) {
            try {
               const items = await this.candidates(RECORDER_LISTING_TIMEOUT_MS);
               if (this.process === asked) return items;
            } catch {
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
            const parsed = parseRecorderLine(stdout.trim());
            if (parsed.kind === "event" && parsed.event.event === "candidates") return parsed.event.windows;
            throw new Error(parsed.kind === "invalid" ? parsed.problem : "no candidate listing");
         } catch {
            throw new Error("Couldn't list open apps. Try again in a moment.");
         }
      }
      await this.initialize();
      return this.candidates();
   }
   private listingFailure: { process: ChildProcessWithoutNullStreams; at: number } | null = null;
   private metersWanted = false;
   private metersSent: boolean | null = null;
   setMeters(shown: boolean): void {
      this.metersWanted = shown;
      this.sendMeters();
   }
   private nvidiaAudio = false;
   private filterMeters: string[] = [];
   private filterMetersSent: string | null = null;
   setFilterMeters(filters: string[]): void {
      this.filterMeters = filters;
      this.sendFilterMeters();
   }
   private sendFilterMeters(): void {
      const key = JSON.stringify(this.filterMeters);
      if (!this.process?.stdin.writable || this.readyResolve || this.filterMetersSent === key) return;
      this.filterMetersSent = key;
      this.send({ action: "filter-meters", filters: this.filterMeters });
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
   setPreview(shown: boolean, target: PreviewTarget | null = null): void {
      this.previewWanted = shown;
      this.previewTarget = target;
      this.sendPreview();
      this.releaseUnseenPortal();
   }
   private releaseUnseenPortal(): void {
      if (this.portalRelease) clearTimeout(this.portalRelease);
      this.portalRelease = null;
      const shown = this.previewTarget?.sourceId === (this.portalHeld === "app" ? portalWindowId : portalScreenId);
      if ((this.previewWanted && shown) || !this.portalHeld) return;
      this.portalRelease = setTimeout(() => {
         this.portalRelease = null;
         if (!this.portalHeld || this.busy) return;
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
      this.send({ action: "preview", shown: wanted, ...(target && this.previewTarget ? { target: this.previewTarget } : {}) });
   }
   async screens(): Promise<NativeScreen[]> {
      await this.initialize();
      this.screensPending ??= this.query({ action: "screens" }, "screens", 3000, "Finding screens took too long. Refresh the source list.")
         .then((reply) => reply?.screens ?? [])
         .finally(() => {
            this.screensPending = null;
         });
      return this.screensPending;
   }
   portalPicks(): PortalPicks {
      const capturing = this.capturing && !this.current.portalPicking ? this.current.sourceId : undefined;
      const state = (kind: PortalKind, id: string, token: PortalToken | undefined): PickerState =>
         this.portalHeld === kind || capturing === id ? "shared" : !token?.read() ? "choose" : this.lostTokens.has(token.read()) ? "lost" : "remembered";
      return {
         ...(this.portalSize && this.portalHeld ? { size: this.portalSize } : {}),
         screen: state("screen", portalScreenId, this.options.portalToken),
         app: state("app", portalWindowId, this.options.portalWindowToken),
      };
   }
   private recorderIdle(): boolean {
      return !!this.process?.stdin.writable && !!this.ready && !this.readyResolve && this.commands.size === 0;
   }
   async applicationCandidates(): Promise<GameCandidate[]> {
      if (!this.current.supported) return [];
      return (await this.capturableApplications()).filter((candidate) => candidate.pid !== process.pid);
   }
   private candidates(timeoutMs = 3000): Promise<GameCandidate[]> {
      if (this.candidatesPending) return this.candidatesPending;
      const pending = this.query({ action: "candidates" }, "candidates", timeoutMs, "Finding open apps took too long. Refresh the source list.")
         .then((reply) => reply?.windows ?? [])
         .finally(() => {
            this.candidatesPending = null;
         });
      this.candidatesPending = pending;
      return pending;
   }
   private async autoConfiguration(preferences: Preferences, sources: CaptureSource[]): Promise<SourceConfiguration> {
      await this.catalog.load();
      void this.catalog.refresh();
      const candidates = await this.applicationCandidates();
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
         const screen = captureSourceFor(sources, {
            sourceKind: "screen",
            sourceId: preferences.sourceId,
            sourceApplicationId: "",
            sourceScreen: preferences.sourceScreen,
         });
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
      if (this.autoBusy || !this.capturing) return;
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
      this.chosenApp = pid && preferences.sourceApplicationId ? { preferences, pid } : null;
   }
   private awaitClosedApp(): void {
      if (!this.chosenApp || this.waitingApp || this.current.state !== "waiting") return;
      try {
         process.kill(this.chosenApp.pid, 0);
      } catch (error) {
         if ((error as NodeJS.ErrnoException).code === "ESRCH") this.waitingApp = this.chosenApp.preferences;
      }
   }
   private async followApplication(): Promise<void> {
      const preferences = this.waitingApp;
      if (this.autoBusy || !preferences || !preferences.sourceApplicationId || !this.capturing) return;
      const generation = this.autoGeneration;
      this.autoBusy = true;
      try {
         const candidates = await this.identifyGames(await this.applicationCandidates());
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
         if (generation !== this.autoGeneration || configuration.resolvedKind === "waiting") return;
         this.fastStatusUntil = Date.now() + 8000;
         await this.command({ action: "source", ...configuration });
         if (generation === this.autoGeneration) {
            this.waitingApp = null;
            this.chooseApp({ ...preferences, sourceId: found.id }, [{ ...source, processId: found.pid }]);
            this.autoKey = this.configurationKey(configuration);
         }
      } catch (error) {
         this.options.onWarning?.(`Waiting for ${preferences.sourceApplicationName || "the app"}: ${errorText(error)}`);
      } finally {
         this.autoBusy = false;
      }
   }
   private async attachPendingAudio(): Promise<void> {
      if (this.attachingAudio || !this.pendingAudio.length || process.platform !== "win32" || !this.capturing) return;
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
               if (refused?.target === target) continue;
               this.options.onWarning?.(`${source.name} opened, but its audio couldn't be added: ${errorText(error)}`);
            }
         }
         this.missingAudio = missingAudioIssues(this.pendingAudio, true);
      } catch {
      } finally {
         this.attachingAudio = false;
      }
   }
   private configurationKey(configuration: SourceConfiguration): string {
      return `${configuration.resolvedKind}:${configuration.sourceId}:${configuration.pid ?? ""}`;
   }
   private forgetPendingAudio(): void {
      this.missingAudio = {};
      this.pendingAudio = [];
      this.refusedAudio.clear();
   }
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
   // A timer that throws would crash the app, so a closed pipe skips this poll.
   private poll(): void {
      if (this.process?.stdin.writable) this.send({ action: "status" });
   }
   private send(value: RecorderCommand & { id?: string }): void {
      if (!this.process?.stdin.writable) throw new Error("Capture isn't running. Start capturing and try again.");
      this.process.stdin.write(`${JSON.stringify(value)}\n`);
   }
   private rejectCommands(): void {
      for (const command of this.commands.values()) {
         clearTimeout(command.timeout);
         if (command.expects) command.resolve(undefined);
         else command.reject(this.expectedExit ? new CaptureClosed("Capture closed before this finished.") : new Error("Capture stopped unexpectedly."));
      }
      this.commands.clear();
   }
   private command(value: RecorderCommand, onNotAccepted: () => void = () => undefined): Promise<void> {
      return this.request(value, { onNotAccepted }).then(() => undefined);
   }
   // Listings are answered by their own event before the command's response, and a slow one is not a hung recorder.
   private async query<Name extends RecorderEventName>(
      value: RecorderCommand,
      expects: Name,
      timeoutMs: number,
      timeoutMessage?: string
   ): Promise<RecorderEventOf<Name> | undefined> {
      const reply = await this.request(value, { expects, timeoutMs, ...(timeoutMessage ? { timeoutMessage } : {}) });
      return reply?.event === expects ? (reply as RecorderEventOf<Name>) : undefined;
   }
   private request(
      value: RecorderCommand,
      options: { expects?: RecorderEventName; timeoutMs?: number; timeoutMessage?: string; onNotAccepted?: () => void }
   ): Promise<RecorderEvent | undefined> {
      const id = randomUUID();
      const onNotAccepted = options.onNotAccepted ?? (() => undefined);
      return new Promise((resolve, reject) => {
         const timeout = setTimeout(() => {
            this.commands.delete(id);
            if (options.expects) {
               if (options.timeoutMessage) reject(new CaptureTimeout(options.timeoutMessage));
               else resolve(undefined);
               return;
            }
            reject(new CaptureTimeout("Capture didn't respond in time."));
            // A slow save may still finish, but any other command timing out means the recorder hung and has to be replaced.
            if (value.action !== "save") this.process?.kill();
         }, options.timeoutMs ?? 20_000);
         this.commands.set(id, { resolve, reject, timeout, onNotAccepted, ...(options.expects ? { expects: options.expects } : {}) });
         try {
            const portal =
               value.action === "start" || value.action === "source"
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
   private preparing: Promise<boolean> | null = null;
   private async initialize(): Promise<void> {
      if (this.ready) return this.ready;
      let executable = this.executable;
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
         if (this.ready) return this.ready;
      }
      this.expectedExit = false;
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
         if (!this.expectedExit) this.error("Capture stopped unexpectedly.");
      });
      createInterface({ input: child.stdout }).on("line", (line: string) => {
         const parsed = parseRecorderLine(line);
         if (parsed.kind === "output") this.options.onOutput?.(`${line}\n`);
         if (parsed.kind === "invalid" && !this.invalidEvents.has(parsed.problem)) {
            this.invalidEvents.add(parsed.problem);
            this.options.onWarning?.(parsed.problem);
         }
         if (parsed.kind !== "event") return;
         try {
            this.message(parsed.event);
         } catch {
            this.error("Capture stopped unexpectedly.");
         }
      });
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
      // Failed launches emit close without exit, and close follows drained stdout so buffered saves are handled first.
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
            this.endPortalChoice();
            this.portalHeld = null;
            this.windows = [];
            this.fullscreen = false;
            this.monitorKey = "";
            this.monitorGeneration++;
            const unexpected = !this.expectedExit && (this.current.state !== "stopped" || this.requests.size > 0);
            const message = unexpected
               ? this.current.state === "error" && this.current.message
                  ? this.current.message
                  : `Capture stopped unexpectedly.${code ? ` The recorder exited with code ${code}.` : ""}${this.unfinishedSaves()}`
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
      let tick = 0;
      this.silentTicks = 0;
      this.timer = setInterval(() => {
         if (this.silent()) {
            this.capturingFailed(`Capture stopped responding. Start it again to keep clipping.${this.unfinishedSaves()}`);
            if (this.timer) clearInterval(this.timer);
            child.kill();
            return;
         }
         const due = new Set(pollDue(tick++, this.pollState()));
         if (due.has("status")) this.poll();
         if (due.has("followGame")) void this.followGame();
         if (due.has("pendingAudio")) void this.attachPendingAudio();
         if (due.has("desktopGame")) this.options.onDesktopGameTick?.();
      }, POLL_TICK_MS);
   }
   private unfinishedSaves(): string {
      if (!this.requests.size) return "";
      return this.requests.size === 1 ? " The clip that was saving may be lost or cut short." : " The clips that were saving may be lost or cut short.";
   }
   private silent(): boolean {
      if (!this.capturing && !this.requests.size) {
         this.silentTicks = 0;
         return false;
      }
      return ++this.silentTicks * POLL_TICK_MS > (this.requests.size ? RECORDER_SILENCE_MS.saving : RECORDER_SILENCE_MS.capturing);
   }
   private capturingFailed(message: string): void {
      this.forgetPendingAudio();
      this.update({ state: "error", message });
      this.error(message);
   }
   private pollState(): PollState {
      return {
         background: this.background,
         fastStatus: Date.now() < this.fastStatusUntil || (this.current.state === "waiting" && this.current.sourceKind === "screen"),
         capturing: this.capturing,
         following: !!this.autoPreferences || !!this.waitingApp,
         searching: (!!this.autoPreferences && (this.current.state === "waiting" || !!this.autoFailure)) || !!this.waitingApp,
         pendingAudio: this.pendingAudio.length > 0,
         fillShown: this.capturing && this.options.fillShown?.(this.current.availableSeconds) === true,
      };
   }
   private settle(value: RecorderEventOf<"response"> | RecorderEventOf<"error">): boolean {
      const command = value.id ? this.commands.get(value.id) : undefined;
      if (!command || !value.id) return false;
      clearTimeout(command.timeout);
      this.commands.delete(value.id);
      if (value.event === "response") command.resolve(command.reply);
      else {
         command.onNotAccepted();
         command.reject(new Error(value.message || "Capture action failed"));
      }
      return true;
   }
   private answer(value: RecorderEvent): void {
      for (const command of this.commands.values())
         if (command.expects === value.event && !command.reply) {
            command.reply = value;
            return;
         }
   }
   private message(value: RecorderEvent): void {
      switch (value.event) {
         case "response":
            this.settle(value);
            return;
         case "error":
            // A rejected command, such as monitor setup or a source switch, must not turn a healthy recording into an error.
            if (this.settle(value)) return;
            if (!value.requestId && (value.action === "status" || value.id)) {
               if (value.action === "status") this.silentTicks = 0;
               const warning = `${value.action || "command"}: ${value.message || "failed"}`;
               if (warning !== this.pollWarning) this.options.onWarning?.(warning);
               this.pollWarning = warning;
               return;
            }
            if (value.earlier) {
               this.error(`The part from before the window changed size wasn't saved. ${value.message}`, "saved-clip");
               return;
            }
            if (value.requestId) {
               this.requests.delete(value.requestId);
               this.requestArtwork.delete(value.requestId);
            } else if (this.current.state === "starting") this.update({ state: "error", startedAt: null, message: value.message || "Capture couldn't start" });
            this.update({ pendingSaves: this.requests.size });
            this.error(value.message || "Capture failed", value.requestId ? "save" : "capture");
            return;
         case "screens":
         case "candidates":
         case "windows":
         case "audio-devices":
            this.answer(value);
            return;
         case "ready":
            this.onReady(value);
            return;
         case "portal-choice":
            this.portalChosen(value);
            return;
         case "audio-levels":
            this.audioLevels(value);
            return;
         case "filter-levels":
            if (this.filterMeters.includes(value.filter)) this.options.onFilterLevels?.(value.filter, value.peak, value.rms, value.window);
            return;
         case "recording":
            this.update({
               state: "recording",
               startedAt: Date.now(),
               availableSeconds: 0,
               message: "",
               supported: true,
               ...nothingReported,
            });
            return;
         case "stopped":
            this.forgetPendingAudio();
            this.update({
               state: "stopped",
               startedAt: null,
               availableSeconds: 0,
               message: "",
               ...nothingReported,
            });
            return;
         case "fatal":
            this.capturingFailed(value.message || "Capture stopped unexpectedly");
            return;
         case "audio-monitor":
            this.options.onAudioMonitorError?.(value.monitorMessage, value.listeningMessage);
            this.updateAudioIssues(value.audioIssues);
            return;
         case "status":
            this.statusReport(value);
            return;
         case "saved":
            this.landSaved(value);
            return;
         case "saving":
            return;
      }
   }
   private onReady(value: RecorderEventOf<"ready">): void {
      this.audioMonitor = value.audioMonitor;
      this.audioListen = value.audioListen;
      this.current.supported = true;
      this.encoders = value.encoders;
      this.captureBackend = value.captureBackend;
      this.applicationBackend = this.captureBackend ? value.applicationBackend : undefined;
      this.sourceKinds = value.sourceKinds ?? (this.captureBackend ? ["screen"] : ["screen", "app", "auto"]);
      this.portalWindows = this.captureBackend === "wayland-portal" && value.portalWindows === true;
      if (this.captureBackend && !this.applicationBackend)
         this.sourceKinds = this.sourceKinds.filter((kind) => kind === "screen" || (kind === "app" && this.portalWindows));
      this.portalPicker = value.portalPicker === true;
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      this.nativePreview = value.preview === true;
      this.nvidiaAudio = value.nvidiaAudio === true;
      this.metersSent = null;
      this.sendMeters();
      this.filterMetersSent = null;
      this.sendFilterMeters();
      this.previewSent = false;
      this.previewTargetSent = "";
      this.sendPreview();
   }
   private portalChosen(value: RecorderEventOf<"portal-choice">): void {
      const kind: PortalKind = value.window ? "app" : "screen";
      this.portalHeld = value.chosen ? kind : null;
      this.portalSize = value.chosen && value.width && value.height ? { width: value.width, height: value.height } : null;
      if (value.chosen && value.portalRestoreToken) this.portalTokenOf(kind)?.write(value.portalRestoreToken);
      if (value.chosen && kind === "screen") this.options.portalLayout?.write(this.options.screenLayout?.() ?? "");
      this.releaseUnseenPortal();
      const choice = this.portalChoice;
      this.portalChoice = null;
      choice?.resolve(value.chosen && choice.kind === kind);
      this.options.onPortalPicks?.();
   }
   private audioLevels(value: RecorderEventOf<"audio-levels">): void {
      const idle = !this.busy;
      if (idle) {
         const now = Date.now();
         const capture = value.additional?.["monitor-capture"];
         const microphone = value.additional?.["monitor-microphone"];
         if (capture !== undefined) {
            this.monitorLevels.capture = capture;
            this.monitorHeardAt.capture = now;
         }
         if (microphone !== undefined) {
            this.monitorLevels.microphone = microphone;
            this.monitorHeardAt.microphone = now;
         }
         if (now - this.monitorHeardAt.capture > 250) this.monitorLevels.capture = 0;
         if (now - this.monitorHeardAt.microphone > 250) this.monitorLevels.microphone = 0;
      }
      this.options.onAudioLevels?.({
         capture: idle ? this.monitorLevels.capture : (value.capture ?? 0),
         microphone: idle ? this.monitorLevels.microphone : (value.microphone ?? 0),
         ...(value.additional ? { additional: value.additional } : {}),
      });
   }
   private statusReport(value: RecorderEventOf<"status">): void {
      this.pollWarning = "";
      this.silentTicks = 0;
      // A forgotten choice's token can still arrive from a status sent before the switch.
      const token = value.portalRestoreToken;
      const store = this.portalTokenOf(value.portalWindow ? "app" : "screen");
      if (token && token !== this.forgottenPortalToken && token !== store?.read()) store?.write(token);
      this.options.onAudioMonitorError?.(value.monitorMessage, value.listeningMessage);
      this.fullscreen = value.fullscreen;
      this.update({
         foregroundFullscreen: this.fullscreen,
         ...(value.active && this.current.state !== "error"
            ? {
                 state: value.waiting ? ("waiting" as const) : ("recording" as const),
                 message: value.waiting
                    ? (value.message && (this.autoPreferences || value.message !== "Waiting for game") ? value.message : "") ||
                      this.autoFailure ||
                      (this.autoPreferences ? "Waiting for game" : value.sourceKind === "screen" ? "Waiting for the screen" : "Waiting for the app")
                    : this.autoFailure
                      ? `Capturing current source. ${this.autoFailure}`
                      : value.sourceKind === "screen" && this.autoPreferences
                        ? "Capturing screen fallback"
                        : "",
              }
            : {}),
         availableSeconds: value.availableSeconds,
         pendingSaves: this.requests.size,
         sourceId: value.sourceId,
         sourceName: value.source,
         sourceKind: value.sourceKind,
         audioWarning: value.audioWarning,
         audioIssues: this.trackIssues(value.audioIssues),
         historyWarning: value.historyWarning,
         bufferedSourceName: value.bufferedSource,
         bufferedSourceId: value.bufferedSourceId,
         bufferedSourceKind: value.bufferedSourceKind,
         portalPicking: value.portalPicking === true,
         desktopCovered: value.desktopCovered === true,
      });
      this.awaitClosedApp();
   }
   private landSaved(value: RecorderEventOf<"saved">): void {
      const artwork = this.requestArtwork.get(value.requestId);
      const requested = this.requests.get(value.requestId);
      if (!value.earlier) this.written.add(value.requestId);
      const landed = this.landing.then(async () => {
         await this.options.onSaved(value.path, value.source || this.source, value.requestId, {
            previousFootage: value.previousFootage,
            secondsSinceCapture: value.secondsSinceCapture,
            gapSeconds: value.gapSeconds,
            ...(value.earlier && requested ? { earlierPartOf: requested } : {}),
            ...(artwork && (!value.sourceId || value.sourceId === artwork.sourceId) ? { application: artwork.application } : {}),
         });
      });
      this.landing = landed.catch(() => undefined);
      void landed
         .catch((error: unknown) => this.error(error instanceof Error ? error.message : "Couldn't add the saved clip to the library", "saved-clip"))
         .finally(() => {
            if (value.earlier) return;
            this.requests.delete(value.requestId);
            this.written.delete(value.requestId);
            this.requestArtwork.delete(value.requestId);
            this.update({ pendingSaves: this.requests.size });
         });
   }
   private async refreshWindows(): Promise<void> {
      const reply = await this.query({ action: "windows" }, "windows", 2000).catch(() => undefined);
      if (reply) this.windows = reply.windows;
   }
   private async configuration(preferences: Preferences, sources: CaptureSource[]): Promise<SourceConfiguration> {
      this.sourceAudioId = preferences.audioSources.find((source) => source.kind === "source")?.id ?? null;
      if (!this.sourceKinds.includes(preferences.sourceKind)) throw new Error("This desktop can only share whole screens. Choose Screen instead.");
      if (preferences.sourceKind === "auto") return this.autoConfiguration(preferences, sources);
      const selected = captureSourceFor(sources, preferences);
      // A choice saved without its app cannot be found again, so capture waits for the user to pick it.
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
      const window = this.windows.find((w) => w.value.split(":")[0] === selected.name || w.name.endsWith(`: ${selected.name}`));
      if (preferences.sourceKind === "app" && !selected.id.startsWith("window:") && selected.id !== portalWindowId)
         throw new Error("This app can't be captured on its own. Choose Screen instead.");
      return {
         ...nativeAudioPreferences(preferences),
         // The recorder needs the resolved id, or a Wayland session cannot tell it means the portal picker.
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
      if (this.current.state === "starting") throw new Error("Capture is still starting. Try listening again in a moment.");
      await this.initialize();
      if (!this.audioListen) throw new Error("Listening isn't available right now. Restart AcroClip and try again.");
      await this.command({
         action: "listen-audio",
         source: !this.capturing && ["capture", "microphone"].includes(source) ? `monitor-${source}` : source,
         deviceId,
      });
   }
   async monitorAudio(preferences: Preferences | null): Promise<string[]> {
      const generation = ++this.monitorGeneration;
      try {
         if (!this.current.supported || this.busy) return [];
         if (!preferences) {
            this.forgetMonitor();
            if (this.process && this.audioMonitor) await this.command({ action: "monitor-audio", enabled: false });
            return [];
         }
         this.sourceAudioId = preferences.audioSources.find((source) => source.kind === "source")?.id ?? null;
         const audio = nativeAudioPreferences(preferences);
         await this.initialize();
         if (!this.audioMonitor) throw new Error("Audio levels aren't available right now. Restart AcroClip and try again.");
         const candidates = await this.applicationCandidates();
         const sources: MonitorSource[] = resolveAudioSources(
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
         const live = new Set(["volume", "muted", "filters", ...(process.platform === "win32" ? ["sourceId"] : [])]);
         const sent = JSON.stringify(sources);
         const key = JSON.stringify(sources.map((source) => Object.fromEntries(Object.entries(source).filter(([key]) => !live.has(key)))));
         if (this.busy) return [];
         if (generation !== this.monitorGeneration) return [];
         if (key !== this.monitorKey) {
            this.forgetMonitor();
            await this.command({ action: "monitor-audio", enabled: true, audioSources: sources, applicationPid: process.pid });
            if (generation !== this.monitorGeneration) return [];
            this.monitorKey = key;
            this.monitorSent = sent;
         } else if (sent !== this.monitorSent) {
            for (const source of sources)
               await this.command({
                  action: "audio",
                  source: source.id,
                  volume: source.volume,
                  muted: source.muted,
                  filters: source.filters ?? [],
               });
            this.monitorSent = sent;
         }
         return sources.map((source) => source.id.replace("monitor-", ""));
      } catch (error) {
         if (generation === this.monitorGeneration && !this.busy) {
            this.forgetMonitor();
            if (this.process && this.audioMonitor) await this.command({ action: "monitor-audio", enabled: false }).catch(() => undefined);
         }
         throw error;
      }
   }
   private follow(preferences: Preferences, sources: CaptureSource[], configuration: SourceConfiguration): void {
      this.autoPreferences = preferences.sourceKind === "auto" ? preferences : null;
      this.waitingApp = configuration.resolvedKind === "waiting" && preferences.sourceKind === "app" && preferences.sourceApplicationId ? preferences : null;
      this.autoSources = sources;
      this.autoKey = this.configurationKey(configuration);
      this.chooseApp(preferences, sources);
   }
   private forgetMonitor(): void {
      this.monitorKey = "";
      this.monitorLevels = { capture: 0, microphone: 0 };
   }
   async start(preferences: Preferences, sources: CaptureSource[] = []): Promise<void> {
      this.endPortalChoice();
      this.autoFailure = "";
      this.forgetPendingAudio();
      this.monitorGeneration++;
      this.forgetMonitor();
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
         this.follow(preferences, sources, configuration);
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
      if (!Number.isFinite(value.volume) || value.volume < 0 || value.volume > 1) throw new Error("Audio volume must be between 0 and 100 percent");
      if (this.process) await this.command({ action: "audio", ...value });
   }
   private endPortalChoice(): void {
      this.portalChoice?.resolve(false);
      this.portalChoice = null;
   }
   private portalTokenOf(kind: PortalKind): PortalToken | undefined {
      return kind === "app" ? this.options.portalWindowToken : this.options.portalToken;
   }
   async choosePortal(kind: PortalKind, preferences: Preferences, sources: CaptureSource[], reuse = false): Promise<boolean> {
      await this.initialize();
      const id = kind === "app" ? portalWindowId : portalScreenId;
      this.forgottenPortalToken = this.portalTokenOf(kind)?.read() ?? "";
      if (this.capturing) {
         const uses = this.current.sourceId === id;
         await this.portalTokenOf(kind)?.clear();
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
      this.endPortalChoice();
      const answer = new Promise<boolean>((resolve) => (this.portalChoice = { kind, resolve }));
      this.portalHeld = null;
      try {
         await this.command({ action: "portal-choose", window: kind === "app", ...(restoreToken ? { restoreToken } : {}), ...(silent ? { silent } : {}) });
      } catch (error) {
         this.endPortalChoice();
         throw error;
      }
      if (this.busy) this.endPortalChoice();
      this.fastStatusUntil = Date.now() + 10 * 60_000;
      const chosen = await answer;
      this.fastStatusUntil = Date.now() + 2000;
      return chosen;
   }
   // A desktop that cannot restore the screen opens its picker unasked, so this only tries while the same screens stay connected.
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
      if (this.busy) throw new Error("Stop capturing first.");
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
         this.follow(preferences, sources, configuration);
      }
   }
   get pendingSavePaths(): readonly string[] {
      return [...this.requests.values()];
   }
   /** Whether the recorder still has a clip to write, unlike `pendingSaves`, which also counts clips the library hasn't listed yet. */
   get writingClip(): boolean {
      return [...this.requests.keys()].some((id) => !this.written.has(id));
   }
   async save(
      file?: string,
      requestedAt = Date.now(),
      application?: ApplicationArtwork,
      seconds?: number,
      details: Pick<ClipTag, "mode" | "screen" | "trigger" | "session"> = {},
      requestAgeMs = 0
   ): Promise<void> {
      if (!this.capturing) throw new Error("Start capturing before saving a clip");
      if (!file) throw new Error("A destination path is required for the clip");
      const requestId = randomUUID();
      this.requests.set(requestId, file);
      const sourceId = this.current.bufferedSourceId || this.current.sourceId || "";
      if (application) this.requestArtwork.set(requestId, { application, sourceId });
      this.update({ pendingSaves: this.requests.size });
      const tag = {
         version: 1,
         savedAt: Math.round(requestedAt),
         ...(application ? { application: { id: application.id, ...(application.name ? { name: application.name } : {}) } } : {}),
         ...details,
         sourceId,
      } satisfies ClipTag & { sourceId: string };
      const command: RecorderCommand = {
         action: "save",
         path: file,
         requestId,
         // The wall clock now, less the measured wait, so a clock set during that wait can't move the end of the clip.
         requestedAt: Date.now() - Math.round(requestAgeMs),
         requestAgeMs: Math.round(requestAgeMs),
         tag: JSON.stringify(tag),
         ...(seconds ? { seconds } : {}),
      };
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
         const discarded = this.pendingSavePaths.map(savingPath);
         child.kill();
         await exited;
         // The muxer still closes its file, which would otherwise come back as an interrupted save.
         await Promise.all(discarded.map((path) => rm(path, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)));
         return;
      }
      if (!child.pid || child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) {
         await exited;
         return;
      }
      if (this.requests.size) this.send({ action: "stop" });
      while (this.requests.size && this.process) await new Promise<void>((resolve) => setTimeout(resolve, 100));
      if (this.process) {
         this.expectedExit = true;
         this.send({ action: "exit" });
      }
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
