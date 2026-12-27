import { applicationKeys, capturedApplicationName, isGameLabel, normalizeApplicationLabel } from "./application-label";
import { saveTriggers, statsActions, watchedBuckets } from "./stats";
import type { SaveTrigger, StatsAction } from "./stats";
import type { CaptureShare, StatsEvent } from "./stats-log";
import type { Clip } from "./types";
import { ViewRule } from "./view-rule";

interface DayStats {
   date: string;
   captureSeconds: number;
   appSeconds: number;
   moments: number;
   /** New clips only, without extensions, so it matches what the library gained. */
   clips: number;
   savedSeconds: number;
   views: number;
   watchSeconds: number;
   shareables: number;
   copies: number;
   /** New clips per game name. */
   games: Record<string, number>;
}

interface ApplicationStats {
   key: string;
   name: string;
   moments: number;
   savedSeconds: number;
   captureSeconds: number;
   views: number;
   watchSeconds: number;
   /** A monitor captured as a whole, named by the screen when the log knows it. */
   screen?: true;
}

interface ClipStats {
   clipId: string;
   name: string | null;
   exists: boolean;
   views: number;
   watchSeconds: number;
   copies: number;
   replayPeak: number | null;
   /** How often playback passed each stretch of the clip, start to end. */
   heat: number[];
}

export type ClipFate = "deleted" | "shared" | "edited" | "watched" | "untouched";

export interface StatsSummary {
   generatedAt: number;
   range: { from: number | null; to: number };
   since: number | null;
   /** The first recorded event at all, so a range can tell how much of it was tracked. */
   historyStart: number | null;
   /** When AcroClip was installed, or the first event if that is earlier. */
   installedAt: number | null;
   app: {
      launches: number;
      uncleanExits: number;
      updates: Array<{ at: number; from: string; to: string }>;
      windowOpens: number;
      windowSeconds: number;
      settingsChanges: number;
      topSettings: Array<{ key: string; changes: number }>;
      setupCompletedAt: number | null;
   };
   capture: {
      sessions: number;
      seconds: number;
      longestSessionSeconds: number;
      endedByError: number;
      bySourceKind: { screen: number; app: number };
   };
   saves: {
      moments: number;
      newClips: number;
      extensions: number;
      savedSeconds: number;
      averageClipSeconds: number | null;
      latency: { median: number; p95: number; fastest: number } | null;
      triggers: Record<SaveTrigger, number>;
      perCaptureHour: number | null;
      bufferUse: number | null;
   };
   watching: {
      views: number;
      seconds: number;
      clipsViewed: number;
      topClips: ClipStats[];
   };
   sharing: {
      shareables: number;
      automatic: number;
      bytes: number;
      bytesSaved: number;
      encodeSeconds: number;
      copies: { clipboard: number; drag: number; clip: number; shareable: number };
   };
   cleanup: {
      deleted: number;
      deletedClips: number;
      deletedShareables: number;
      deletedUnwatched: number;
      averageAgeDays: number | null;
      keepRate: { all: number | null; watched: number | null; unwatched: number | null };
   };
   actions: Record<StatsAction, number>;
   days: DayStats[];
   activeDays: number;
   averages: { momentsPerActiveDay: number | null; captureSecondsPerActiveDay: number | null };
   streaks: { current: number; longest: number };
   records: {
      /** The local day with the most saves. */
      bestDay: { date: string; moments: number } | null;
      /** The shortest time between two saves. */
      quickestFollowUpSeconds: number | null;
      /** The longest run of days without a save, between two days with one. */
      longestBreakDays: number | null;
   };
   hours: { moments: number[]; captureSeconds: number[] };
   weekdays: { moments: number[]; captureSeconds: number[] };
   /** Saves by weekday (Sunday first) and then by local hour. */
   week: number[][];
   applications: ApplicationStats[];
   /** Monitors captured as a whole, apart from the games. */
   screens: ApplicationStats[];
   /** What became of the clips saved in the range. Each counts once, by the furthest it got: deleted, then shared, then watched. */
   fates: Record<ClipFate, number>;
   library: {
      clips: number;
      bytes: number;
      seconds: number;
      unwatched: number;
      tagged: number;
      withShareables: number;
      shareableBytes: number;
      merged: number;
      oldest: number | null;
      newest: number | null;
      longestClipId: string | null;
      largestClipId: string | null;
      applications: Array<{ key: string; name: string; clips: number; seconds: number }>;
      months: Array<{ month: string; clips: number }>;
   };
}

