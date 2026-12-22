import type { ApplicationArtwork, CaptureSource, GameCandidate, Preferences, RecorderState } from "../shared/types";
import { bufferedCaptureSource } from "../shared/capture-policy";
import { normalizeApplicationLabel } from "../shared/application-label";
import { applicationId } from "./application-identity";
import { desktopGame, DesktopGameWatch, presenceDesktopGame } from "./desktop-game";
import type { DiscordPresence } from "./discord-presence";
import { PresenceSession, discordGameIcon, presenceActivity, type PresenceGame } from "./discord-presence";
import { recordingArtwork, type RecordingArtwork } from "./recording-artwork";
import type { Recorder } from "./recorder";
import type { CaptureFootage } from "./usage-tracking";

interface CapturePresenceOptions {
   recorder: Pick<Recorder, "status" | "games" | "gameIcon">;
   sources: () => CaptureSource[];
   /** Undefined until preferences load, when presence stays as it is. */
   preferences: () => Preferences | undefined;
   displays: () => number;
   presence: DiscordPresence;
}

const GAME_LOOKUP_MS = 1000;
const DESKTOP_WATCH_MS = 11 * 60_000;

/** Knows which app or game capture records, for clip names, banners and Discord. */
export class CapturePresence {
   private artwork: RecordingArtwork | undefined;
   private desktopGamePlayed: ApplicationArtwork | undefined;
   private desktopGameInFront: ApplicationArtwork | undefined;
   private readonly session = new PresenceSession();
   private label = { sourceId: "", name: "" };
   private readonly desktopWatch = new DesktopGameWatch<ApplicationArtwork>(DESKTOP_WATCH_MS);
   private desktopWatchSource = "";
   private desktopWatching = false;
   private readonly options: CapturePresenceOptions;

   constructor(options: CapturePresenceOptions) {
      this.options = options;
   }

   get recordedApplication(): ApplicationArtwork | undefined {
      return this.artwork?.application;
   }

   /** The app on screen in the footage: the recorded one, or the game in front of a captured screen. */
   get shownApplication(): ApplicationArtwork | undefined {
      return this.artwork?.application ?? this.desktopGameInFront;
   }

   captureStarting(): void {
      this.artwork = undefined;
      this.desktopGamePlayed = undefined;
      this.desktopGameInFront = undefined;
   }

   recorderState(current: RecorderState): void {
      if (current.state !== "recording") return;
      const footage = bufferedCaptureSource(current);
      this.refreshArtwork(footage);
      this.watchingDesktop(footage);
   }

   countClip(): void {
      if (this.session.countClip()) this.update();
   }

   update(): void {
      const preferences = this.options.preferences();
      if (!preferences) return;
      const status = this.options.recorder.status;
      const recording = status.state === "recording";
      const footage = bufferedCaptureSource(status);
      const application = !recording
         ? undefined
         : footage.kind === "app"
           ? this.artwork?.application
           : footage.kind === "screen"
             ? this.desktopGamePlayed
             : undefined;
      const art = application && preferences.discordPresence !== "off" ? this.options.recorder.gameIcon(application.id) : undefined;
      const name = !recording ? undefined : footage.kind === "app" ? this.appName(footage.id) : application?.name;
      const named: PresenceGame | undefined = name ? { name, ...(art ? { icon: discordGameIcon(art.id, art.icon) } : {}) } : undefined;
      this.options.presence.set(presenceActivity({ level: preferences.discordPresence, ...this.session.update(status.state, named, Date.now()) }));
   }

   /** Samples the game in front of a captured screen, so a desktop clip can be named after what was played. */
   async watchDesktopGame(): Promise<void> {
      if (this.desktopWatching) return;
      this.desktopWatching = true;
      try {
         const footage = bufferedCaptureSource(this.options.recorder.status);
         if (!this.watchingDesktop(footage)) return;
         const watched = this.desktopWatchSource;
         const games = await this.desktopGames(footage.id);
         this.desktopWatch.record(Date.now(), games.inFront);
         if (watched !== this.desktopWatchSource) return;
         this.desktopGameInFront = games.inFront;
         this.desktopGamePlayed = presenceDesktopGame(games.inFront, this.desktopGamePlayed, games.open);
         this.update();
      } finally {
         this.desktopWatching = false;
      }
   }

   /** Starts looking up the game in front, before a save waits for file changes. */
   gameInFront(footage: CaptureFootage): Promise<ApplicationArtwork | undefined> {
      return footage.kind === "screen" ? this.desktopGames(footage.id).then((games) => games.inFront) : Promise.resolve(undefined);
   }

   /** The app a saved clip belongs to: the recorded app, or the game played most during the clip on a captured screen. */
   async savedApplication(footage: CaptureFootage, inFront: Promise<ApplicationArtwork | undefined>, clip: { start: number; end: number }) {
      this.refreshArtwork(footage);
      const watched = this.watchingDesktop(footage);
      return this.artwork?.application ?? (watched ? this.desktopWatch.pick(clip.start, clip.end, await inFront) : await inFront);
   }

   private refreshArtwork(footage: CaptureFootage): void {
      this.artwork = recordingArtwork(footage, this.options.sources(), this.artwork);
   }

   private watchingDesktop(footage: CaptureFootage): boolean {
      const status = this.options.recorder.status;
      const capturing = status.state === "recording" || status.state === "waiting";
      const source = capturing && footage.kind === "screen" ? `${status.startedAt}:${footage.id ?? ""}` : "";
      if (source !== this.desktopWatchSource) {
         this.desktopWatch.clear();
         this.desktopWatchSource = source;
         this.desktopGamePlayed = undefined;
         this.desktopGameInFront = undefined;
      }
      return source !== "";
   }

   private appName(footageId: string | undefined): string | undefined {
      const sourceId = footageId?.split(":")[1];
      if (!sourceId) return undefined;
      const source = this.options.sources().find((item) => item.kind === "app" && item.id.split(":")[1] === sourceId);
      const name = source && (source.gameName ?? normalizeApplicationLabel(source.name));
      if (name) this.label = { sourceId, name };
      return this.label.sourceId === sourceId ? this.label.name : undefined;
   }

   private async desktopGames(screenId: string | undefined): Promise<{ inFront: ApplicationArtwork | undefined; open: ApplicationArtwork[] }> {
      const preferences = this.options.preferences();
      try {
         const candidates = await Promise.race([
            this.options.recorder.games(preferences?.customGames),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Game lookup took too long")), GAME_LOOKUP_MS)),
         ]);
         const sources = this.options.sources();
         const artwork = (game: GameCandidate): ApplicationArtwork | undefined => {
            if (!game.gameName) return undefined;
            const id = applicationId(game.executable, game.gameId);
            return { id, icon: sources.find((source) => source.applicationId === id)?.appIcon ?? "", name: game.gameName };
         };
         const front = desktopGame(
            candidates,
            sources.find((source) => source.id === screenId),
            this.options.displays()
         );
         return {
            inFront: front && artwork(front),
            open: candidates.flatMap((candidate) => (candidate.gameId ? (artwork(candidate) ?? []) : [])),
         };
      } catch {
         return { inFront: undefined, open: [] };
      }
   }
}
