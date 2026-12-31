import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import type { ApplicationArtwork, CaptureSource, Clip, Preferences, SavingClip, SourceKind } from "../shared/types";
import { bufferedCaptureSource } from "../shared/capture-policy";
import { shareableTargetAllowed } from "../shared/shareable-target";
import { clipLength, saveOutcomeNotice, savingNotice, type SaveOutcome } from "../shared/save-outcome";
import type { SaveTrigger } from "../shared/stats";
import { normalizeApplicationLabel } from "../shared/application-label";
import { bannerArtwork, type AppNotices } from "./app-notices";
import { shareableFailed } from "./notice-routing";
import type { CapturePresence } from "./capture-presence";
import type { CaptureSession } from "./capture-session";
import type { CollectionService, MergeOutcome } from "./collection";
import { withinRoot } from "./file-ops";
import type { LogLevel } from "./diagnostics";
import { libraryMessages } from "./library-messages";
import { errorMessage } from "./error-message";
import type { FeedbackDetails } from "./feedback";
import { footageWindow, mergeCandidate, type SavedFootage } from "./merge-policy";
import type { Recorder } from "./recorder";
import { recordingDestination, recordingSourceLabel, samePath } from "./safety";
import { SaveChain, type ChainSettled } from "./save-chain";
import { SaveFailure, SaveRefused } from "./save-failure";
import type { StatsLog } from "./stats";
import type { CaptureFootage, UsageTracking } from "./usage-tracking";

type Collections = Pick<
   CollectionService,
   | "root"
   | "clip"
   | "finishFileChanges"
   | "applicationFolder"
   | "registerRecording"
   | "untouched"
   | "cancelAutomaticShareables"
   | "mergeRecordings"
   | "createShareable"
>;

interface SaveFlowOptions {
   session: Pick<CaptureSession, "saveCheck" | "closing">;
   recorder: Pick<Recorder, "status" | "save" | "pendingSavePaths">;
   collections: Collections;
   sources: () => CaptureSource[];
   preferences: () => Preferences;
   presence: Pick<CapturePresence, "gameInFront" | "savedApplication" | "countClip">;
   usage: Pick<UsageTracking, "nextSessionClip" | "footageScreen">;
   /** The recording session this footage is from. */
   recordingSession: (footage: CaptureFootage) => number;
   checkStorage: (root: string) => void;
   stats: Pick<StatsLog, "record">;
   notices: Pick<AppNotices, "notice" | "send">;
   /** Whether the person looks at the window, which then reports merges itself. */
   attended: () => boolean;
   thumbnail: (url: string) => string;
   trash: (path: string) => Promise<void>;
   changed: () => void;
   log: (message: string, level?: LogLevel) => void;
}

interface SaveRequest {
   requestedAt: number;
   session: string;
   trigger: SaveTrigger;
   seconds: number;
   /** The clip with this save's footage from before the window changed size, which the next part joins. */
   earlierPart?: string;
   capture: { mode?: SourceKind; screen?: string; sessionClip?: number };
}

interface LandedCapture {
   previousFootage: boolean;
   secondsSinceCapture: number;
   /** Time the recorder cut out because the source was away, which makes the clip shorter than the time it spans. */
   gapSeconds: number;
   /** The clip that was asked for, when this is the part of it from before the window changed size. It lands right after. */
   earlierPartOf?: string;
   application?: ApplicationArtwork;
}

/** Takes a save from its request to the clip in the collection, including merging it into the clip before. */
export class SaveFlow {
   private savingClips: SavingClip[] = [];
   private readonly requests = new Map<string, SaveRequest>();
   /** What each save in progress should hold, by its id. */
   private readonly expected = new Map<string, SavedFootage>();
   private readonly chain: SaveChain<MergeOutcome & { sharesCancelled: boolean }>;
   private readonly options: SaveFlowOptions;
   private joins = new AbortController();

