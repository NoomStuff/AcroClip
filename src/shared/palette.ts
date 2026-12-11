export const tones = {
   lavender: "#b197fc",
   blue: "#77b9ef",
   mint: "#73c6a1",
   gold: "#e3bd68",
   coral: "#ed9579",
   pink: "#db8eb9",
   red: "#f07c7c",
} as const;
export type Tone = keyof typeof tones;
export const toneNames = Object.keys(tones) as Tone[];

export const tagTones: readonly Tone[] = ["lavender", "blue", "mint", "gold", "coral", "pink"];
export const defaultTagColor: string = tones.lavender;

export function toneLabel(tone: Tone): string {
   return tone[0]!.toUpperCase() + tone.slice(1);
}

export function hexHue(hex: string): number {
   const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255) as [number, number, number];
   const max = Math.max(r, g, b),
      chroma = max - Math.min(r, g, b);
   if (!chroma) return NaN;
   const hue = max === r ? (g - b) / chroma : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
   return Math.round((hue * 60 + 360) % 360);
}
