import type { CaptureSource, GameCandidate, Preferences, RecorderState, SourceKind } from "../shared/types";
import { bufferedCaptureSource } from "../shared/capture-policy";
import type { StatsLog } from "./stats";

export type CaptureFootage = ReturnType<typeof bufferedCaptureSource>;
export type CaptureEnd = "stopped" | "error" | "exit" | "collection";

export interface UsageTrackingOptions {
   stats: Pick<StatsLog, "record">;
   sources: () => readonly CaptureSource[];
   preferences: () => Preferences;
   primaryDisplayId: () => string;
   capturableApplications: () => Promise<GameCandidate[]>;
   recordedApplication: () => string | undefined;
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

/** Records capture sessions and window time in the collection's usage stats. */
export class UsageTracking {
   private capture: CaptureUsage | null = null;
   private sessionSaves = 0;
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
         if (footage.kind === "screen" || footage.kind === "app") this.capture.sourceKind = footage.kind;
         this.capture.mode = this.options.preferences().sourceKind;
         if (footage.name) this.capture.source = footage.name;
         const screen = this.footageScreen(footage);
         if (screen) this.capture.screen = screen;
         const application = this.options.recordedApplication();
         if (application) this.capture.application = application;
      } else if (this.capture && current.state !== "waiting" && current.state !== "starting") this.endCapture(current.state === "error" ? "error" : "stopped");
   }

   endCapture(ended: CaptureEnd): void {
      if (!this.capture) return;
      const { startedAt, ...rest } = this.capture;
      this.capture = null;
      this.options.stats.record({ type: "capture", startedAt, seconds: Math.max(0, (Date.now() - startedAt) / 1000), ...rest, ended });
   }

   /** Numbers a save within its capture session. A save that fails still uses its number, so the order stays honest. */
   nextSessionClip(): number | undefined {
      return this.capture ? ++this.sessionSaves : undefined;
   }

   windowVisible(visible: boolean): void {
      if (visible) this.windowShownSince ??= Date.now();
      else if (this.windowShownSince !== null) {
         this.options.stats.record({ type: "window", seconds: Math.max(0, (Date.now() - this.windowShownSince) / 1000) });
         this.windowShownSince = null;
      }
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
