interface LibraryWorkState {
   capturing: boolean;
   background: boolean;
   processors: number;
}

export function libraryWorkers({ capturing, background, processors }: LibraryWorkState): number {
   if (capturing || background) return 1;
   return Math.max(2, Math.min(8, Math.floor(processors / 2)));
}

/** Threads for x264, where 0 uses every processor: someone waits for a foreground encode, while a background one leaves the rest to games. */
export function encoderThreads({ background, processors }: Omit<LibraryWorkState, "capturing">): number {
   return background ? Math.max(2, Math.floor(processors / 4)) : 0;
}