interface SummaryOptions {
   now?: number;
   from?: number;
   topClips?: number;
   /** What the capture setup is now, which stands in for what older events didn't record. */
   assume?: CaptureAssumption;
   /** When AcroClip was installed, as the profile records it. */
   installedAt?: number;
}

interface CaptureAssumption {
   /** The monitor selected now, or the primary one. */
   screen?: string;
   /** Auto capture is selected now. */
   auto: boolean;
}

/**
 * Fills in the capture mode and monitor that captures and saves logged before they were recorded. A save
 * whose clip is still around takes them from the clip. Otherwise it's a naive guess from the setup in use
 * now: auto if that's selected, else screen, the most common choice. A save can't tell for itself: a
 * desktop clip credited to a game logs the game's name like an app capture.
 * Only AcroClip's own events are filled, so clips from elsewhere never get a monitor or mode.
 */
function assumeCapture(event: StatsEvent, assume: CaptureAssumption | undefined, clips: Map<string, Clip>): StatsEvent {
   if (event.type !== "save" && event.type !== "capture") return event;
   if (event.screen && event.mode) return event;
   const known = event.type === "save" ? clips.get(event.clipId)?.capture : undefined;
   const screen = event.screen ?? known?.screen ?? assume?.screen;
   const mode = event.mode ?? known?.mode ?? (assume ? (assume.auto ? "auto" : "screen") : undefined);
   return { ...event, ...(mode ? { mode } : {}), ...(screen ? { screen } : {}) };
}

type CaptureEvent = Extract<StatsEvent, { type: "capture" }>;
type SaveEvent = Extract<StatsEvent, { type: "save" }>;
const NEAR_SAVE_MS = 15 * 60_000;

const SAME_LENGTH_SECONDS = 0.5;

/** The events that make a view count. A view that began before the range counts where it reached that point. */
function countedViews(events: StatsEvent[]): Set<StatsEvent> {
   const rule = new ViewRule();
   const views = events.flatMap((event) => (event.type === "view" ? [event] : [])).sort((a, b) => a.at - b.at);
   return new Set<StatsEvent>(views.filter((event) => rule.counts(event, event.at)));
}

/** Seconds a save brought in. Older extensions logged only their whole length, but nothing from before the last save was new. */
function newFootage(event: SaveEvent, lastSave: number | undefined): number {
   if (event.outcome !== "extended") return event.seconds;
   return Math.min(event.seconds, event.added ?? (lastSave === undefined ? Infinity : (event.at - lastSave) / 1000));
}

/** Where the first save at or after `at` is, in saves ordered by time. */
function firstFrom(saves: readonly SaveEvent[], at: number): number {
   let low = 0,
      high = saves.length;
   while (low < high) {
      const middle = (low + high) >> 1;
      if (saves[middle]!.at < at) low = middle + 1;
      else high = middle;
   }
   return low;
}

/**
 * Splits a session's time between what was on screen. Sessions logged before that was recorded name only their last source,
 * so the time around each save is a naive guess: it goes to the saved clip's game, and the rest to the logged source.
 */
