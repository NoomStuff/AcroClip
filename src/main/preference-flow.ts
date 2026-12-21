import { resolve } from "node:path";
import { systemPreferences } from "electron";
import type { AppState, AutosaveResult, CaptureSource, Preferences } from "../shared/types";
import { synchronizeLegacyAudio } from "../shared/audio-model";
import { needsMicrophonePermission } from "../shared/audio-policy";
import { captureSourceFor, screenPlacement } from "../shared/capture-policy";
import { bindingFor, clipLengthLabel, globalShortcutProblem, shortcutConflict, shortcutRegistry } from "../shared/shortcuts";
import type { AppNotices } from "./app-notices";
import type { CapturePresence } from "./capture-presence";
import type { CaptureSession } from "./capture-session";
import type { CaptureSources } from "./capture-sources";
import type { CollectionService } from "./collection";
import type { LogLevel } from "./diagnostics";
import { errorMessage } from "./error-message";
import type { GlobalShortcuts } from "./global-shortcuts";
import { mergePreferenceChanges, readPreferences, requiresCaptureRestart, splitHeldPreferences, writePreferences, type PreferenceCapture } from "./preferences";
import type { Recorder } from "./recorder";
import { isValidShortcut } from "./safety";
import type { StatsLog } from "./stats";
import type { UsageTracking } from "./usage-tracking";

export interface PreferenceFlowOptions {
   path: string;
   session: Pick<CaptureSession, "starting" | "settled" | "capturing" | "beginRestart" | "finishRestart">;
   recorder: Pick<Recorder, "status" | "setAudio" | "updatePreferences" | "close" | "switchSource">;
   collections: Pick<CollectionService, "root" | "pendingJobs" | "open">;
   sources: Pick<CaptureSources, "cached" | "recent" | "list" | "invalidate">;
   shortcuts: Pick<GlobalShortcuts, "install">;
   notices: Pick<AppNotices, "notice" | "send" | "refreshVisibility" | "recording">;
   presence: Pick<CapturePresence, "update">;
   usage: Pick<UsageTracking, "endCapture" | "windowVisible">;
   stats: Pick<StatsLog, "flush" | "record">;
   applyStartup: (enabled: boolean) => Promise<void>;
   windowShown: () => boolean;
   /** The capture source changed, so a live preview of the old one ends. */
   sourceChanged: () => void;
   extraClipsChanged: () => void;
   cleanUp: () => void;
   changed: () => void;
   state: () => AppState;
   log: (message: string, level?: LogLevel) => void;
}

const changedKeys = (next: Preferences, previous: Preferences) =>
   (Object.keys(next) as Array<keyof Preferences>).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(previous[key]));

export async function ensureMicrophoneAccess(value: Preferences): Promise<void> {
   if (process.platform === "darwin" && needsMicrophonePermission(value) && systemPreferences.getMediaAccessStatus("microphone") !== "granted") {
      if (!(await systemPreferences.askForMediaAccess("microphone")))
         throw new Error("Allow microphone access in System Settings, or mute microphone sources.");
   }
}

/** Applies preference changes one at a time, with what each needs: restarting capture, opening a collection, or waiting until capture allows it. */
export class PreferenceFlow {
   private loadedValue: Preferences | undefined;
   private writes: Promise<unknown> = Promise.resolve();
   private pending: Partial<Preferences> = {};
   private applyingPending = false;
   private readonly options: PreferenceFlowOptions;

   constructor(options: PreferenceFlowOptions) {
      this.options = options;
   }

   async load(defaultCollection: string): Promise<Preferences> {
      this.loadedValue = await readPreferences(this.options.path, defaultCollection);
      return this.loadedValue;
   }

   get loaded(): boolean {
      return this.loadedValue !== undefined;
   }

   get value(): Preferences {
      return this.current;
   }

   private get current(): Preferences {
      if (!this.loadedValue) throw new Error("Settings haven't loaded yet.");
      return this.loadedValue;
   }

