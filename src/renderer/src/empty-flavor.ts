export const emptyTitles = {
   library: "No clips yet",
   folder: "This folder is empty",
   player: "Pick a clip, any clip",
} as const;

export function noMatchTitle(query: string): string {
   const words = query.split(/\s+/).filter(Boolean);
   if (words.length > 50 || words.some((word) => word.length > 50)) return "bro stop";
   return `Nothing matches "${query}"`;
}