function captureShares(event: CaptureEvent, saves: readonly SaveEvent[]): CaptureShare[] {
   if (event.played) return event.played;
   const end = event.startedAt + event.seconds * 1000;
   const first = firstFrom(saves, event.startedAt);
   const inside: SaveEvent[] = [];
   for (let index = first; index < saves.length && saves[index]!.at <= end; index++) inside.push(saves[index]!);
   let rest = event.seconds;
   const shares: CaptureShare[] = [];
   inside.forEach((save, index) => {
      if (!save.application) return;
      const before = inside[index - 1]?.at,
         after = inside[index + 1]?.at;
      const from = Math.max(event.startedAt, save.at - NEAR_SAVE_MS, before === undefined ? 0 : (before + save.at) / 2);
      const to = Math.min(end, save.at + NEAR_SAVE_MS, after === undefined ? Infinity : (save.at + after) / 2);
      const seconds = (to - from) / 1000;
      rest -= seconds;
      shares.push({ application: save.application, seconds, ...(save.source ? { source: save.source } : {}) });
   });
   const { application, source, screen } = event;
   return [...shares, { ...(application ? { application } : {}), ...(source ? { source } : {}), ...(screen ? { screen } : {}), seconds: Math.max(0, rest) }];
}

const pad = (value: number) => String(value).padStart(2, "0");
const dayKey = (at: number) => {
   const date = new Date(at);
   return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const hourMs = 3_600_000;

interface LocalDay {
   stats: DayStats;
   start: number;
   end: number;
   weekday: number;
}
/** Finds the day and hour a time falls in. Asking the system for each is slow, so days without a clock change count hours from midnight. */
function localDays() {
   const days = new Map<string, LocalDay>();
   let last: LocalDay | undefined;
   const at = (time: number): LocalDay => {
      if (last && time >= last.start && time < last.end) return last;
      const date = dayKey(time);
      last = days.get(date);
      if (!last) {
         const on = new Date(time);
         const midnight = (offset: number) => new Date(on.getFullYear(), on.getMonth(), on.getDate() + offset).getTime();
         last = {
            start: midnight(0),
            end: midnight(1),
            weekday: on.getDay(),
            stats: {
               date,
               captureSeconds: 0,
               appSeconds: 0,
               moments: 0,
               clips: 0,
               savedSeconds: 0,
               views: 0,
               watchSeconds: 0,
               shareables: 0,
               copies: 0,
               games: {},
            },
         };
         days.set(date, last);
      }
      return last;
   };
   const hour = (day: LocalDay, time: number) => (day.end - day.start === 24 * hourMs ? Math.floor((time - day.start) / hourMs) : new Date(time).getHours());
   const hourEnd = (day: LocalDay, time: number) => {
      if (day.end - day.start === 24 * hourMs) return day.start + (hour(day, time) + 1) * hourMs;
      const date = new Date(time);
      return Math.min(day.end, new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + 1).getTime());
   };
   return {
      at,
      hour,
      eachHour: (start: number, end: number, visit: (day: LocalDay, hour: number, seconds: number) => void) => {
         let cursor = start;
         while (cursor < end) {
            const day = at(cursor);
            const boundary = Math.min(end, hourEnd(day, cursor));
            visit(day, hour(day, cursor), (boundary - cursor) / 1000);
            cursor = boundary;
         }
      },
      stats: () => [...days.values()].map((day) => day.stats),
   };
}