   private set current(value: Preferences) {
      this.loadedValue = value;
   }

   /** Changes that wait for capture to allow them. */
   get held(): Partial<Preferences> {
      return this.pending;
   }

   /** Waits for preference changes in progress, whatever their outcome. */
   async settled(): Promise<void> {
      await this.writes.catch(() => undefined);
   }

   apply(value: unknown, keys: unknown, options: { restartCapture?: boolean } = {}): Promise<AppState> {
      return this.change(() => synchronizeLegacyAudio(this.current, mergePreferenceChanges(this.current, value, keys)), options);
   }

   change(build: (capture: PreferenceCapture) => Preferences, options: { restartCapture?: boolean } = {}): Promise<AppState> {
      let restarted = false;
      const operation = this.writes
         .catch(() => undefined)
         .then(async () => {
            // A change made while capture starts applies to the started capture, by switching or restarting it.
            await this.options.session.settled();
            const previous = this.current;
            const capture = this.capture();
            const next = this.withCaptureSource(build(capture));
            const restart = this.validate(next, previous, capture, options.restartCapture === true);
            const rollbackShortcuts = this.options.shortcuts.install(next, previous);
            const sourceChanged =
               next.sourceId !== previous.sourceId ||
               next.sourceKind !== previous.sourceKind ||
               next.desktopFallback !== previous.desktopFallback ||
               JSON.stringify(next.customGames) !== JSON.stringify(previous.customGames);
            const openCollection = next.setupComplete && (next.collection !== previous.collection || !this.options.collections.root);
            try {
               if (needsMicrophonePermission(next) && !needsMicrophonePermission(previous)) await ensureMicrophoneAccess(next);
               if (restart) {
                  this.options.log(`preferences: restarting capture to apply ${changedKeys(next, previous).join(", ")}`);
                  restarted = true;
                  await this.options.session.beginRestart();
               }
               if (openCollection) await this.openCollection(next.collection);
               if (this.options.session.capturing && sourceChanged) await this.switchSource(next, await this.sourcesFor(next));
               if (next.startWithOS !== previous.startWithOS) await this.options.applyStartup(next.startWithOS);
               if (this.options.session.capturing) await this.applyAudio(next);
               await writePreferences(this.options.path, next);
            } catch (error) {
               rollbackShortcuts();
               await this.rollback(next, previous, { openCollection, sourceChanged });
               throw error;
            }
            await this.commit(next, previous);
            return this.options.state();
         });
      this.writes = operation;
      void operation
         .catch(() => undefined)
         .then(() => {
            if (restarted) this.options.session.finishRestart();
         });
      return operation;
   }

   async autosave(value: unknown, keys: Array<keyof Preferences>): Promise<AutosaveResult> {
      let deferred: Array<keyof Preferences> = [];
      const result = await this.change(
         (capture) => {
            const incoming = mergePreferenceChanges(this.current, value, keys);
            const merge = (applied: Array<keyof Preferences>) => synchronizeLegacyAudio(this.current, mergePreferenceChanges(this.current, value, applied));
            const split = splitHeldPreferences(this.current, merge, keys, capture);
            deferred = split.deferred;
            const pending: Partial<Preferences> = { ...this.pending };
            for (const key of keys) {
               if (deferred.includes(key)) Object.assign(pending, { [key]: incoming[key] });
               else delete pending[key];
            }
            this.pending = pending;
            return merge(split.applied);
         },
         { restartCapture: true }
      );
      if (deferred.length) this.options.log(`preferences: ${deferred.join(", ")} wait for capture to allow them`);
      return { state: result, deferred };
   }

