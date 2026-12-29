import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { sessionGap } from "../shared/clip-session";
import type { RecorderState, SourceKind } from "../shared/types";
import { errorText } from "./error-message";
import type { CaptureFootage } from "./usage-tracking";

/** Capture that comes back within this long continues its session, also after AcroClip or the computer restarted. */
const continuesMs = 30 * 60_000;
/** How far behind the file may be when AcroClip is cut off. */
const writeEveryMs = 5 * 60_000;

/** What has sessions of its own: each game in auto mode, the screen auto falls back to, and anything chosen by hand. */
export type SessionSource = `game:${string}` | "fallback" | "chosen";

const storedSchema = z.array(
   z.object({
      source: z.custom<SessionSource>((value) => typeof value === "string"),
      session: z.number().int().nonnegative(),
      activeAt: z.number().int().nonnegative(),
      clipAt: z.number().int().nonnegative().optional(),
   })
);
type RecordingSession = z.infer<typeof storedSchema>[number];

export function footageSource(mode: SourceKind, footage: CaptureFootage): SessionSource {
   if (mode !== "auto") return "chosen";
   return footage.kind === "app" ? `game:${footage.name ?? ""}` : "fallback";
}

/** What is being captured now, or undefined while auto looks for a game. A minimized game still counts, though it has no video. */
export function capturedSource(mode: SourceKind, status: RecorderState): SessionSource | undefined {
   if (mode !== "auto") return "chosen";
   const { state, sourceKind: kind, sourceId: id, sourceName: name } = status;
   return (state === "recording" || state === "waiting") && kind && kind !== "waiting" ? footageSource(mode, { kind, id, name }) : undefined;
}

/** Names each recording session by when it started, so every clip can say which one it's from. */
export class RecordingSessions {
   /** The running session, while something is captured. */
   current: number | undefined;
   private sessions: RecordingSession[] = [];
   private following: SessionSource | undefined;
   private writtenAt = -Infinity;
   private readonly path: string;
   private readonly log: (message: string) => void;

   constructor(path: string, log: (message: string) => void) {
      this.path = path;
      this.log = log;
      try {
         this.sessions = storedSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data ?? [];
      } catch {}
   }

   /** Follows what is being captured. Returns the running session while something is. */
   follow(source: SessionSource | undefined, now = Date.now()): number | undefined {
      const switched = source !== this.following;
      this.following = source;
      const running = source && this.running(source, now);
      if (running && running.source === source) running.activeAt = now;
      if (switched || (running && now - this.writtenAt >= writeEveryMs)) this.write(now);
      return (this.current = running?.session);
   }

   /** The session a clip belongs to. Footage of a game that just closed is still from that game's session. */
   saved(source: SessionSource, now = Date.now()): number {
      const left = source === this.following ? undefined : this.sessions.find((session) => session.source === source);
      const session = left ?? this.running(source, now);
      session.clipAt = now;
      this.write(now);
      return session.session;
   }

   private running(source: SessionSource, now: number): RecordingSession {
      const continuing = this.sessions.filter(
         ({ activeAt, clipAt }) => Math.abs(now - activeAt) <= continuesMs && (clipAt === undefined || now - clipAt <= sessionGap)
      );
      // The screen between two games is part of the game that was just played, until that game has been gone for too long.
      const played = source === "fallback" ? continuing.filter((session) => session.source.startsWith("game:")) : [];
      const found = played.toSorted((a, b) => b.activeAt - a.activeAt)[0] ?? continuing.find((session) => session.source === source);
      if (found) return found;
      const started: RecordingSession = { source, session: now, activeAt: now };
      this.sessions = [...this.sessions.filter((session) => session.source !== source && now - session.activeAt <= sessionGap), started];
      this.write(now);
      return started;
   }

   private write(now: number): void {
      this.writtenAt = now;
      try {
         writeFileSync(this.path, JSON.stringify(this.sessions));
      } catch (error) {
         this.log(`sessions: ${errorText(error)}`);
      }
   }
}
