import { useSyncExternalStore } from "react";

const storageKey = "acroclip.layout.recording.verticalMixer";
const listeners = new Set<() => void>();
let vertical = (() => {
   try {
      return localStorage.getItem(storageKey) === "true";
   } catch {
      return false;
   }
})();

export function setVerticalMixer(next: boolean): void {
   vertical = next;
   try {
      localStorage.setItem(storageKey, String(next));
   } catch {}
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
