import type { ApplicationArtwork, CaptureSource, GameCandidate, Preferences, RecorderState, SourceKind } from "../shared/types";
import { bufferedCaptureSource } from "../shared/capture-policy";
import type { CaptureShare, StatsEventInput } from "../shared/stats-log";
import type { StatsLog } from "./stats";

export type CaptureFootage = ReturnType<typeof bufferedCaptureSource>;
type CaptureEnd = "stopped" | "error" | "exit" | "collection";

interface UsageTrackingOptions {
   stats: Pick<StatsLog, "record">;
   sources: () => readonly CaptureSource[];
   preferences: () => Preferences;
   primaryDisplayId: () => string;
   capturableApplications: () => Promise<GameCandidate[]>;
   recordedApplication: () => string | undefined;
   shownApplication: () => ApplicationArtwork | undefined;
   /** A capture session or window visit was just recorded. */
   ended: () => void;
}

interface CaptureUsage {
   startedAt: number;
   sourceKind?: "screen" | "app";
   mode?: SourceKind;
   application?: string;
   source?: string;
   screen?: string;
}

const WINDOW_SCREEN_MS = 60_000;
const MAX_SHARES = 200;

/** Records capture sessions and window time in the collection's usage stats. */
export class UsageTracking {
   private capture: CaptureUsage | null = null;
   private sessionSaves = 0;
   private played = new Map<string, CaptureShare>();
   private showing: { share: CaptureShare; since: number } | null = null;
   private footage: CaptureFootage | null = null;
   // The screen a captured window sat on when last asked. Windows move rarely, so this is asked once a minute.
   private windowScreen: { sourceId: string; screen: string | undefined; at: number } | null = null;
   private locatingWindow = false;
   private windowShownSince: number | null = null;
   private readonly options: UsageTrackingOptions;

   constructor(options: UsageTrackingOptions) {
      this.options = options;
   }

   captureState(current: RecorderState): void {
      if (current.state === "recording") {
         if (!this.capture) {
            this.capture = { startedAt: current.startedAt ?? Date.now() };
            this.sessionSaves = 0;
         }
         const footage = bufferedCaptureSource(current);
         this.footage = footage;
         this.shownChanged();
         if (footage.kind === "screen" || footage.kind === "app") this.capture.sourceKind = footage.kind;
         this.capture.mode = this.options.preferences().sourceKind;
         if (footage.name) this.capture.source = footage.name;
         const screen = this.footageScreen(footage);
         if (screen) this.capture.screen = screen;
         const application = this.options.recordedApplication();
         if (application) this.capture.application = application;
      } else {
         this.footage = null;
         this.shownChanged();
         if (this.capture && current.state !== "waiting" && current.state !== "starting") this.endCapture(current.state === "error" ? "error" : "stopped");
      }
   }

   /** Credits the time since the last call to what was on screen, then follows what is on screen now. */
   shownChanged(): void {
      const now = Date.now();
      if (this.showing) this.showing.share.seconds += Math.max(0, (now - this.showing.since) / 1000);
      const share = this.capture && this.footage ? this.shareOf(this.footage) : undefined;
      this.showing = share ? { share, since: now } : null;
   }

   private shareOf(footage: CaptureFootage): CaptureShare | undefined {
      const application = this.options.shownApplication();
      const source = (footage.kind === "screen" && application?.name) || footage.name;
      const screen = this.footageScreen(footage);
      const key = application?.id ?? `${source}\0${footage.kind === "screen" ? (screen ?? "") : ""}`;
      let share = this.played.get(key);
      if (!share) {
         if (this.played.size >= MAX_SHARES) return undefined;
         share = { ...(application ? { application: application.id } : {}), ...(source ? { source } : {}), ...(screen ? { screen } : {}), seconds: 0 };
         this.played.set(key, share);
      }
      return share;
   }

   endCapture(ended: CaptureEnd): void {
      const event = this.captureEvent();
      if (!event) return;
      this.capture = null;
      this.showing = null;
      this.played = new Map();
      this.options.stats.record({ ...event, ended });
      this.options.ended();
   }

   /** What would be recorded if the running capture session and window visit ended now. */
   ongoing(): StatsEventInput[] {
      return [this.captureEvent(), this.windowEvent()].filter((event) => event !== undefined);
   }

   private captureEvent() {
      if (!this.capture) return undefined;
      this.shownChanged();
      const { startedAt, ...rest } = this.capture;
      const played = [...this.played.values()].filter((share) => share.seconds > 0).map((share) => ({ ...share }));
      return { type: "capture" as const, startedAt, seconds: Math.max(0, (Date.now() - startedAt) / 1000), ...rest, played };
   }

   private windowEvent() {
      if (this.windowShownSince === null) return undefined;
      return { type: "window" as const, seconds: Math.max(0, (Date.now() - this.windowShownSince) / 1000) };
   }

   /** Numbers a save within its capture session. A save that fails still uses its number, so the order stays honest. */
   nextSessionClip(): number | undefined {
      return this.capture ? ++this.sessionSaves : undefined;
   }

   windowVisible(visible: boolean): void {
      if (visible) {
         this.windowShownSince ??= Date.now();
         return;
      }
      const event = this.windowEvent();
      if (!event) return;
      this.windowShownSince = null;
      this.options.stats.record(event);
      this.options.ended();
   }

   footageScreen(footage: CaptureFootage): string | undefined {
      if (footage.kind === "screen") return this.options.sources().find((source) => source.id === footage.id)?.name;
      if (footage.kind !== "app" || !footage.id) return undefined;
      const known = this.windowScreen?.sourceId === footage.id ? this.windowScreen : null;
      if ((!known || Date.now() - known.at > WINDOW_SCREEN_MS) && !this.locatingWindow) {
         this.locatingWindow = true;
         const sourceId = footage.id;
         void this.options
            .capturableApplications()
            .then((windows) => {
               const window = windows.find((candidate) => candidate.id === sourceId);
               this.windowScreen = { sourceId, screen: window ? this.screenAt(window.monitor) : undefined, at: Date.now() };
            })
            .catch(() => undefined)
            .finally(() => (this.locatingWindow = false));
      }
      return known?.screen;
   }

   /** The screen capture uses now: the chosen one, or the primary display. */
   currentScreen(): string | undefined {
      const preferences = this.options.preferences();
      const screens = this.options.sources().filter((source) => source.kind === "screen");
      const selected = preferences.sourceKind === "screen" ? screens.find((source) => source.id === preferences.sourceId) : undefined;
      return (selected ?? screens.find((source) => source.displayId === this.options.primaryDisplayId()))?.name;
   }

   private screenAt(monitor: GameCandidate["monitor"]): string | undefined {
      const screens = this.options.sources().filter((source) => source.kind === "screen");
      if (screens.length === 1) return screens[0]?.name;
      if (!monitor) return undefined;
      const x = (monitor.left + monitor.right) / 2,
         y = (monitor.top + monitor.bottom) / 2;
      return screens.find(({ bounds }) => bounds && x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height)?.name;
   }
}
