import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";

const valid = /^[\x21-\x7e]{1,512}$/;

/**
 * Keeps the Wayland screen portal's restore token beside the profile, outside preferences, so
 * diagnostics never export it. A missing or damaged file only means the picker asks again.
 */
export function portalTokenStore(
   file: string,
   onError: (message: string) => void = () => undefined
): { read: () => string; write: (token: string) => void; clear: () => Promise<void> } {
   let cached: string | null = null;
   return {
      read: () => {
         if (cached !== null) return cached;
         try {
            const stored = readFileSync(file, "utf8").trim();
            cached = valid.test(stored) ? stored : "";
         } catch {
            cached = "";
         }
         return cached;
      },
      write: (token) => {
         if (!valid.test(token) || token === cached) return;
         cached = token;
         writeFile(file, token, { mode: 0o600 }).catch((error: unknown) =>
            onError(`portal: couldn't keep the screen choice: ${error instanceof Error ? error.message : String(error)}`)
         );
      },
      clear: async () => {
         cached = "";
         await rm(file, { force: true });
      },
   };
}
