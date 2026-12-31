import type { AudioFilter } from "./audio-filters";
import type { SourceTrack } from "./source-tracks";
import type { ShortcutBindings } from "./shortcuts";
import type { ViewEvent } from "./stats-log";
import type { SaveTrigger } from "./stats";
import type { StatsSummary } from "./stats-summary";
import type { RendererError } from "./diagnostics";
import type { HistoryParts, PreferenceResetParts, ResetPart } from "./maintenance";
export type SourceKind = "screen" | "app" | "auto";
export interface ApplicationArtwork {
   id: string;
   icon: string;
   name?: string;
   previousIds?: string[];
}
export interface CaptureSource {
   applicationName?: string;
   gameName?: string;
   applicationId?: string;
   previousApplicationIds?: string[];
   appIcon?: string;
   id: string;
   name: string;
   kind: "screen" | "app";
   thumbnail: string;
   pixelSize?: { width: number; height: number };
   processId?: number;
   displayId?: string;
   bounds?: { x: number; y: number; width: number; height: number };
   picker?: "choose" | "remembered" | "lost" | "shared";
}
export interface GameCandidate {
   id: string;
   name: string;
   executable: string;
   pid: number;
   pixelSize?: { width: number; height: number };
   foreground: boolean;
   fullscreen: boolean;
   monitor?: { left: number; top: number; right: number; bottom: number } | null;
   arguments?: string;
   runtime?: "wine";
   runtimeExecutable?: string;
   gameId?: string;
   gameName?: string;
   applicationName?: string;
   desktopId?: string;
   appIcon?: string;
}
export interface GameCatalogSnapshot {
   source: "saved" | "built-in";
   entries: Array<{ id: string; name: string; executables: string[] }>;
}
export interface CustomGame {
   name: string;
   executable: string;
}
export interface RecordingCapabilities {
   supported: boolean;
   hardwareEncoders: string[];
   recommended: "low" | "standard";
   message: string;
   captureBackend?: "wayland-direct" | "wayland-portal";
   applicationBackend?: "wayland" | "xwayland";
   sourceKinds?: SourceKind[];
   portalPicker?: boolean;
   portalWindows?: boolean;
   // Wayland sessions use these preview frames in place of a second screen share.
   nativePreview?: boolean;
   memoryBytes?: number;
   // Windows only: whether NVIDIA's Audio Effects runtime is installed.
   nvidiaAudio?: boolean;
}
export interface PreviewFrame {
   width: number;
   height: number;
   pixels: Uint8Array<ArrayBuffer>;
}
export interface AdditionalAudioSource {
   id: string;
   name: string;
   kind: "source" | "application" | "input" | "output";
   deviceId: string;
   sourceId: string;
   executable: string;
   enabled: boolean;
   volume: number;
   muted: boolean;
   includeInMaster: boolean;
   // Applied in order, before the fader; changes apply without restarting capture.
   filters: AudioFilter[];
}
type AudioPreview = Partial<Pick<AdditionalAudioSource, "volume" | "muted" | "filters">>;
export interface AudioLevels {
   capture: number;
   microphone: number;
   additional?: Record<string, number>;
}
export type OverlapClips = "keep" | "trim" | "merge";
export type DiscordPresenceLevel = "off" | "minimal" | "full";
export interface Preferences {
   shortcuts: ShortcutBindings;
   collection: string;
   clipSeconds: number;
   shortcut: string;
   extraClips: { seconds: number; shortcut: string }[];
   recordingPresetVersion: 1;
   recordingSizeVersion: 2;
   resolutionLimit: number;
   quality: "low" | "standard" | "high" | "custom";
   customWidth: number;
   customHeight: number;
   customFPS: number;
   customCQ: number;
   allowSoftwareEncoder: boolean;
   systemPicker: boolean;
   replayMemoryMB: number;
   sourceKind: SourceKind;
   sourceId: string;
   // `sourceId` names one window, which is gone after an app restart, so capture finds the app's current window by this.
   sourceApplicationId: string;
   sourceApplicationName: string;
   // Where the saved screen sits on the desktop, because a numbered `sourceId` can name another screen after a restart.
   sourceScreen: string;
   microphone: boolean;
   microphoneDevice: string;
   captureAudio: boolean;
   captureVolume: number;
   captureMuted: boolean;
   microphoneVolume: number;
   microphoneMuted: boolean;
   desktopFallback: boolean;
   customGames: CustomGame[];
   audioSourcesVersion: 2;
   audioSources: AdditionalAudioSource[];
   shareSizeMB: number;
   /** Days before untrimmed recordings and unused shareables are removed. Null keeps them. */
   cleanupDays: number | null;
   autoShare: boolean;
   startWithOS: boolean;
   startInTray: boolean;
   autoRecord: boolean;
   discordPresence: DiscordPresenceLevel;
   notificationCaptureBanner: boolean;
   notificationCaptureSound: boolean;
   notificationSaveBanner: boolean;
   notificationSaveSound: boolean;
   notificationSourceBanner: boolean;
   notificationErrorBanner: true;
   notificationErrorSound: boolean;
   overlapClips: OverlapClips;
   folderLayout: "flat" | "application";
   filenamePreset: "source-date" | "date-source" | "replay" | "compact" | "custom";
   filenameTemplate: string;
   setupComplete: boolean;
}
export interface AudioTrack {
   index: number;
   title: string;
   codec: string;
}
export interface Shareable {
   id: string;
   path: string;
   relativePath: string;
   size: number;
   targetMB: number;
   createdAt: number;
   /** The part of the recording it shows, when it isn't the whole clip. */
   part?: { start: number; end: number; without?: { index: number; title: string }[] | undefined };
}
export interface Clip {
   applicationId?: string;
   id: string;
   originalMissing?: boolean;
   availability?: "unverified" | "unreadable";
   path: string;
   relativePath: string;
   name: string;
   source: string;
   size: number;
   duration: number;
   width: number;
   height: number;
   frameRate?: number;
   createdAt: number;
   thumbnail: string;
   /** Seconds into the clip of the frame picked as its thumbnail. */
   cover?: number;
   /** Anything the user wrote about it. */
   notes?: string;
   playbackUrl: string;
   tracks: AudioTrack[];
   categories: string[];
   shareables: Shareable[];
   mergedFrom?: number;
   watched?: boolean;
   /** Copied or dragged out of the app at least once. */
   shared?: boolean;
   capture?: CaptureDetails;
   untrimmed?: UntrimmedClip;
}
/** The full recording a trimmed clip came from, kept so the trim can be widened or undone. Times are in its timeline. */
interface UntrimmedClip {
   path: string;
   duration: number;
   start: number;
   end: number;
   /** The recording's tracks and the sources left out of the clip, when it doesn't have them all. */
   sound?: { tracks: AudioTrack[]; off: number[] };
}
export interface TrimResult {
   clipId: string;
   /** The trim brought the clip back to its full recording. */
   restored: boolean;
   /** Seconds kept beyond the chosen range, when the cuts had to move out to keyframes. */
   extended: number;
   /** Where the result begins in the recording the trim was made on, in seconds. */
   start: number;
}
/** How a clip was captured: from the tag in its file, or a guess for AcroClip's clips saved before tags held it. */
export interface CaptureDetails {
   mode: SourceKind;
   /** The monitor the footage showed, such as "Screen 2". */
   screen?: string;
   trigger?: SaveTrigger;
   /** The recording session it was saved in, named by when that started. */
   session?: number;
}
export interface Category {
   icon?: string | undefined;
   id: string;
   name: string;
   color: string;
}
export interface Job {
   id: string;
   clipId: string;
   kind: "shareable" | "save" | "trim";
   /** A shareable job that brings existing shareables up to a new trim. */
   update?: boolean;
   /** Started by AcroClip rather than by the person, so buttons don't show it. */
   automatic?: boolean;
   state: "queued" | "running" | "complete" | "failed" | "cancelled";
   progress: number;
   message: string;
   /** What activity chips show while the job runs, such as "Creating shareable". */
   label: string;
   /** What they show once it completes, such as "Shareable created". */
   outcome: string;
}
export interface RecorderState {
   state: "stopped" | "starting" | "recording" | "waiting" | "error";
   startedAt: number | null;
   availableSeconds: number;
   startingDetail?: string;
   restarting?: "capture" | "source";
   message: string;
   backend: string;
   supported: boolean;
   pendingSaves: number;
   sourceId?: string;
   sourceName?: string;
   sourceKind?: "screen" | "app" | "waiting";
   audioWarning?: string;
   audioIssues?: Record<string, string>;
   historyWarning?: string;
   bufferedSourceName?: string;
   bufferedSourceId?: string;
   bufferedSourceKind?: "screen" | "app";
   foregroundFullscreen?: boolean;
   desktopCovered?: boolean;
   portalPicking?: boolean;
}
export interface AvailableUpdate {
   version: string;
   name: string;
   url: string;
   mode: "automatic" | "download" | "releases";
}
export interface UpdateStatus {
   phase: "downloading" | "ready" | "downloaded" | "error";
   version: string;
   percent: number | null;
   message?: string;
   path?: string;
}
export interface UpdateState {
   state: "idle" | "checking" | "available" | "downloading" | "ready" | "downloaded" | "installing" | "error";
   version: string;
   progress: number;
   message: string;
   mode?: AvailableUpdate["mode"];
   url?: string;
   path?: string;
   indeterminate?: boolean;
}
export interface SavingClip {
   id: string;
   requestedAt: number;
   name: string;
   icon?: string;
   thumbnail?: string;
   path?: string;
   /** The clip, or the save before it, that this one is expected to extend. */
   extends?: string;
}
/** What the menu over a game shows: the clips of the latest session, newest first. */
export interface OverlayView {
   /** Off while the menu is loaded ahead of its key. */
   open: boolean;
   capturing: boolean;
   clips: Clip[];
   saving: SavingClip[];
   /** Clips that are being merged away, each with the clip that takes its place. */
   merging: Record<string, string>;
   categories: Category[];
   shareSizeMB: number;
   saveShortcut: string;
   platform: string;
}
export interface AppState {
   storageWarning?: string;
   windowVisible: boolean;
   background: boolean;
   preferences: Preferences;
   clips: Clip[];
   collectionStatus: {
      root: string;
      phase: "loading" | "refreshing" | "ready" | "error";
      error?: string;
      discovery?: { videos: number; byFolder: Record<string, number> };
   };
   folders: string[];
   applicationIcons: Record<string, string>;
   categories: Category[];
   jobs: Job[];
   recorder: RecorderState;
   pendingPreferences: Partial<Preferences>;
   savingClips: SavingClip[];
   update: UpdateState;
   version: string;
   platform: string;
}
export interface AutosaveResult {
   state: AppState;
   deferred: Array<keyof Preferences>;
}
export interface NoticeOptions {
   tone?: "error" | "warning" | "success";
   detail?: string;
   /** Keeps a problem's chip for minutes, because it may have gone unseen or a later success clears it. */
   keep?: boolean;
   toast?: boolean;
   key?: string;
   /** Keeps a warning without its sound, for news that lost nothing. */
   silent?: boolean;
   /** Offers to bring back the clips deleted last. */
   undo?: boolean;
}

