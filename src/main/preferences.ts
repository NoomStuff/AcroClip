import { mkdir, readFile, rename, open, copyFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Preferences } from "../shared/types";
import { defaultPreferences } from "../shared/defaults";
import { migrateAudioSources } from "../shared/audio-model";
export { requiresCaptureRestart } from "../shared/capture-restart";
import type { AdditionalAudioSource } from "../shared/types";
import { applyRecordingPreset } from "../shared/recording-presets";
import { releaseTakenDefaults } from "../shared/shortcuts";
import { preferencesSchema } from "../shared/validation";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { errorText } from "./error-message";
import { missingFile } from "./file-ops";
import { migrateNotificationPreferences } from "../shared/notifications";
function parsePreferences(value: unknown): Preferences {
   const result = preferencesSchema.safeParse(value);
   if (!result.success) throw new Error(result.error.issues[0]?.message ?? "Check your settings.");
   return result.data;
}
export function mergePreferenceChanges(current: Preferences, value: unknown, changedKeys: unknown): Preferences {
   const incoming = parsePreferences(value);
   if (changedKeys === undefined) return incoming;
   const keys = z.array(preferencesSchema.keyof()).max(100).parse(changedKeys);
   const merged = { ...current };
   for (const key of keys) Object.assign(merged, { [key]: incoming[key] });
   return parsePreferences(merged);
}
function migrateOverlapPreference(stored: Record<string, unknown>): Partial<Preferences> {
   const { avoidOverlap, ...rest } = stored;
   if (rest["overlapClips"] !== undefined) return rest as Partial<Preferences>;
   return { ...rest, overlapClips: avoidOverlap === true ? "trim" : "keep" } as Partial<Preferences>;
}
function dropRetiredPreferences(stored: Partial<Preferences>): Partial<Preferences> {
   const rest: Partial<Preferences> & { stats?: unknown; updateCheck?: unknown } = { ...stored };
   delete rest.stats;
   delete rest.updateCheck;
   return rest;
}
function keepFolderLayout(stored: Partial<Preferences>): Partial<Preferences> {
   return stored.folderLayout === undefined ? { ...stored, folderLayout: "flat" } : stored;
}
function migrateStoredPreferences(stored: unknown): Partial<Preferences> {
   return keepFolderLayout(dropRetiredPreferences(migrateOverlapPreference(migrateNotificationPreferences(stored))));
}
function repairPreferences(candidate: Record<string, unknown>, collection: string): Preferences {
   const defaults: Record<string, unknown> = { ...defaultPreferences, collection };
   let repaired = { ...candidate };
   // Each pass fixes at least one key, so this ends within one pass per key.
   for (let pass = 0; pass <= Object.keys(repaired).length; pass++) {
      const result = preferencesSchema.safeParse(repaired);
      if (result.success) return result.data;
      const next = { ...repaired };
      for (const issue of result.error.issues) {
         if (issue.code === "unrecognized_keys" && issue.path.length === 0) for (const key of issue.keys) delete next[key];
         else if (typeof issue.path[0] === "string" && issue.path[0] in defaults) next[issue.path[0]] = defaults[issue.path[0]];
         else throw result.error;
      }
      repaired = next;
   }
   return preferencesSchema.parse(repaired);
}
export async function readPreferences(path: string, collection: string): Promise<Preferences> {
   const files = [path, `${path}.bak`];
   const texts = await Promise.all(files.map(readSettled));
   for (const repair of [false, true])
      for (const text of texts) {
         if (text === undefined) continue;
         try {
            return parseStoredPreferences(text, collection, repair);
         } catch {
            /* Try the backup, then the same files with their bad settings reset. */
         }
      }
   // The next save replaces both files, so what couldn't be read stays around under another name.
   for (const [index, file] of files.entries()) if (texts[index] !== undefined) await copyFile(file, `${file}.damaged`).catch(() => undefined);
   return preferencesSchema.parse({ ...defaultPreferences, collection });
}
/** Waits out a file that is locked for a moment, as by a virus scan. Starting without it would replace the settings with defaults. */
async function readSettled(file: string): Promise<string | undefined> {
   for (let attempt = 1; ; attempt++) {
      try {
         return await readFile(file, "utf8");
      } catch (error) {
         if (missingFile(error)) return undefined;
         if (attempt === 10) throw new Error(`AcroClip can't read its settings: ${errorText(error)}`, { cause: error });
         await delay(200);
      }
   }
}
/** Removes the settings with every copy kept of them. */
export async function removePreferences(path: string): Promise<void> {
   for (const suffix of ["", ".bak", ".pre-update", ".damaged", ".bak.damaged"]) await rm(`${path}${suffix}`, { force: true });
}
/** Keeps the settings as the previous version left them. The usual backup holds only the last change. */
export async function keepPreviousVersion(path: string): Promise<void> {
   await copyFile(path, `${path}.pre-update`).catch((error: unknown) => {
      if (!missingFile(error)) throw error;
   });
}
function parseStoredPreferences(text: string, collection: string, repair: boolean): Preferences {
   const stored: unknown = JSON.parse(text);
   const legacy = migrateStoredPreferences(stored);
   const candidatePreferences = { ...defaultPreferences, collection, ...legacy };
   if (legacy.audioSourcesVersion !== 2) {
      candidatePreferences.audioSources = migrateAudioSources(candidatePreferences, (legacy.audioSources as AdditionalAudioSource[]) ?? []);
      candidatePreferences.audioSourcesVersion = 2;
   }
   const parsed = repair ? repairPreferences(candidatePreferences, collection) : preferencesSchema.strip().parse(candidatePreferences);
   const migrated =
      typeof stored === "object" && stored && !("recordingPresetVersion" in stored) && parsed.quality !== "custom"
         ? applyRecordingPreset(parsed, parsed.quality)
         : parsed;
   if (typeof stored === "object" && stored && !("resolutionLimit" in stored)) {
      migrated.resolutionLimit =
         migrated.quality === "custom"
            ? Math.min(migrated.customWidth, migrated.customHeight)
            : migrated.quality === "low"
              ? 720
              : migrated.quality === "high"
                ? 1440
                : 1080;
   }
   if (migrated.quality === "high" && migrated.customCQ === 18) migrated.customCQ = 20;
   return releaseTakenDefaults(migrated, process.platform === "darwin");
}
export async function writePreferences(path: string, value: Preferences): Promise<void> {
   const parsed = preferencesSchema.parse(value);
   await mkdir(dirname(path), { recursive: true });
   const temporary = `${path}.${randomUUID()}.tmp`;
   try {
      const handle = await open(temporary, "wx");
      try {
         await handle.writeFile(JSON.stringify(parsed, null, 2));
         await handle.sync();
      } finally {
         await handle.close();
      }
      try {
         preferencesSchema.strip().parse(migrateStoredPreferences(JSON.parse(await readFile(path, "utf8"))));
         await copyFile(path, `${path}.bak`);
      } catch (error) {
         if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError) && !(error instanceof Error && error.name === "ZodError"))
            throw error;
      }
      await rename(temporary, path);
   } finally {
      await rm(temporary, { force: true });
   }
}
export interface PreferenceCapture {
   starting: boolean;
   running: boolean;
   busy: boolean;
}
export function splitHeldPreferences(
   current: Preferences,
   merge: (applied: Array<keyof Preferences>) => Preferences,
   keys: readonly (keyof Preferences)[],
   capture: PreferenceCapture
): { applied: Array<keyof Preferences>; deferred: Array<keyof Preferences> } {
   if (capture.starting) return { applied: [], deferred: [...keys] };
   const applied: Array<keyof Preferences> = [];
   const deferred: Array<keyof Preferences> = [];
   for (const key of keys) {
      const next = merge([...applied, key]);
      if (capture.busy && (next.collection !== current.collection || next.folderLayout !== current.folderLayout)) deferred.push(key);
      else applied.push(key);
   }
   return { applied, deferred };
}