   constructor(options: SaveFlowOptions) {
      this.options = options;
      this.chain = new SaveChain(async (olderId, newerId) => {
         const sharesCancelled = await options.collections.cancelAutomaticShareables(olderId);
         const outcome = await options.collections.mergeRecordings(olderId, newerId, options.trash, this.joins.signal);
         options.changed();
         return { ...outcome, sharesCancelled };
      });
   }

   get saving(): SavingClip[] {
      return this.savingClips;
   }

   get merges(): ReadonlyMap<string, string> {
      return this.chain.merges;
   }

   get busy(): boolean {
      return this.savingClips.length > 0 || this.merging;
   }

   get merging(): boolean {
      return this.chain.busy;
   }

   /** For an exit. Joining parts takes a while and both are already saved, so that stops instead of holding the exit up. */
   mergesSettled(): Promise<void> {
      this.joins.abort();
      this.joins = new AbortController();
      return this.chain.idle();
   }

   /** Drops saving placeholders whose saves the recorder no longer has. */
   recorderChanged(): void {
      const pending = this.options.recorder.pendingSavePaths;
      const saving = this.savingClips.filter(({ path }) => !path || pending.some((pendingPath) => samePath(pendingPath, path)));
      if (saving.length === this.savingClips.length) return;
      this.savingClips = saving;
      this.options.changed();
   }

   async save(trigger: SaveTrigger, requested?: number): Promise<void> {
      const { preferences: current, recorder, collections, log } = this.options;
      const preferences = current();
      const seconds = Math.min(requested ?? preferences.clipSeconds, preferences.clipSeconds);
      const requestedAt = Date.now();
      const pressed = performance.now();
      const check = this.options.session.saveCheck();
      if (check.kind === "refused") throw new SaveRefused(check.message);
      if (check.kind === "off") {
         log(`save: ignored from ${trigger} because capture is off`);
         return;
      }
      if (!collections.root) throw new Error("The collection folder is still opening. Try saving again when it is available.");
      const saving = randomUUID();
      const footage = bufferedCaptureSource(recorder.status);
      const sources = this.options.sources();
      const picture = sources.find((source) => source.id === footage.id)?.thumbnail;
      const extended = this.expect(saving, requestedAt, seconds, preferences);
      this.savingClips = [
         ...this.savingClips,
         { id: saving, requestedAt, name: "", ...(picture && picture.length > 64 ? { thumbnail: picture } : {}), ...(extended ? { extends: extended } : {}) },
      ];
      try {
         this.options.notices.send({ type: "clip-action" });
         this.options.changed();
         const inFront = this.options.presence.gameInFront(footage);
         // Saves wait for file changes, since each second of waiting is lost from the clip's start.
         await collections.finishFileChanges();
         const application = await this.options.presence.savedApplication(
            footage,
            inFront,
            footageWindow(requestedAt, 0, Math.min(seconds, recorder.status.availableSeconds))
         );
         const captureLabel = normalizeApplicationLabel(
            footage.name || (preferences.sourceKind === "auto" ? "Game" : recordingSourceLabel(preferences, sources))
         );
         const applicationName = application?.name ?? captureLabel;
         const destination = recordingDestination(
            { ...preferences, collection: collections.root },
            footage.kind === "screen" ? captureLabel : applicationName,
            new Date(requestedAt),
            recorder.pendingSavePaths,
            collections.applicationFolder(application?.id, applicationName)
         );
         this.update(saving, { name: applicationName, ...(application?.icon ? { icon: application.icon } : {}) });
         try {
            mkdirSync(dirname(destination), { recursive: true });
         } catch (error) {
            throw existsSync(collections.root) ? error : new Error(libraryMessages.missing, { cause: error });
         }
         if (!withinRoot(collections.root, realpathSync(dirname(destination))))
            throw new Error("The capture folder points outside this collection. Choose another folder.");
         this.options.checkStorage(collections.root);
         const status = recorder.status;
         const session = this.footageSession();
         for (const path of this.requests.keys()) if (!recorder.pendingSavePaths.some((pending) => samePath(pending, path))) this.requests.delete(path);
         const sessionClip = this.options.usage.nextSessionClip();
         const screen = this.options.usage.footageScreen(footage);
         const capture = { mode: preferences.sourceKind, ...(screen ? { screen } : {}), ...(sessionClip ? { sessionClip } : {}) };
         this.requests.set(destination, { requestedAt, session, trigger, seconds, capture });
         const waited = Math.round(performance.now() - pressed);
         log(
            `save: requested by ${trigger}, ${seconds} s, ${status.availableSeconds.toFixed(1)} s available from ${footage.kind ?? "unknown"}${waited > 500 ? `, ${waited} ms after the shortcut` : ""}`
         );
         try {
            await recorder.save(
               destination,
               requestedAt,
               application,
               seconds,
               { mode: capture.mode, ...(screen ? { screen } : {}), trigger, session: this.options.recordingSession(footage) },
               performance.now() - pressed
            );
         } catch (error) {
            this.requests.delete(destination);
            throw error;
         }
         // Only now does the recorder list it, which is what keeps it from being pruned.
         this.update(saving, { path: destination });
         const previous = this.chain.previous;
         const extending =
            this.requests.size === 1
               ? mergeCandidate(
                    previous,
                    { clipId: "", session, ...footageWindow(requestedAt, 0, Math.min(seconds, status.availableSeconds)) },
                    { mode: preferences.overlapClips, clipSeconds: seconds, previousUntouched: !!previous && collections.untouched(previous.clipId) }
                 )
               : { merge: false as const };
         this.options.notices.notice(
            savingNotice(extending.merge ? extending.seconds : undefined, seconds === preferences.clipSeconds ? undefined : seconds),
            false,
            "saving",
            "native",
            { detail: applicationName },
            { open: { saving }, ...bannerArtwork(sources.find((source) => source.id === footage.id)?.thumbnail, application?.icon) }
         );
      } catch (error) {
         this.update(saving, null);
         log(`save: refused: ${errorMessage(error)}`, "error");
         throw new SaveFailure(errorMessage(error), { cause: error });
      }
   }

