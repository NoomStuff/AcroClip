export const signatureSize = 16;
// Tuned so compression noise and small motion match while cuts and camera moves do not.
const sameFrameLimit = 15;

export function sameAsThumbnail(strip: ArrayLike<number>, thumbnail: ArrayLike<number>, frames: number, columns: number, size = signatureSize): boolean[] {
   const rowWidth = columns * size * 4;
   return Array.from({ length: frames }, (_, frame) => {
      const left = (frame % columns) * size * 4;
      const top = Math.floor(frame / columns) * size;
      let total = 0;
      for (let y = 0; y < size; y++)
         for (let x = 0; x < size; x++) {
            const at = (top + y) * rowWidth + left + x * 4;
            const from = (y * size + x) * 4;
            for (let channel = 0; channel < 3; channel++) total += Math.abs(strip[at + channel]! - thumbnail[from + channel]!);
         }
      return total / (size * size * 3) < sameFrameLimit;
   });
}
