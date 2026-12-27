import { describe, expect, it } from "vitest";
import { synchronizeLegacyAudio } from "../shared/audio-model";
import { defaultPreferences } from "../shared/defaults";
import { keepPreviousVersion, mergePreferenceChanges, readPreferences, splitHeldPreferences, writePreferences } from "./preferences";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { notificationActions } from "../shared/notifications";
describe("recording settings boundaries", () => {
   it("merges an autosave at write time without overwriting another queued edit", () => {
      const before = { ...defaultPreferences, collection: "clips", notificationCaptureSound: true };
      const draft = { ...before, clipSeconds: 74 };
      const afterExternalWrite = { ...before, notificationCaptureSound: false, shareSizeMB: 35 };
      expect(mergePreferenceChanges(afterExternalWrite, draft, ["clipSeconds"])).toMatchObject({
         clipSeconds: 74,
         notificationCaptureSound: false,
         shareSizeMB: 35,
      });
      expect(mergePreferenceChanges(afterExternalWrite, draft, undefined)).toEqual(draft);
      expect(() => mergePreferenceChanges(afterExternalWrite, draft, ["unrecognized-setting"])).toThrow();
   });
});
describe("settings held during capture", () => {
   const current = mergePreferenceChanges(defaultPreferences, { ...defaultPreferences, collection: "C:/Clips" }, undefined);
   const value = { ...current, clipSeconds: 90, shareSizeMB: 30, collection: "C:/Other" };
   const merge = (keys: Array<keyof typeof current>) => mergePreferenceChanges(current, value, keys);
   const keys: Array<keyof typeof current> = ["clipSeconds", "shareSizeMB", "collection"];
   it("applies changes that restart capture, holding only the collection while saves run", () => {
      expect(splitHeldPreferences(current, merge, keys, { starting: false, running: true, busy: true })).toEqual({
         applied: ["clipSeconds", "shareSizeMB"],
         deferred: ["collection"],
      });
      expect(splitHeldPreferences(current, merge, keys, { starting: false, running: true, busy: false })).toEqual({ applied: keys, deferred: [] });
   });
});
describe("reading damaged settings", () => {
   it("resets only the settings it can't read and drops ones it doesn't know", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-repair-"));
      try {
         const file = join(root, "preferences.json");
         await writeFile(
            file,
            JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 45, discordPresence: "recording", shareSizeMB: -1, fromNewerVersion: true })
         );
         const read = await readPreferences(file, root);
         expect(read.clipSeconds).toBe(45);
         expect(read.discordPresence).toBe(defaultPreferences.discordPresence);
         expect(read.shareSizeMB).toBe(defaultPreferences.shareSizeMB);
         expect(read).not.toHaveProperty("fromNewerVersion");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps the other shortcuts when a newer version stored one it doesn't know", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-newer-"));
      try {
         const file = join(root, "preferences.json");
         const newer = JSON.stringify({ ...defaultPreferences, collection: root, shortcuts: { mutePlayback: "N", fromNewerVersion: "Alt+N" } });
         await Promise.all([writeFile(file, newer), writeFile(`${file}.bak`, newer)]);
         expect((await readPreferences(file, root)).shortcuts).toEqual({ mutePlayback: "N" });
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("prefers a valid backup, and starts over only when nothing is readable", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-repair-"));
      try {
         const file = join(root, "preferences.json");
         await writeFile(file, JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 45, shareSizeMB: -1 }));
         await writeFile(`${file}.bak`, JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 30 }));
         expect((await readPreferences(file, root)).clipSeconds).toBe(30);
         await writeFile(`${file}.bak`, "{");
         expect((await readPreferences(file, root)).clipSeconds).toBe(45);
         await writeFile(file, "not json");
         expect(await readPreferences(file, root)).toEqual({ ...defaultPreferences, collection: root });
         expect(await readFile(`${file}.damaged`, "utf8")).toBe("not json");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps the last change over an older backup after going back a version", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-downgrade-"));
      try {
         const file = join(root, "preferences.json");
         await writeFile(file, JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 45, fromNewerVersion: true }));
         await writeFile(`${file}.bak`, JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 30 }));
         expect((await readPreferences(file, root)).clipSeconds).toBe(45);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("never starts over because the settings can't be opened", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-locked-"));
      try {
         // A folder in its place fails to read like a locked file does.
         await mkdir(join(root, "preferences.json"));
         await expect(readPreferences(join(root, "preferences.json"), root)).rejects.toThrow("can't read its settings");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps the settings from before an update through later saves", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preference-update-"));
      try {
         const file = join(root, "preferences.json");
         await keepPreviousVersion(file);
         const before = JSON.stringify({ ...defaultPreferences, collection: root, clipSeconds: 45 });
         await writeFile(file, before);
         await keepPreviousVersion(file);
         for (const clipSeconds of [50, 60, 70]) await writePreferences(file, { ...defaultPreferences, collection: root, clipSeconds });
         expect(await readFile(`${file}.pre-update`, "utf8")).toBe(before);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});
