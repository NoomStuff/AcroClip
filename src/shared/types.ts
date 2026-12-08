import type { AudioFilter } from "./audio-filters";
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
   /** Ids this application had under older schemes. Clips saved under them move to `id`. */
   previousIds?: string[];
}
export interface CaptureSource {
   applicationName?: string;
   /** The recognized or added game's name, when this window is one. */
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
   /**
    * Set on what the desktop's own picker shares, since AcroClip can't list it. "choose" has nothing
    * picked yet, "remembered" can bring back the last pick, "lost" tried that and couldn't,
    * and "shared" is being shared now.
    */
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
   /** The screen the window is on, in physical pixels. Windows only. */
   monitor?: { left: number; top: number; right: number; bottom: number } | null;
   arguments?: string;
   runtime?: "wine";
   runtimeExecutable?: string;
   /** The catalog or custom game this window belongs to. */
   gameId?: string;
   gameName?: string;
   /** The short name the library uses for this app, like "Discord" rather than its window title. */
   applicationName?: string;
   /** The application id or window class the Linux desktop reports, which names its desktop entry. */
   desktopId?: string;
   /** The app's icon as a data URL, when one of its windows has one. */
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
   /** How a Wayland session captures: AcroClip lists the screens itself, or the desktop's picker shares them. */
   captureBackend?: "wayland-direct" | "wayland-portal";
   /** Which apps a Wayland session can list: every window, or only those that run through XWayland. */
   applicationBackend?: "wayland" | "xwayland";
   sourceKinds?: SourceKind[];
   portalPicker?: boolean;
   /** The desktop's picker can share single windows too. */
   portalWindows?: boolean;
   /** The recorder sends its own preview frames while it captures. Wayland sessions use it in place of a second screen share. */
   nativePreview?: boolean;
   memoryBytes?: number;
}
/** One frame of the recorder's own preview: RGBA, at most 640x360. */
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
   // Applied in order, before the fader. Changes apply without restarting capture.
   filters: AudioFilter[];
}
export interface AudioLevels {
   capture: number;
   microphone: number;
   additional?: Record<string, number>;
}
export type OverlapClips = "keep" | "trim" | "merge";
/** When AcroClip shows on Discord: never, while recording a game, or whenever it's open. */
/** How much AcroClip adds to the Discord status of a game being captured. */
export type DiscordPresenceLevel = "off" | "minimal" | "full";
export interface Preferences {
   shortcuts: ShortcutBindings;
   collection: string;
   clipSeconds: number;
   shortcut: string;
   recordingPresetVersion: 1;
   recordingSizeVersion: 2;
   resolutionLimit: number;
   quality: "low" | "standard" | "high" | "custom";
   customWidth: number;
   customHeight: number;
   customFPS: number;
   customCQ: number;
   allowSoftwareEncoder: boolean;
   /** Wayland: ask the desktop's own picker even where AcroClip could list the screens itself. */
   systemPicker: boolean;
   // Megabytes of encoded footage held in memory. 0 sizes it from installed memory.
   replayMemoryMB: number;
   sourceKind: SourceKind;
   sourceId: string;
   /**
    * The application behind an app source. `sourceId` names one window, which is gone once the
    * app restarts, so capture finds the app's current window by this, or waits for the app.
    */
   sourceApplicationId: string;
   /** Its name, for "Waiting for" while it isn't open. */
   sourceApplicationName: string;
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
   autoShare: boolean;
   updateCheck: boolean;
   startWithOS: boolean;
   /** A launch at login stays in the tray instead of opening the window. */
   startInTray: boolean;
   autoRecord: boolean;
   discordPresence: DiscordPresenceLevel;
   notificationStartBanner: boolean;
   notificationStartSound: boolean;
   notificationStopBanner: boolean;
   notificationStopSound: boolean;
   notificationSaveBanner: boolean;
   notificationSaveSound: boolean;
   notificationGameBanner: boolean;
   notificationGameLostBanner: boolean;
   notificationPauseBanner: boolean;
   notificationResumeBanner: boolean;
   notificationErrorBanner: true;
   notificationErrorSound: boolean;
   // What a save does when its footage overlaps the previous clip.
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
}
export interface Clip {
   applicationId?: string;
   id: string;
   originalMissing?: boolean;
   availability?: "unverified";
   path: string;
   relativePath: string;
   name: string;
   source: string;
   size: number;
   duration: number;
   width: number;
   height: number;
   // Frames per second, once the file has been read.
   frameRate?: number;
   createdAt: number;
   thumbnail: string;
   playbackUrl: string;
   tracks: AudioTrack[];
   categories: string[];
   shareables: Shareable[];
   // How many saved clips this file combines.
   mergedFrom?: number;
   // Opened in the player, or older than view tracking.
   watched?: boolean;
   capture?: CaptureDetails;
}
/** How a clip was captured: from the tag in its file, or a guess for AcroClip's clips saved before tags held it. */
export interface CaptureDetails {
   mode: SourceKind;
   /** The monitor the footage showed, such as "Screen 2". */
   screen?: string;
   trigger?: SaveTrigger;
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
   state: "queued" | "running" | "complete" | "failed" | "cancelled";
   progress: number;
   message: string;
}
export interface RecorderState {
   state: "stopped" | "starting" | "recording" | "waiting" | "error";
   startedAt: number | null;
   availableSeconds: number;
   startingDetail?: string;
   message: string;
   backend: string;
   supported: boolean;
   pendingSaves: number;
   sourceId?: string;
   sourceName?: string;
   sourceKind?: "screen" | "app" | "waiting";
   audioWarning?: string;
   /** Problems with single mixer tracks, by audio source id. Source audio uses "capture". */
   audioIssues?: Record<string, string>;
   historyWarning?: string;
   bufferedSourceName?: string;
   bufferedSourceId?: string;
   bufferedSourceKind?: "screen" | "app";
   /** A fullscreen window, usually a game, is in front. */
   foregroundFullscreen?: boolean;
   /** A UAC prompt, the lock screen or a screen saver covers the desktop, so there is nothing to capture. */
   desktopCovered?: boolean;
   /** The Wayland system picker is open and waiting for the user to choose a screen. */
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
   lastChecked?: number;
   state: "idle" | "checking" | "available" | "downloading" | "ready" | "downloaded" | "installing" | "error";
   version: string;
   progress: number;
   message: string;
   mode?: AvailableUpdate["mode"];
   url?: string;
   path?: string;
   indeterminate?: boolean;
}
/** A requested clip, from the shortcut until it lands. The library shows it as a placeholder. */
export interface SavingClip {
   id: string;
   requestedAt: number;
   /** What it captured, once known. */
   name: string;
   icon?: string;
   /** The capture source's last picture, shown until the clip's own thumbnail is ready. */
   thumbnail?: string;
   /** Where it lands, once chosen. The clip that lands has this path. */
   path?: string;
}
export interface AppState {
   storageWarning?: string;
   windowVisible: boolean;
   /** AcroClip has been unfocused for a while or sits behind a fullscreen app, so pages pause their own polling. */
   background: boolean;
   preferences: Preferences;
   clips: Clip[];
   collectionStatus: {
      root: string;
      phase: "loading" | "refreshing" | "ready" | "error";
      error?: string;
      discovery?: { videos: number; byFolder: Record<string, number>; complete: boolean };
   };
   folders: string[];
   applicationIcons: Record<string, string>;
   categories: Category[];
   jobs: Job[];
   recorder: RecorderState;
   /** Settings changed while capture kept them from applying. They apply once capture allows. */
   pendingPreferences: Partial<Preferences>;
   /** Clips asked for that haven't landed in the library yet, oldest first. */
   savingClips: SavingClip[];
   update: UpdateState;
   version: string;
   platform: string;
}
/** What an automatic settings save applied, and the edited keys it held back until capture allows them. */
export interface AutosaveResult {
   state: AppState;
   deferred: Array<keyof Preferences>;
}
/** How an in-app notice behaves. See src/renderer/src/notifications.ts. */
export interface NoticeOptions {
   tone?: "error" | "warning" | "success";
   /** Shown under the title. Without it, sentences after the first become the detail. */
   detail?: string;
   /** Keep it as a status-bar chip after the toast. */
   chip?: boolean;
   /** false lands it straight in the status bar, for messages the user already saw elsewhere. */
   toast?: boolean;
   /** Replaces the previous notice with this key; `notice-clear` removes it. */
   key?: string;
   /** Chip lifetime in milliseconds. */
   chipFor?: number;
}

