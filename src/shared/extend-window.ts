export function extendWindowSeconds(clipSeconds: number): number {
   return Math.min(60, clipSeconds / 2);
}
