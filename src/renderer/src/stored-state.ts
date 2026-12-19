import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

// Storage can be unavailable, full or hold something old. The value then still works for the session.
export function readStored<T>(key: string, parse: (raw: string | null) => T): T {
   try {
      return parse(localStorage.getItem(key));
   } catch {
      return parse(null);
   }
}

export function writeStored(key: string, value: string): void {
   try {
      localStorage.setItem(key, value);
   } catch {
      /* Kept for this session only. */
   }
}

export const parseStrings =
   (fallback: string[]) =>
   (raw: string | null): string[] => {
      const stored: unknown = raw === null ? null : JSON.parse(raw);
      return Array.isArray(stored) && stored.every((item): item is string => typeof item === "string") ? stored : fallback;
   };

/** `parse` and `serialize` should be stable, or the value is stored on every render. */
export function useStoredState<T>(key: string, parse: (raw: string | null) => T, serialize: (value: T) => string): [T, Dispatch<SetStateAction<T>>] {
   const [value, setValue] = useState(() => readStored(key, parse));
   useEffect(() => writeStored(key, serialize(value)), [key, value, serialize]);
   return [value, setValue];
}