   /** Applies held changes once capture allows them. */
   applyHeld(): void {
      const keys = Object.keys(this.pending) as Array<keyof Preferences>;
      if (!keys.length || this.applyingPending || this.options.session.starting) return;
      const value = { ...this.current, ...this.pending };
      const merge = (applied: Array<keyof Preferences>) => synchronizeLegacyAudio(this.current, mergePreferenceChanges(this.current, value, applied));
      if (!splitHeldPreferences(this.current, merge, keys, this.capture()).applied.length) return;
      this.applyingPending = true;
      void this.autosave(value, keys)
         .then(({ deferred }) => {
            this.options.notices.send({ type: "notice-clear", key: "held-settings" });
            if (!deferred.length) this.options.log(`preferences: applied ${keys.join(", ")} once capture allowed them`);
         })
         .catch((error: unknown) => {
            this.pending = {};
            this.options.changed();
            this.options.notices.notice(`Couldn't apply settings changed during capture. ${errorMessage(error)}`, true, "info", "action", {
               key: "held-settings",
            });
         })
         .finally(() => {
            this.applyingPending = false;
         });
   }

   /** Learns the exact source capture found for the chosen screen or app, so it is found again after the desktop changes. */
   rememberCaptureSource(available: CaptureSource[]): void {
      const preferences = this.current;
      const source = captureSourceFor(available, preferences);
      let next: Preferences | undefined;
      if (preferences.sourceKind === "screen" && source) {
         // A missing monitor can leave the numbered ID on another screen, so only an unset placement is learned here.
         const sourceScreen = preferences.sourceScreen || screenPlacement(source);
         if (source.id !== preferences.sourceId || sourceScreen !== preferences.sourceScreen) next = { ...preferences, sourceId: source.id, sourceScreen };
      } else if (
         preferences.sourceKind === "app" &&
         source?.applicationId &&
         (source.id !== preferences.sourceId || source.applicationId !== preferences.sourceApplicationId)
      )
         next = {
            ...preferences,
            sourceId: source.id,
            sourceApplicationId: source.applicationId,
            sourceApplicationName: source.applicationName ?? source.name,
         };
      if (!next) return;
      this.current = next;
      const written = next;
      this.writes = this.writes.catch(() => undefined).then(() => writePreferences(this.options.path, written));
      this.options.recorder.updatePreferences(written);
      this.options.changed();
   }

   capture(): PreferenceCapture {
      const status = this.options.recorder.status;
      return {
         starting: this.options.session.starting,
         running: status.state !== "stopped" && status.state !== "error",
         busy: status.pendingSaves > 0 || this.options.collections.pendingJobs.length > 0,
      };
   }

   /** Returns whether capture must restart to apply the change, or throws why the change can't apply. */
   private validate(next: Preferences, previous: Preferences, capture: PreferenceCapture, restartAllowed: boolean): boolean {
      if (!next.collection.trim()) throw new Error("Choose a collection folder.");
      if (next.shortcut && !isValidShortcut(next.shortcut)) throw new Error("That key combination isn't supported. Try a letter, number or function key.");
      if (next.collection !== previous.collection && (this.options.recorder.status.pendingSaves || this.options.collections.pendingJobs.length))
         throw new Error("Wait for clips and shareables to finish saving before changing the collection folder.");
      const restart = capture.running && (requiresCaptureRestart(previous, next) || next.collection !== previous.collection);
      if (restart && !restartAllowed) throw new Error("Stop capturing to apply these changes. Footage you haven't saved will be discarded.");
      const conflict = shortcutConflict(next, process.platform === "darwin");
      if (conflict) throw new Error(conflict);
      for (const item of shortcutRegistry) {
         const key = bindingFor(next, item.id);
         if (key && !isValidShortcut(key)) throw new Error(`Choose a valid shortcut for ${item.label}.`);
         const problem = item.scope === "global" && key !== bindingFor(previous, item.id) ? globalShortcutProblem(key) : null;
         if (problem) throw new Error(problem);
      }
      for (const length of next.extraClips) {
         if (length.seconds > next.clipSeconds) throw new Error("Other clip lengths can't be longer than the main one.");
         if (length.shortcut && !isValidShortcut(length.shortcut)) throw new Error(`Choose a valid shortcut for ${clipLengthLabel(length.seconds)}.`);
         const problem = previous.extraClips.some((saved) => saved.shortcut === length.shortcut) ? null : globalShortcutProblem(length.shortcut);
         if (problem) throw new Error(problem);
      }
      return restart;
   }

