import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "./stored-state";

const storageKey = "acroclip.layout.recording.verticalMixer";
const listeners = new Set<() => void>();
let vertical = readStored(storageKey, (raw) => raw === "true");

export function setVerticalMixer(next: boolean): void {
   vertical = next;
   writeStored(storageKey, String(next));
   listeners.forEach((listener) => listener());
}

export function useVerticalMixer(): boolean {
   return useSyncExternalStore(
      (listener) => {
         listeners.add(listener);
         return () => listeners.delete(listener);
      },
      () => vertical
   );
}