function percentile(sorted: number[], fraction: number) {
   return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const zeros = (length: number) => Array<number>(length).fill(0);
const countBy = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

/**
 * AcroClip has keyed games by full executable path, then by folder and executable, then by catalog game. The library moves
 * clips to the newest id, but the history keeps the id each event had, so older ids map to the one the library uses now:
 * through a saved clip that still exists, or else through the game's name.
 */
function currentApplications(events: StatsEvent[], clips: Clip[], clipById: Map<string, Clip>) {
   const byId = new Map<string, { id: string; name: string }>();
   const byName = new Map<string, { id: string; name: string }>();
   const keys = applicationKeys(clips);
   for (const clip of clips) {
      const name = capturedApplicationName(clip.source);
      const id = keys.get(clip.id);
      if (!clip.applicationId || !name || !id) continue;
      const entry = { id, name };
      byId.set(clip.applicationId, entry);
      byName.set(name.toLowerCase(), entry);
   }
   for (const event of events) {
      if (event.type !== "save" || !event.application || byId.has(event.application)) continue;
      const clip = clipById.get(event.clipId);
      const entry = clip?.applicationId ? byId.get(clip.applicationId) : undefined;
      if (entry) byId.set(event.application, entry);
   }
   return {
      resolve: (id: string | undefined, source: string | undefined) => {
         if (id && byId.has(id)) return byId.get(id);
         const name = capturedApplicationName(source);
         return id && name ? byName.get(name.toLowerCase()) : undefined;
      },
   };
}

export function summarizeStats(events: StatsEvent[], clips: Clip[], options: SummaryOptions = {}): StatsSummary {
   const now = options.now ?? Date.now();
   const from = options.from;
   const clipById = new Map(clips.map((clip) => [clip.id, clip]));
   const inRange = events
      .filter((event) => (from === undefined || event.at >= from) && event.at <= now)
      .map((event) => assumeCapture(event, options.assume, clipById))
      .sort((a, b) => a.at - b.at);
   const saves = events.filter((event) => event.type === "save").sort((a, b) => a.at - b.at);
   const counted = countedViews(events);
   const days = localDays();
   const day = (at: number) => days.at(at).stats;
   const applications = new Map<string, ApplicationStats>();
   const current = currentApplications(events, clips, clipById);
   const application = (eventId: string | undefined, source: string | undefined, screen?: string) => {
      const desktop = !eventId && normalizeApplicationLabel(source ?? "") === "Desktop";
      const known = current.resolve(eventId, source);
      const id = known?.id ?? eventId;
      const name = known?.name ?? capturedApplicationName(source);
      const key = desktop ? `screen:${screen ?? ""}` : id || (name ? `source:${source}` : "other");
      let entry = applications.get(key);
      if (!entry) {
         entry = { key, name: name || id || "Other", moments: 0, savedSeconds: 0, captureSeconds: 0, views: 0, watchSeconds: 0 };
         if (desktop) {
            entry.name = screen || "Desktop";
            entry.screen = true;
         }
         applications.set(key, entry);
      }
      if (name && !desktop) entry.name = name;
      return entry;
   };
   const clipApplication = new Map<string, ApplicationStats>();
   const clipStats = new Map<string, ClipStats>();
   const clipEntry = (clipId: string) => {
      let entry = clipStats.get(clipId);
      if (!entry) {
         const clip = clipById.get(clipId);
         entry = {
            clipId,
            name: clip?.name ?? null,
            exists: !!clip,
            views: 0,
            watchSeconds: 0,
            copies: 0,
            replayPeak: null,
            heat: zeros(watchedBuckets),
         };
         clipStats.set(clipId, entry);
      }
      return entry;
   };

   const historyStart = events.length ? events.reduce((first, event) => Math.min(first, event.at), Infinity) : null;
   const installedAt = options.installedAt === undefined ? historyStart : Math.min(options.installedAt, historyStart ?? Infinity);
   const summary: StatsSummary = {
      generatedAt: now,
      range: { from: from ?? null, to: now },
      since: inRange[0]?.at ?? null,
      historyStart,
      installedAt,
      app: { launches: 0, uncleanExits: 0, updates: [], windowOpens: 0, windowSeconds: 0, settingsChanges: 0, topSettings: [], setupCompletedAt: null },
      capture: { sessions: 0, seconds: 0, longestSessionSeconds: 0, endedByError: 0, bySourceKind: { screen: 0, app: 0 } },
      saves: {
         moments: 0,
         newClips: 0,
         extensions: 0,
         savedSeconds: 0,
         averageClipSeconds: null,
         latency: null,
         triggers: countBy(saveTriggers),
         perCaptureHour: null,
         bufferUse: null,
      },
      watching: { views: 0, seconds: 0, clipsViewed: 0, topClips: [] },
      sharing: { shareables: 0, automatic: 0, bytes: 0, bytesSaved: 0, encodeSeconds: 0, copies: { clipboard: 0, drag: 0, clip: 0, shareable: 0 } },
      cleanup: {
         deleted: 0,
         deletedClips: 0,
         deletedShareables: 0,
         deletedUnwatched: 0,
         averageAgeDays: null,
         keepRate: { all: null, watched: null, unwatched: null },
      },
      actions: countBy(statsActions),
      days: [],
      activeDays: 0,
      averages: { momentsPerActiveDay: null, captureSecondsPerActiveDay: null },
      streaks: { current: 0, longest: 0 },
      records: { bestDay: null, quickestFollowUpSeconds: null, longestBreakDays: null },
      hours: { moments: zeros(24), captureSeconds: zeros(24) },
      weekdays: { moments: zeros(7), captureSeconds: zeros(7) },
      week: Array.from({ length: 7 }, () => zeros(24)),
      applications: [],
      screens: [],
      fates: { deleted: 0, shared: 0, edited: 0, watched: 0, untouched: 0 },
      library: librarySummary(clips),
   };
   const latencies: number[] = [];
   const settings = new Map<string, number>();
   const deletedAges: number[] = [];
   const deletedForKeepRate = { watched: 0, unwatched: 0 };
   let bufferSeconds = 0;
   let bufferedSaves = 0;
   let lastSave: number | undefined;
   const reached = { saved: new Set<string>(), edited: new Set<string>(), watched: new Set<string>(), shared: new Set<string>(), deleted: new Set<string>() };
   for (const event of inRange) {
      switch (event.type) {
         case "launch":
            summary.app.launches++;
            if (event.unclean) summary.app.uncleanExits++;
            if (event.previousVersion && event.previousVersion !== event.version)
               summary.app.updates.push({ at: event.at, from: event.previousVersion, to: event.version });
            break;
         case "window":
            summary.app.windowOpens++;
            summary.app.windowSeconds += event.seconds;
            days.eachHour(event.at - event.seconds * 1000, event.at, (on, _, seconds) => (on.stats.appSeconds += seconds));
            break;
         case "settings":
            summary.app.settingsChanges++;
            for (const key of event.keys) settings.set(key, (settings.get(key) ?? 0) + 1);
            if (event.keys.includes("setupComplete") && summary.app.setupCompletedAt === null) summary.app.setupCompletedAt = event.at;
            break;
         case "capture": {
            summary.capture.sessions++;
            summary.capture.seconds += event.seconds;
            summary.capture.longestSessionSeconds = Math.max(summary.capture.longestSessionSeconds, event.seconds);
            if (event.ended === "error") summary.capture.endedByError++;
            if (event.sourceKind) summary.capture.bySourceKind[event.sourceKind] += event.seconds;
            for (const share of captureShares(event, saves))
               if (share.seconds > 0 && (share.application || share.source))
                  application(share.application, share.source, share.screen ?? event.screen).captureSeconds += share.seconds;
            days.eachHour(event.startedAt, event.startedAt + event.seconds * 1000, (on, hour, seconds) => {
               on.stats.captureSeconds += seconds;
               summary.hours.captureSeconds[hour]! += seconds;
               summary.weekdays.captureSeconds[on.weekday]! += seconds;
            });
            break;
         }
         case "save": {
            summary.saves.moments++;
            if (event.outcome === "extended") {
               summary.saves.extensions++;
               if (event.into) reached.edited.add(event.into);
            } else {
               summary.saves.newClips++;
               reached.saved.add(event.clipId);
            }
            const saved = newFootage(event, lastSave);
            summary.saves.savedSeconds += saved;
            if (lastSave !== undefined) {
               const gap = (event.at - lastSave) / 1000;
               if (summary.records.quickestFollowUpSeconds === null || gap < summary.records.quickestFollowUpSeconds)
                  summary.records.quickestFollowUpSeconds = round(gap);
            }
            lastSave = event.at;
            if (event.latencyMs !== undefined) latencies.push(event.latencyMs);
            if (event.trigger) summary.saves.triggers[event.trigger]++;
            if (event.bufferSeconds) {
               bufferSeconds += Math.min(1, event.seconds / event.bufferSeconds);
               bufferedSaves++;
            }
            const owner = application(event.application, event.source, event.screen);
            owner.moments++;
            owner.savedSeconds += saved;
            clipApplication.set(event.clipId, owner);
            if (event.into) clipApplication.set(event.into, owner);
            const on = days.at(event.at);
            const entry = on.stats;
            entry.moments++;
            entry.savedSeconds += saved;
            if (event.outcome !== "extended") {
               entry.clips++;
               const game = owner.screen ? "Desktop" : owner.name;
               entry.games[game] = (entry.games[game] ?? 0) + 1;
            }
            const hour = days.hour(on, event.at);
            summary.hours.moments[hour]!++;
            summary.weekdays.moments[on.weekday]!++;
            summary.week[on.weekday]![hour]!++;
            break;
         }
         case "view": {
            const views = counted.has(event) ? 1 : 0;
            summary.watching.views += views;
            summary.watching.seconds += event.seconds;
            if (views) reached.watched.add(event.clipId);
            const entry = clipEntry(event.clipId);
            entry.views += views;
            entry.watchSeconds += event.seconds;
            // A trim moves every moment, so slices of the clip at another length point somewhere else now.
            const length = clipById.get(event.clipId)?.duration;
            if (length !== undefined && Math.abs(length - event.duration) < SAME_LENGTH_SECONDS)
               event.watched.forEach((count, index) => (entry.heat[index]! += count));
            const owner = clipApplication.get(event.clipId) ?? libraryApplication(clipById.get(event.clipId), application);
            if (owner) {
               owner.views += views;
               owner.watchSeconds += event.seconds;
            }
            const today = day(event.at);
            today.views += views;
            today.watchSeconds += event.seconds;
            break;
         }
         case "shareable":
            summary.sharing.shareables++;
            reached.shared.add(event.clipId);
            if (event.automatic) summary.sharing.automatic++;
            summary.sharing.bytes += event.bytes;
            summary.sharing.bytesSaved += Math.max(0, event.sourceBytes - event.bytes);
            summary.sharing.encodeSeconds += event.encodeSeconds;
            day(event.at).shareables++;
            break;
         case "copy":
            summary.sharing.copies[event.method]++;
            reached.shared.add(event.clipId);
            summary.sharing.copies[event.file]++;
            clipEntry(event.clipId).copies++;
            day(event.at).copies++;
            break;
         case "delete":
            summary.cleanup.deleted++;
            if (event.scope === "clip") {
               summary.cleanup.deletedClips++;
               reached.deleted.add(event.clipId);
               if (event.watched) reached.watched.add(event.clipId);
               if (!event.watched) summary.cleanup.deletedUnwatched++;
               if (from === undefined || event.clipCreatedAt >= from) deletedForKeepRate[event.watched ? "watched" : "unwatched"]++;
               if (event.clipCreatedAt) deletedAges.push((event.at - event.clipCreatedAt) / 86_400_000);
            } else summary.cleanup.deletedShareables++;
            break;
         case "action":
            summary.actions[event.action]++;
            if (event.action === "trim" && event.clipId) reached.edited.add(event.clipId);
            break;
      }
   }

   summary.app.topSettings = [...settings]
      .map(([key, changes]) => ({ key, changes }))
      .sort((a, b) => b.changes - a.changes || a.key.localeCompare(b.key))
      .slice(0, 10);
   if (summary.saves.newClips) summary.saves.averageClipSeconds = round(summary.saves.savedSeconds / summary.saves.newClips);
   if (latencies.length) {
      const sorted = latencies.sort((a, b) => a - b);
      summary.saves.latency = { median: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), fastest: sorted[0]! };
   }
   if (summary.capture.seconds >= 60) summary.saves.perCaptureHour = round(summary.saves.moments / (summary.capture.seconds / 3600), 2);
   if (bufferedSaves) summary.saves.bufferUse = round(bufferSeconds / bufferedSaves, 3);
   const kept = { watched: 0, unwatched: 0 };
   for (const clip of clips) if (from === undefined || clip.createdAt >= from) kept[clip.watched ? "watched" : "unwatched"]++;
   const keepRate = (keptClips: number, deletedClips: number) => (keptClips + deletedClips ? round(keptClips / (keptClips + deletedClips), 3) : null);
   summary.cleanup.keepRate = {
      all: keepRate(kept.watched + kept.unwatched, deletedForKeepRate.watched + deletedForKeepRate.unwatched),
      watched: keepRate(kept.watched, deletedForKeepRate.watched),
      unwatched: keepRate(kept.unwatched, deletedForKeepRate.unwatched),
   };
   if (deletedAges.length) summary.cleanup.averageAgeDays = round(deletedAges.reduce((sum, age) => sum + age, 0) / deletedAges.length);

   for (const clipId of reached.saved) {
      const fate: ClipFate = reached.deleted.has(clipId)
         ? "deleted"
         : reached.shared.has(clipId)
           ? "shared"
           : reached.edited.has(clipId)
             ? "edited"
             : reached.watched.has(clipId) || clipById.get(clipId)?.watched
               ? "watched"
               : "untouched";
      summary.fates[fate]++;
   }

   const clipsSeen = [...clipStats.values()];
   summary.watching.clipsViewed = clipsSeen.filter((entry) => entry.views > 0).length;
   summary.watching.topClips = clipsSeen
      .filter((entry) => entry.views > 0)
      .sort((a, b) => b.views - a.views || b.watchSeconds - a.watchSeconds || a.clipId.localeCompare(b.clipId))
      .slice(0, options.topClips ?? 10)
      .map((entry) => {
         const peak = Math.max(...entry.heat);
         const index = entry.heat.indexOf(peak);
         const duration = clipById.get(entry.clipId)?.duration;
         return {
            ...entry,
            watchSeconds: round(entry.watchSeconds),
            replayPeak: peak > 1 && duration ? round(((index + 0.5) / watchedBuckets) * duration) : null,
         };
      });

   summary.days = days
      .stats()
      .map((entry) => ({
         ...entry,
         captureSeconds: round(entry.captureSeconds),
         appSeconds: round(entry.appSeconds),
         savedSeconds: round(entry.savedSeconds),
         watchSeconds: round(entry.watchSeconds),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
   const active = summary.days.filter((entry) => entry.moments > 0 || entry.captureSeconds > 0);
   summary.activeDays = active.length;
   if (active.length) {
      summary.averages.momentsPerActiveDay = round(summary.saves.moments / active.length, 2);
      summary.averages.captureSecondsPerActiveDay = round(summary.capture.seconds / active.length);
   }
   summary.streaks = streaks(
      summary.days.filter((entry) => entry.moments > 0).map((entry) => entry.date),
      now
   );
   summary.records.bestDay = summary.days.reduce<StatsSummary["records"]["bestDay"]>(
      (best, entry) => (entry.moments > (best?.moments ?? 0) ? { date: entry.date, moments: entry.moments } : best),
      null
   );
   summary.records.longestBreakDays = longestBreak(summary.days.filter((entry) => entry.moments > 0).map((entry) => entry.date));
   summary.hours.captureSeconds = summary.hours.captureSeconds.map((value) => round(value));
   summary.weekdays.captureSeconds = summary.weekdays.captureSeconds.map((value) => round(value));
   summary.capture.seconds = round(summary.capture.seconds);
   summary.app.windowSeconds = round(summary.app.windowSeconds);
   summary.saves.savedSeconds = round(summary.saves.savedSeconds);
   summary.watching.seconds = round(summary.watching.seconds);
   summary.sharing.encodeSeconds = round(summary.sharing.encodeSeconds);
   const ranked = [...applications.values()]
      .map((entry) => ({
         ...entry,
         savedSeconds: round(entry.savedSeconds),
         captureSeconds: round(entry.captureSeconds),
         watchSeconds: round(entry.watchSeconds),
      }))
      .sort((a, b) => b.moments - a.moments || b.captureSeconds - a.captureSeconds || a.name.localeCompare(b.name));
   summary.applications = ranked.filter((entry) => !entry.screen && isGameLabel(entry.name));
   summary.screens = ranked.filter((entry) => entry.screen);
   return summary;
}

function libraryApplication(clip: Clip | undefined, application: (id: string | undefined, source: string | undefined, screen?: string) => ApplicationStats) {
   return clip ? application(clip.applicationId, clip.source, clip.capture?.screen) : undefined;
}

function streaks(dates: string[], now: number): StatsSummary["streaks"] {
   const days = new Set(dates);
   let longest = 0;
   for (const date of dates) {
      const [year, month, dayOfMonth] = date.split("-").map(Number) as [number, number, number];
      if (days.has(dayKey(new Date(year, month - 1, dayOfMonth - 1).getTime()))) continue;
      let length = 1;
      while (days.has(dayKey(new Date(year, month - 1, dayOfMonth + length).getTime()))) length++;
      longest = Math.max(longest, length);
   }
   const today = new Date(now);
   let offset = days.has(dayKey(now)) ? 0 : 1;
   let current = 0;
   while (days.has(dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset).getTime()))) {
      current++;
      offset++;
   }
   return { current, longest };
}

const dayIndex = (date: string) => {
   const [year, month, dayOfMonth] = date.split("-").map(Number) as [number, number, number];
   return Math.round(Date.UTC(year, month - 1, dayOfMonth) / 86_400_000);
};

function longestBreak(dates: string[]): number | null {
   let longest: number | null = null;
   for (let index = 1; index < dates.length; index++) {
      const gap = dayIndex(dates[index]!) - dayIndex(dates[index - 1]!) - 1;
      if (gap > 0 && (longest === null || gap > longest)) longest = gap;
   }
   return longest;
}

function librarySummary(clips: Clip[]): StatsSummary["library"] {
   const applications = new Map<string, { key: string; name: string; clips: number; seconds: number }>();
   const keys = applicationKeys(clips);
   const months = new Map<string, number>();
   const total = { bytes: 0, seconds: 0, unwatched: 0, tagged: 0, withShareables: 0, shareableBytes: 0, merged: 0 };
   let longest = clips[0];
   let largest = clips[0];
   let oldest = clips[0];
   let newest = clips[0];
   for (const clip of clips) {
      total.bytes += clip.size;
      total.seconds += clip.duration;
      if (!clip.watched) total.unwatched++;
      if (clip.categories.length) total.tagged++;
      if (clip.shareables.length) total.withShareables++;
      for (const shareable of clip.shareables) total.shareableBytes += shareable.size;
      if ((clip.mergedFrom ?? 0) > 1) total.merged++;
      if (clip.duration > longest!.duration) longest = clip;
      if (clip.size > largest!.size) largest = clip;
      if (clip.createdAt < oldest!.createdAt) oldest = clip;
      if (clip.createdAt > newest!.createdAt) newest = clip;
      const name = capturedApplicationName(clip.source);
      const key = keys.get(clip.id) ?? clip.applicationId ?? "other";
      let entry = applications.get(key);
      if (!entry) applications.set(key, (entry = { key, name: name || clip.applicationId || "Other", clips: 0, seconds: 0 }));
      entry.clips++;
      entry.seconds += clip.duration;
      const created = new Date(clip.createdAt);
      const month = `${created.getFullYear()}-${pad(created.getMonth() + 1)}`;
      months.set(month, (months.get(month) ?? 0) + 1);
   }
   return {
      clips: clips.length,
      ...total,
      seconds: round(total.seconds),
      oldest: oldest?.createdAt ?? null,
      newest: newest?.createdAt ?? null,
      longestClipId: longest?.id ?? null,
      largestClipId: largest?.id ?? null,
      applications: [...applications.values()]
         .filter((entry) => isGameLabel(entry.name))
         .map((entry) => ({ ...entry, seconds: round(entry.seconds) }))
         .sort((a, b) => b.clips - a.clips || a.name.localeCompare(b.name)),
      months: [...months].map(([month, count]) => ({ month, clips: count })).sort((a, b) => a.month.localeCompare(b.month)),
   };
}