   /** A save the recorder finished: register the clip, then keep it or extend the clip before with it. */
   async landed(path: string, source: string, capture: LandedCapture): Promise<void> {
      const { collections, preferences: current } = this.options;
      const preferences = current();
      let clip: Clip;
      try {
         clip = await collections.registerRecording(path, source, capture.application, preferences.folderLayout === "application");
      } finally {
         if (!capture.earlierPartOf) this.savingClips = this.savingClips.filter((item) => !item.path || !samePath(item.path, path));
      }
      // The menu over a game learns about the clip and its merge at once, or it would show one more clip for a moment.
      try {
         this.keepOrExtend(clip, path, source, capture, preferences);
      } finally {
         this.options.changed();
      }
   }

   private keepOrExtend(clip: Clip, path: string, source: string, capture: LandedCapture, preferences: Preferences): void {
      const { collections, log } = this.options;
      const match = [...this.requests].find(([requested]) => samePath(requested, capture.earlierPartOf ?? path));
      if (match && !capture.earlierPartOf) this.requests.delete(match[0]);
      const request = match?.[1];
      const footage: SavedFootage = {
         clipId: clip.id,
         session: capture.previousFootage || capture.gapSeconds > 0 ? "" : (request?.session ?? ""),
         ...footageWindow(request?.requestedAt ?? Date.now(), capture.secondsSinceCapture, clip.duration),
         size: `${clip.width}x${clip.height}`,
      };
      log(
         `save: ready after ${request ? Date.now() - request.requestedAt : "?"} ms, ${clip.duration.toFixed(1)} s ending ${capture.secondsSinceCapture.toFixed(2)} s before the request, ${clip.width}x${clip.height}, ${clip.tracks.length} audio tracks, ${Math.round(clip.size / 1024)} KiB${capture.earlierPartOf ? ", from before the window changed size" : ""}${capture.previousFootage ? ", from previous footage" : ""}${capture.gapSeconds > 0 ? `, ${capture.gapSeconds.toFixed(1)} s cut while the source was away` : ""}`
      );
      const previous = this.chain.previous;
      const joining = !!previous && request?.earlierPart === previous.clipId;
      const length = joining ? (footage.end - previous.start) / 1000 : clip.duration;
      const landedAt = Date.now();
      // One press is one save in the stats, however many files it takes.
      const record = (outcome: "saved" | "extended", extension?: { into: string; added: number }) =>
         !capture.earlierPartOf &&
         this.options.stats.record(
            {
               type: "save",
               clipId: clip.id,
               ...(request ? { latencyMs: Math.max(0, landedAt - request.requestedAt) } : {}),
               seconds: length,
               outcome,
               ...extension,
               ...(capture.application?.id ? { application: capture.application.id } : {}),
               ...(clip.source ? { source: clip.source } : {}),
               ...(request ? { trigger: request.trigger, ...request.capture } : {}),
               bufferSeconds: preferences.clipSeconds,
            },
            landedAt
         );
      const candidate = mergeCandidate(previous, footage, {
         mode: preferences.overlapClips,
         clipSeconds: request?.seconds ?? preferences.clipSeconds,
         previousUntouched: !!previous && collections.untouched(previous.clipId),
      });
      const banner: FeedbackDetails = {
         detail: `${capture.application?.name ?? normalizeApplicationLabel(source)} · ${clipLength(length)}`,
         open: { clip: clip.id, path },
         ...bannerArtwork(this.options.thumbnail(clip.thumbnail), capture.application?.icon),
      };
      const saved = () => {
         record("saved");
         if (capture.earlierPartOf) return;
         if (!capture.previousFootage) this.options.presence.countClip();
         this.report({ kind: "saved", previousFootage: capture.previousFootage, secondsSinceCapture: capture.secondsSinceCapture }, banner);
      };
      if (request && capture.earlierPartOf && (joining || !candidate.merge)) request.earlierPart = clip.id;
      if (joining) {
         saved();
         const names = [previous.clipId, clip.id].map((id) => `"${basename(collections.clip(id)?.path ?? id)}"`).join(" and ");
         log(`merge: joining ${names}, because the window changed size between them`);
         // Later saves can't extend a clip with two sizes in it.
         this.chain.extend({ ...footage, size: `${previous.size}, ${footage.size}` }, (result) => {
            this.options.changed();
            this.reportJoin(result, names);
            for (const id of result.share) this.autoShare(id);
         });
         return;
      }
      if (!candidate.merge || !previous) {
         if (!candidate.merge && previous && preferences.overlapClips === "merge") log(`save: kept as its own clip, ${candidate.reason}`);
         this.chain.saved(footage);
         saved();
         this.autoShare(clip.id);
         return;
      }
      if (!capture.earlierPartOf) this.report({ kind: "extended", seconds: candidate.seconds, added: candidate.added }, banner);
      const olderName = basename(collections.clip(previous.clipId)?.path ?? previous.clipId);
      log(`merge: extending "${olderName}" with "${basename(path)}"${this.chain.busy ? " after the merges before it" : ""}`);
      this.chain.extend(footage, (result) => {
         this.options.changed();
         const merged = !(result.outcome instanceof Error) && result.outcome.merged;
         record(merged ? "extended" : "saved", merged ? { into: previous.clipId, added: candidate.added } : undefined);
         this.reportMerge(result, olderName, basename(path));
         if (!merged && !capture.earlierPartOf) this.options.presence.countClip();
         for (const id of result.share) this.autoShare(id);
      });
   }