   private withCaptureSource(next: Preferences): Preferences {
      const previous = this.current;
      const cached = this.options.sources.cached;
      if (next.sourceKind === "screen") {
         if (next.sourceId === previous.sourceId && next.sourceKind === previous.sourceKind) return next;
         const source = cached.find((item) => item.id === next.sourceId);
         return { ...next, sourceScreen: source ? screenPlacement(source) : "" };
      }
      if (next.sourceKind !== "app" || !next.sourceId) return next;
      if (next.sourceId === previous.sourceId && next.sourceApplicationId) return next;
      const source = cached.find((item) => item.id === next.sourceId);
      if (!source?.applicationId) return { ...next, sourceApplicationId: "", sourceApplicationName: "" };
      return { ...next, sourceApplicationId: source.applicationId, sourceApplicationName: source.applicationName ?? source.name };
   }

   private async openCollection(collection: string): Promise<void> {
      const { usage, stats } = this.options;
      usage.endCapture("collection");
      usage.windowVisible(false);
      await stats.flush();
      await this.options.collections.open(collection);
      usage.windowVisible(this.options.windowShown());
   }

   /** Listing starts a helper process, so a switch reuses the list the choice was made from. */
   private async sourcesFor(value: Preferences): Promise<CaptureSource[]> {
      const { recent } = this.options.sources;
      return value.sourceKind !== "auto" && captureSourceFor(recent, value) ? recent : this.options.sources.list();
   }

   private async switchSource(value: Preferences, sources: CaptureSource[]): Promise<void> {
      const notices = this.options.notices.recording;
      notices.switching(value.sourceKind);
      this.options.changed();
      try {
         await this.options.recorder.switchSource(value, sources);
      } finally {
         notices.switched();
         this.options.changed();
      }
   }

   private async applyAudio(value: Preferences): Promise<void> {
      for (const source of value.audioSources.filter((item) => item.enabled))
         await this.options.recorder.setAudio({ source: source.id, volume: source.volume, muted: source.muted, filters: source.filters });
   }

   private async rollback(next: Preferences, previous: Preferences, changes: { openCollection: boolean; sourceChanged: boolean }): Promise<void> {
      const report = (error: unknown) => this.options.notices.notice(errorMessage(error), true, "info", "action");
      const { session, collections } = this.options;
      if (changes.openCollection && previous.setupComplete && collections.root !== resolve(previous.collection))
         await collections.open(previous.collection).catch(report);
      if (session.capturing && changes.sourceChanged) await this.switchSource(previous, this.options.sources.cached).catch(report);
      if (next.startWithOS !== previous.startWithOS) await this.options.applyStartup(previous.startWithOS).catch(report);
      if (session.capturing)
         for (const source of previous.audioSources.filter((item) => item.enabled))
            await this.options.recorder
               .setAudio({ source: source.id, volume: source.volume, muted: source.muted, filters: source.filters })
               .catch(() => undefined);
   }

   private async commit(next: Preferences, previous: Preferences): Promise<void> {
      if (next.sourceId !== previous.sourceId || next.sourceKind !== previous.sourceKind) this.options.sourceChanged();
      const changed = changedKeys(next, previous);
      this.current = next;
      if (changed.includes("systemPicker")) {
         await this.options.recorder.close();
         this.options.sources.invalidate();
      }
      this.options.notices.refreshVisibility();
      if (changed.length) this.options.stats.record({ type: "settings", keys: changed.slice(0, 80) });
      this.options.recorder.updatePreferences(next);
      this.options.presence.update();
      if (changed.includes("extraClips")) this.options.extraClipsChanged();
      if (changed.includes("cleanupDays") || changed.includes("collection")) this.options.cleanUp();
      this.options.changed();
   }
}
