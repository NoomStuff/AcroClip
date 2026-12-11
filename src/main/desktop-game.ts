import type { CaptureSource, GameCandidate } from "../shared/types";

export function desktopGame(
   candidates: readonly GameCandidate[],
   captured: Pick<CaptureSource, "bounds"> | undefined,
   displays: number
): GameCandidate | undefined {
   const game = candidates.find((candidate) => candidate.foreground && candidate.fullscreen && candidate.gameId && candidate.gameName);
   if (!game) return undefined;
   const bounds = captured?.bounds;
   if (game.monitor && bounds) {
      const x = (game.monitor.left + game.monitor.right) / 2,
         y = (game.monitor.top + game.monitor.bottom) / 2;
      return x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height ? game : undefined;
   }
   return displays === 1 ? game : undefined;
}

export function presenceDesktopGame<Game extends { id: string }>(
   inFront: Game | undefined,
   previous: Game | undefined,
   open: readonly Game[]
): Game | undefined {
   if (inFront) return inFront;
   if (previous && open.some((game) => game.id === previous.id)) return previous;
   const distinct = [...new Map(open.map((game) => [game.id, game])).values()];
   return distinct.length === 1 ? distinct[0] : undefined;
}

const MAX_SAMPLE_GAP_MS = 12_000;
const MAJORITY = 0.5;
const IN_FRONT_AT_SAVE = 0.25;

export class DesktopGameWatch<Game extends { id: string }> {
   private samples: { at: number; game: Game | undefined }[] = [];
   private readonly keepMs: number;
   constructor(keepMs: number) {
      this.keepMs = keepMs;
   }
   record(at: number, game: Game | undefined): void {
      const last = this.samples.at(-1);
      if (last && at < last.at) return;
      this.samples.push({ at, game });
      const keepFrom = at - this.keepMs;
      while (this.samples.length > 2 && this.samples[1]!.at < keepFrom) this.samples.shift();
   }
   clear(): void {
      this.samples = [];
   }
   pick(from: number, to: number, inFront: Game | undefined): Game | undefined {
      if (!this.samples.length) return inFront;
      const first = Math.max(from, this.samples[0]!.at);
      const span = to - first;
      if (span <= 0) return inFront;
      const time = new Map<string, { game: Game; ms: number }>();
      this.samples.forEach((sample, index) => {
         if (!sample.game) return;
         const next = this.samples[index + 1]?.at ?? to;
         const start = Math.max(sample.at, first),
            end = Math.min(sample.at + MAX_SAMPLE_GAP_MS, next, to);
         if (end <= start) return;
         const entry = time.get(sample.game.id) ?? { game: sample.game, ms: 0 };
         entry.ms += end - start;
         time.set(sample.game.id, entry);
      });
      const [best] = [...time.values()].sort((a, b) => b.ms - a.ms);
      if (!best) return undefined;
      const share = best.ms / span;
      return share >= MAJORITY || (share >= IN_FRONT_AT_SAVE && inFront?.id === best.game.id) ? best.game : undefined;
   }
}