   /** One capture session and source, which the footage of a save comes from. */
   private footageSession(): string {
      const { status } = this.options.recorder;
      return status.startedAt ? `${status.startedAt}:${status.bufferedSourceId || status.sourceId || ""}` : "";
   }

   /** Notes what a new save should hold, and returns the clip or save it should extend. Only the finished file decides. */
   private expect(saving: string, requestedAt: number, seconds: number, { overlapClips }: Preferences): string | undefined {
      const { collections, recorder } = this.options;
      const before = this.savingClips.at(-1);
      const previous = before ? this.expected.get(before.id) : this.chain.previous;
      const next = { clipId: saving, session: this.footageSession(), ...footageWindow(requestedAt, 0, Math.min(seconds, recorder.status.availableSeconds)) };
      const { merge } = mergeCandidate(previous, next, {
         mode: overlapClips,
         clipSeconds: seconds,
         previousUntouched: !!previous && (!!before || collections.untouched(previous.clipId)),
      });
      for (const id of this.expected.keys()) if (!this.savingClips.some((item) => item.id === id)) this.expected.delete(id);
      this.expected.set(saving, merge && previous ? { ...next, start: previous.start } : next);
      return merge ? previous?.clipId : undefined;
   }

   private update(id: string, patch: Partial<SavingClip> | null): void {
      this.savingClips = patch
         ? this.savingClips.map((item) => (item.id === id ? { ...item, ...patch } : item))
         : this.savingClips.filter((item) => item.id !== id);
      this.options.changed();
   }