/** Library changes since the previous event: changed clips in full, and every clip ID in library order when membership or order changed. */
export interface ClipChanges {
   upsert: Clip[];
   order?: string[];
}
/** Where clicking a desktop banner takes the app: a clip in the player, a save still in progress, or the Capture page. */
export type BannerOpen = { clip: string; path?: string } | { saving: string } | { page: "recording" };
export type AppEvent =
   | { type: "capture-sources"; sources: CaptureSource[] }
   | { type: "state"; state: AppState }
   /** `patch.clips` replaces the library. Main sends `clips` changes instead. */
   | { type: "state-patch"; patch: Partial<AppState>; clips?: ClipChanges }
   | { type: "recorder"; recorder: RecorderState }
   | ({ type: "notice"; message: string; error: boolean } & NoticeOptions)
   | { type: "notice-clear"; key: string }
   | { type: "clip-action" }
   | { type: "open"; open: BannerOpen }
   | { type: "audio-levels"; levels: AudioLevels }
   | { type: "audio-monitor"; monitorError: string; listeningError?: string }
   | { type: "visibility"; visible: boolean };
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
   recordingCapabilities(): Promise<RecordingCapabilities>;
   previewSource(sourceId: string | null, owner?: string): Promise<void>;
   monitorAudio(enabled: boolean): Promise<string[]>;
   listenAudio(source: string | null): Promise<void>;
   audioDevices(kind?: "input" | "output"): Promise<{ id: string; name: string }[]>;
   /** Refused while it would restart capture, unless `restartCapture` says the user agreed to that. */
   savePreferences(value: Preferences, changedKeys?: Array<keyof Preferences>, options?: { restartCapture?: boolean }): Promise<AppState>;
   /** Saves what can apply now. Keys capture holds back come back in `deferred`. */
   autosavePreferences(value: Preferences, changedKeys: Array<keyof Preferences>): Promise<AutosaveResult>;
   captureShortcut(enabled: boolean): Promise<void>;
   chooseFolder(): Promise<string | null>;
   startRecording(): Promise<void>;
   /**
    * Opens the desktop's picker for a screen or a window. True once something was chosen. While that
    * kind of source is capturing, it returns at once and capture waits for the answer. `reuse` brings
    * back the last choice, and the picker only opens when the desktop can't.
    */
   choosePortal(kind: "screen" | "app", reuse?: boolean): Promise<boolean>;
   /** Shares the last screen again for the preview, without asking. False when the desktop wants to ask. */
   restorePortal(): Promise<boolean>;
   /** Stops sharing the pick and forgets it. Capture has to be off. */
   forgetPortal(kind: "screen" | "app"): Promise<void>;
   stopRecording(): Promise<void>;
   saveClip(): Promise<void>;
   createShareable(clipId: string, targetMB?: number): Promise<void>;
   cancelJob(id: string): Promise<void>;
   renameClip(id: string, name: string): Promise<void>;
   createFolder(parent: string, name: string): Promise<string>;
   renameFolder(path: string, name: string): Promise<string>;
   moveFolder(path: string, destination: string): Promise<string | null>;
   deleteFolder(path: string): Promise<boolean>;
   moveClip(id: string, destination: string): Promise<boolean>;
   deleteClip(id: string, shareableId?: string, scope?: "shareables"): Promise<void>;
   category(
      action: "create" | "update" | "delete" | "assign" | "toggle",
      value: { id?: string; name?: string; color?: string; icon?: string; clipId?: string; categoryIds?: string[] }
   ): Promise<void>;
   reveal(path: string): Promise<void>;
   /** Put a clip or shareable file on the clipboard, as the file manager's Copy does. */
   copyFile(path: string): Promise<void>;
   /** The player showed this clip. */
   clipViewed(id: string): Promise<void>;
   /** A strip of the clip's keyframes for scrubbing its thumbnail, made on first request. */
   keyframes(clipId: string): Promise<{ url: string; frames: number; columns: number } | null>;
   /** One playback session of a clip, for local statistics. */
   recordView(event: ViewEvent): Promise<void>;
   /** The chosen groups go back to their defaults, apart from the collection folder. Resetting the recording setup opens setup. */
   resetPreferences(parts: PreferenceResetParts): Promise<AppState>;
   /** Removes thumbnails, hover previews and playback copies, which then rebuild. */
   clearCache(): Promise<void>;
   /** Deletes the app logs, the open collection's usage stats, or both. */
   clearHistory(parts: HistoryParts): Promise<void>;
   /** Confirms natively, removes the chosen parts and restarts. False when the user backs out. */
   factoryReset(parts: ResetPart[]): Promise<boolean>;
   /** Usage figures for the open collection, from `from` onwards when given. */
   statsSummary(from?: number): Promise<StatsSummary>;
   /** Forwards a renderer error to the app log. */
   reportError(error: RendererError): Promise<void>;
   /** Asks where to save a log archive, then shows it. Null when cancelled. */
   exportLogs(): Promise<string | null>;
   /** Saves a log archive to Downloads, shows it, and opens a prefilled bug report. */
   reportBug(): Promise<string>;
   /** Keeps `start` to `end` seconds of a clip, as a new clip or in place of it. Resolves to the trimmed clip, or null when the trim failed or was cancelled. */
   trimClip(clipId: string, start: number, end: number, mode: "copy" | "replace"): Promise<string | null>;
   /** Opens a clip or shareable file in the app the system uses for it. */
   openFile(path: string): Promise<void>;
   /** The apps the system offers for this file's type, for an Open with menu. Empty when it can't say. */
   openWithApps(path: string): Promise<OpenWithList>;
   /** Opens the file with one of the apps `openWithApps` listed. */
   openWith(path: string, appId: string): Promise<void>;
   /** The system's own picker for any installed app. Only when the list says `canChoose`. */
   chooseOpenWith(path: string): Promise<void>;
   dragFile(path: string): void;
   /** Audio levels are only sent while a level meter is on screen. */
   showMeters(shown: boolean): void;
   /** A covered window counts as hidden, so the preview, meters and polling pause like when it is minimized. */
   pageVisibility(hidden: boolean): void;
   reorderCategory(id: string, beforeId: string | null): Promise<void>;
   /** `compatible` asks for a converted copy after the renderer failed to decode the original. */
   playback(path: string, track?: number | number[], requestId?: undefined, options?: { compatible?: boolean }): Promise<string>;
   /** A request with an id can be cancelled, by `cancelPlayback` or a newer request, and then resolves to null. */
   playback(path: string, track: number | number[] | undefined, requestId: string, options?: { compatible?: boolean }): Promise<string | null>;
   /** Loudness of the first audio track over time, 0 to 1. Empty without audio. */
   loudness(path: string): Promise<number[]>;
   cancelPlayback(requestId: string): Promise<void>;
   refresh(): Promise<void>;
   checkUpdate(): Promise<void>;
   downloadUpdate(): Promise<void>;
   revealUpdate(): Promise<void>;
   openUpdateRelease(): Promise<void>;
   installUpdate(): Promise<void>;
   window(action: "minimize" | "maximize" | "close"): void;
   exit(): Promise<void>;
   onEvent(listener: (event: AppEvent) => void): () => void;
   /** Frames of the recorder's own preview, while `previewSource` asked for one. */
   onPreviewFrame(listener: (frame: PreviewFrame) => void): () => void;
}

/** An app the system offers to open a file with. `icon` is a data URL, or empty. */
export interface OpenWithApp {
   id: string;
   name: string;
   icon: string;
   /** The app the file opens in by default. */
   isDefault: boolean;
}
export interface OpenWithList {
   apps: OpenWithApp[];
   /** The system has its own picker for any other installed app. */
   canChoose: boolean;
}
