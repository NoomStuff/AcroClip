interface LoudnessCurve {
   points: number[];
   path: string;
   line: string;
}

// Below about 7 dB of spread there is no moment to point at, like constant music.
const minimumSpread = 0.12;
const smoothingSigma = 1.6;
const smoothingRadius = 4;
const quietShare = 0.45;
const peakLift = 1.8;

/** How far into a clip its loudest moment is, from 0 to 1, or null when nothing stands out. It's the top of the player's curve. */
export function loudestMoment(levels: readonly number[]): number | null {
   const curve = loudnessCurve(levels);
   return curve && curve.points.indexOf(Math.max(...curve.points)) / (curve.points.length - 1);
}

export function loudnessCurve(levels: readonly number[], points = 120): LoudnessCurve | null {
   if (levels.length < 4) return null;
   const resampled = Array.from({ length: points }, (_, index) => {
      const from = Math.floor((index / points) * levels.length);
      const to = Math.max(from + 1, Math.floor(((index + 1) / points) * levels.length));
      return Math.max(...levels.slice(from, to));
   });
   const kernel = Array.from({ length: smoothingRadius * 2 + 1 }, (_, index) => Math.exp(-((index - smoothingRadius) ** 2) / (2 * smoothingSigma ** 2)));
   const smoothed = resampled.map((_, index) => {
      let total = 0;
      let weight = 0;
      kernel.forEach((factor, offset) => {
         const value = resampled[index + offset - smoothingRadius];
         if (value === undefined) return;
         total += value * factor;
         weight += factor;
      });
      return total / weight;
   });
   const sorted = [...smoothed].sort((a, b) => a - b);
   const peak = sorted.at(-1)!;
   if (peak - sorted[Math.floor(sorted.length * 0.2)]! < minimumSpread) return null;
   const floor = Math.min(sorted[Math.floor(sorted.length * quietShare)]!, peak - minimumSpread / 2);
   const shaped = smoothed.map((value) => Math.max(0, Math.min(1, (value - floor) / (peak - floor))) ** peakLift);
   const x = (index: number) => (index / (points - 1)) * 1000;
   const y = (value: number) => 100 - value * 100;
   let edge = "";
   for (let index = 1; index < points; index++) {
      const midX = (x(index - 1) + x(index)) / 2;
      const midY = (y(shaped[index - 1]!) + y(shaped[index]!)) / 2;
      edge += `Q${x(index - 1).toFixed(1)} ${y(shaped[index - 1]!).toFixed(1)} ${midX.toFixed(1)} ${midY.toFixed(1)}`;
   }
   edge += `L1000 ${y(shaped.at(-1)!).toFixed(1)}`;
   const start = y(shaped[0]!).toFixed(1);
   return { points: shaped, path: `M0 100L0 ${start}${edge}L1000 100Z`, line: `M0 ${start}${edge}` };
}