   private report(outcome: SaveOutcome, details: FeedbackDetails = {}): void {
      const correction = outcome.kind === "kept-both" || outcome.kind === "kept-parts" || outcome.kind === "extended-previous-kept";
      // A failed save stays up, because this clip doesn't bring that footage back. A slow one may be this clip.
      if (!correction) this.options.notices.send({ type: "notice-clear", key: "save-timeout" });
      const { message, detail } = saveOutcomeNotice(outcome);
      const keptBoth = outcome.kind === "kept-both" || outcome.kind === "kept-parts";
      this.options.notices.notice(
         message,
         false,
         correction ? "save-note" : "saved",
         keptBoth ? "background" : "native",
         { ...(detail ? { detail } : {}), ...(keptBoth ? { tone: "warning" as const, silent: true } : {}) },
         details
      );
   }

   private reportJoin({ outcome, milliseconds }: ChainSettled<MergeOutcome & { sharesCancelled: boolean }>, names: string): void {
      const took = `${(milliseconds / 1000).toFixed(1)} s`;
      if (!(outcome instanceof Error) && outcome.merged) {
         this.options.log(
            `merge: joined ${names} in ${took}, now ${outcome.duration.toFixed(1)} s and ${Math.round(outcome.size / 1024)} KiB${outcome.previousKept ? ", but the earlier part couldn't go to the trash" : ""}`
         );
         return;
      }
      this.options.log(`merge: kept ${names} apart after ${took}: ${outcome instanceof Error ? outcome.message : outcome.reason}`, "warn");
      this.report({ kind: "kept-parts" });
   }

   private reportMerge(result: ChainSettled<MergeOutcome & { sharesCancelled: boolean }>, older: string, newer: string): void {
      const took = `${(result.milliseconds / 1000).toFixed(1)} s`;
      const { outcome } = result;
      if (outcome instanceof Error || !outcome.merged) {
         const reason = outcome instanceof Error ? `${outcome.message} (unexpected)` : outcome.reason;
         this.options.log(`merge: kept "${older}" and "${newer}" apart after ${took}: ${reason}`, outcome instanceof Error ? "error" : "warn");
         this.report({ kind: "kept-both" });
         return;
      }
      this.options.log(
         `merge: extended "${older}" into "${newer}" in ${took}, now ${outcome.duration.toFixed(1)} s and ${Math.round(outcome.size / 1024)} KiB${outcome.previousKept ? ", but the older clip couldn't go to the trash" : ""}`
      );
      if (outcome.previousKept) this.report({ kind: "extended-previous-kept" });
      else if (this.options.attended()) this.options.notices.notice("Extended the previous clip. The shorter version is in the trash.", false, "info", "app");
   }

   private autoShare(clipId: string): void {
      if (this.options.session.closing) return;
      const preferences = this.options.preferences();
      const clip = this.options.collections.clip(clipId);
      if (!clip || !preferences.autoShare || !shareableTargetAllowed(clip.size, preferences.shareSizeMB)) return;
      void this.options.collections
         .createShareable(clip.id, preferences.shareSizeMB, true)
         .catch((error: unknown) => this.options.notices.notice(shareableFailed, true, "info", "background", { detail: errorMessage(error) }));
   }
}