describe("first setup", () => {
   it("records the microphone setup leaves on, and keeps one turned off muted", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-first-setup-"));
      try {
         const fresh = await readPreferences(join(root, "preferences.json"), join(root, "clips"));
         const finish = (microphone: boolean) =>
            synchronizeLegacyAudio(
               fresh,
               mergePreferenceChanges(fresh, { ...fresh, microphone, microphoneMuted: !microphone, setupComplete: true }, undefined)
            );
         const muted = (microphone: boolean) => finish(microphone).audioSources.find((source) => source.kind === "input")?.muted;
         expect(muted(true)).toBe(false);
         expect(muted(false)).toBe(true);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});
describe("overlapping clip choice", () => {
   it("keeps the behavior of the retired overlap toggle and saves normally on new installs", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-overlap-migration-"));
      try {
         const file = join(root, "preferences.json");
         const legacy: Record<string, unknown> = { ...defaultPreferences, collection: root };
         delete legacy["overlapClips"];
         for (const [avoidOverlap, expected] of [
            [true, "trim"],
            [false, "keep"],
            [undefined, "keep"],
         ] as const) {
            await writeFile(file, JSON.stringify({ ...legacy, ...(avoidOverlap === undefined ? {} : { avoidOverlap }) }));
            const value = await readPreferences(file, root);
            expect(value.overlapClips).toBe(expected);
            expect(value).not.toHaveProperty("avoidOverlap");
         }
         await writeFile(file, JSON.stringify({ ...legacy, avoidOverlap: true, overlapClips: "merge" }));
         expect((await readPreferences(file, root)).overlapClips).toBe("merge");
         expect((await readPreferences(join(root, "missing.json"), root)).overlapClips).toBe("keep");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});
describe("preference persistence recovery", () => {
   it("migrates and backs up old global notification choices without resetting the collection", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-notification-migration-"));
      try {
         const file = join(root, "preferences.json");
         const legacy: Record<string, unknown> = { ...defaultPreferences, collection: root, clipSeconds: 95, notifications: "off", sound: false };
         for (const keys of Object.values(notificationActions)) {
            if ("banner" in keys) delete legacy[keys.banner];
            if ("sound" in keys) delete legacy[keys.sound];
         }
         await writeFile(file, JSON.stringify(legacy));
         const migrated = await readPreferences(file, root);
         expect(migrated).toMatchObject({
            collection: root,
            clipSeconds: 95,
            notificationCaptureBanner: false,
            notificationSaveSound: false,
            notificationErrorBanner: true,
         });
         await writePreferences(file, { ...migrated, notificationCaptureBanner: true });
         expect(JSON.parse(await readFile(`${file}.bak`, "utf8"))).toMatchObject({ notifications: "off", sound: false });
         await writeFile(file, "damaged");
         expect(await readPreferences(file, root)).toMatchObject({
            collection: root,
            clipSeconds: 95,
            notificationCaptureBanner: false,
            notificationErrorBanner: true,
         });
      } finally {
         await rm(root, { force: true, recursive: true });
      }
   });
   it("uses the chosen collection for missing fields and recovers a damaged primary from backup", async () => {
      const root = await mkdtemp(join(tmpdir(), "acroclip-preferences-"));
      const path = join(root, "preferences.json");
      try {
         await writeFile(
            path,
            JSON.stringify({ sound: false, updateCheck: false, shortcut: "Control+Shift+F8", shortcuts: { toggleRecording: "Control+Shift+F9" } })
         );
         const initial = await readPreferences(path, root);
         expect(initial.collection).toBe(root);
         expect(initial).not.toHaveProperty("updateCheck");
         expect(initial.notificationCaptureSound).toBe(false);
         expect(initial.shortcut).toBe("Control+Shift+F8");
         expect(initial.shortcuts.toggleRecording).toBe("Control+Shift+F9");
         await writePreferences(path, initial);
         await writePreferences(path, { ...initial, notificationCaptureSound: true });
         await writeFile(path, "damaged");
         const recovered = await readPreferences(path, root);
         expect(recovered.notificationCaptureSound).toBe(false);
         await writePreferences(path, recovered);
         expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ collection: root, notificationCaptureSound: false });
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});
