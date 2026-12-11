export interface LibraryWorkState {
   capturing: boolean;
   background: boolean;
   processors: number;
}

export function libraryWorkers({ capturing, background, processors }: LibraryWorkState): number {
   if (capturing || background) return 1;
   return Math.max(2, Math.min(8, Math.floor(processors / 2)));
}

// Foreground encodes use every processor since someone is waiting; background ones leave a quarter to games.
export function shareableThreads({ background, processors }: Omit<LibraryWorkState, "capturing">): number {
   return background ? Math.max(2, Math.floor(processors / 4)) : 0;
}