export interface ClipChanges {
   upsert: Clip[];
   order?: string[];
}
export type BannerOpen = { clip: string; path?: string; play?: boolean } | { saving: string } | { page: "recording" } | { update: true };
export type AppEvent =
   | { type: "capture-sources"; sources: CaptureSource[] }
   | { type: "state"; state: AppState }
   | { type: "state-patch"; patch: Partial<AppState>; clips?: ClipChanges }
   | { type: "recorder"; recorder: RecorderState }
   | ({ type: "notice"; message: string; error: boolean } & NoticeOptions)
   | { type: "notice-clear"; key: string }
   | { type: "clip-action" }
   | { type: "open"; open: BannerOpen }
   | { type: "audio-levels"; levels: AudioLevels }
   // window is when the measured audio started, in milliseconds on the recorder's clock.
   | { type: "filter-levels"; filter: string; peak: number; rms: number; window: number }
   | { type: "audio-monitor"; monitorError: string; listeningError?: string }
   | { type: "visibility"; visible: boolean }
   | { type: "overlay"; view: OverlayView }
   // The menu fades out before its window goes.
   | { type: "overlay-close" };
export interface FolderContents {
   clips: number;
   otherFiles: number;
   folders: number;
   fingerprint: string;
}
export interface DesktopAPI {
   state(): Promise<AppState>;
   sources(options?: { thumbnails?: boolean }): Promise<CaptureSource[]>;
   games(): Promise<GameCandidate[]>;
   gameCatalog(): Promise<GameCatalogSnapshot>;
   gameIcons(executables: string[]): Promise<Record<string, string>>;
   recordingCapabilities(): Promise<RecordingCapabilities>;
   previewSource(sourceId: string | null, owner?: string): Promise<void>;
   monitorAudio(enabled: boolean): Promise<string[]>;
   listenAudio(source: string | null): Promise<void>;
   audioDevices(kind?: "input" | "output"): Promise<{ id: string; name: string }[]>;
   savePreferences(value: Preferences, changedKeys?: Array<keyof Preferences>, options?: { restartCapture?: boolean }): Promise<AppState>;
   autosavePreferences(value: Preferences, changedKeys: Array<keyof Preferences>): Promise<AutosaveResult>;
   captureShortcut(enabled: boolean): Promise<void>;
   chooseFolder(): Promise<string | null>;
   startRecording(): Promise<void>;
   choosePortal(kind: "screen" | "app", reuse?: boolean): Promise<boolean>;
   restorePortal(): Promise<boolean>;
   forgetPortal(kind: "screen" | "app"): Promise<void>;
   stopRecording(): Promise<void>;
   saveClip(seconds?: number): Promise<void>;
   /** With `part`, only those seconds go in, without the sources in `off`. Both are on the untrimmed recording when there is one. */
   createShareable(clipId: string, targetMB?: number, part?: { start: number; end: number; off?: number[] }): Promise<void>;
   cancelJob(id: string): Promise<void>;
   renameClip(id: string, name: string): Promise<void>;
   createFolder(parent: string, name: string): Promise<string>;
   renameFolder(path: string, name: string): Promise<string>;
   moveFolder(path: string, destination: string): Promise<string | null>;
   deleteFolder(path: string): Promise<boolean>;
   /** Returns how many moved, without those that were in the folder already. */
   moveClips(ids: string[], destination: string): Promise<number>;
   tagClips(ids: string[], tagId: string, tagged: boolean): Promise<void>;
   deleteClip(id: string, shareableId?: string, scope?: "shareables"): Promise<void>;
   deleteClips(ids: string[]): Promise<void>;
   /** Brings back the clips deleted last, while their files are still in place. */
   undoDelete(): Promise<void>;
   category(action: "create" | "update" | "delete", value: { id?: string; name?: string; color?: string; icon?: string; clipId?: string }): Promise<void>;
   reveal(path: string): Promise<void>;
   copyFile(path: string | string[]): Promise<void>;
   clipViewed(id: string): Promise<void>;
   /** Shows the frame at `at` seconds as the clip's thumbnail. Null goes back to the automatic one. */
   setCover(id: string, at: number | null): Promise<void>;
   /** Empty text removes the notes. */
   setNotes(id: string, notes: string): Promise<void>;
   keyframes(clipId: string): Promise<{ url: string; frames: number; columns: number } | null>;
   recordView(event: ViewEvent): Promise<void>;
   resetPreferences(parts: PreferenceResetParts): Promise<AppState>;
   clearCache(): Promise<void>;
   /** Removes every untrimmed recording and shareable now, whatever the cleanup setting says. */
   cleanUpNow(): Promise<void>;
   clearHistory(parts: HistoryParts): Promise<void>;
   factoryReset(parts: ResetPart[]): Promise<boolean>;
   statsSummary(from?: number): Promise<StatsSummary>;
   reportError(error: RendererError): Promise<void>;
   exportLogs(): Promise<string | null>;
   reportBug(): Promise<string>;
   /** The sources a trim of this clip can leave out. Empty when there's nothing to separate, or no safe way to. */
   trimSources(clipId: string): Promise<SourceTrack[]>;
   /** `off` lists the sources to leave out, by their track in the untrimmed recording. */
   trimClip(clipId: string, start: number, end: number, mode: "copy" | "replace", off?: number[]): Promise<TrimResult | null>;
   openFile(path: string): Promise<void>;
   openWithApps(path: string): Promise<OpenWithList>;
   openWith(path: string, appId: string): Promise<void>;
   chooseOpenWith(path: string): Promise<void>;
   dragFile(path: string | string[]): void;
   showMeters(shown: boolean): void;
   // The filters whose input levels the recorder reports, in dB from -60 to 0.
   watchFilterLevels(filters: string[]): void;
   // Runs a source's volume or filters on the recorder without saving them, as while a slider drags. Null runs the saved ones again.
   previewAudio(sourceId: string, preview: AudioPreview | null): void;
   pageVisibility(hidden: boolean): void;
   reorderCategory(id: string, beforeId: string | null): Promise<void>;
   playback(path: string, track?: number | number[], requestId?: undefined, options?: { compatible?: boolean }): Promise<string>;
   playback(path: string, track: number | number[] | undefined, requestId: string, options?: { compatible?: boolean }): Promise<string | null>;
   /** With `known`, only what was measured before, so nothing is decoded for it. */
   loudness(path: string, known?: boolean): Promise<number[]>;
   /** The last keyframe up to a time in seconds, where a video starts the quickest. Null when that isn't known. */
   keyframe(path: string, time: number): Promise<number | null>;
   cancelPlayback(requestId: string): Promise<void>;
   refresh(): Promise<void>;
   checkUpdate(): Promise<void>;
   downloadUpdate(): Promise<void>;
   revealUpdate(): Promise<void>;
   openUpdateRelease(): Promise<void>;
   installUpdate(): Promise<void>;
   window(action: "minimize" | "maximize" | "close"): void;
   /** What the menu over a game shows when it opens. Later changes come as events. */
   overlay(): Promise<OverlayView>;
   /** Gives the controls back to the game, and takes the menu away once it had time to fade out. */
   closeOverlay(): void;
   /** Plays a clip in the main window. */
   openClip(clipId: string): Promise<void>;
   exit(): Promise<void>;
   onEvent(listener: (event: AppEvent) => void): () => void;
   onPreviewFrame(listener: (frame: PreviewFrame) => void): () => void;
}

export interface OpenWithApp {
   id: string;
   name: string;
   icon: string;
   isDefault: boolean;
}
export interface OpenWithList {
   apps: OpenWithApp[];
   canChoose: boolean;
}
