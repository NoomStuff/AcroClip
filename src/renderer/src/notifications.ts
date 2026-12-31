import { useEffect, useSyncExternalStore } from "react";
import { clearTask, showResult } from "./tasks";

const notificationTones = ["error", "warning"] as const;
export type NotificationTone = (typeof notificationTones)[number];

type NotificationPhase = "toast" | "chip";

/** A way to solve what the notification is about. Pressing it sends `event` to the window. */
interface NotificationAction {
   label: string;
   event: string;
}

/** A problem. Anything that simply worked is a result in the status bar instead. */
export interface NotificationEntry {
   id: number;
   key: string | null;
   condition: boolean;
   title: string;
   detail: string;
   tone: NotificationTone;
   keep: boolean;
   createdAt: number;
   action: NotificationAction | undefined;
   phase: NotificationPhase;
   /** The status bar chip its card grows out of. */
   source: string | null;
}

export interface NotificationInput {
   message: string;
   tone: NotificationTone | "success";
   detail?: string;
   keep?: boolean;
   toast?: boolean;
   key?: string;
   undo?: (() => void) | undefined;
   action?: NotificationAction | undefined;
}

interface NotificationState {
   entries: NotificationEntry[];
   open: readonly number[];
}

const MAX_ENTRIES = 20;
const MAX_OPEN = 6;
// A resolved problem still stays this long, so a notice that flickers in and out can be read.
const RESOLVED_SHOWN_MS = 5_000;
const CHIP_MS = 60_000;
const KEPT_CHIP_MS = 5 * 60_000;
const UNSEEN_RESULT_MS = 30_000;
// A moment shorter than the main process waits, so the button never outlives the chance.
const UNDO_MS = 7_500;
const RESTORE_MS = 6_000;
const dismissedChip = "result:dismissed";
// Lost footage usually happens behind a game, so these stay until they're dismissed or resolved.
const lastingKeys = new Set(["capture", "save", "save-timeout"]);

let state: NotificationState = { entries: [], open: [] };
const listeners = new Set<() => void>();
let nextId = 1;
const dismissedConditions = new Map<string, string>();
const conditionMessages = new Map<string, string>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let dismissed: NotificationEntry[][] = [];
let forgetTimer: ReturnType<typeof setTimeout> | undefined;

function commit(next: NotificationState) {
   state = next;
   for (const listener of listeners) listener();
}

const withoutPeriod = (text: string) => text.replace(/(?<!\.)\.$/, "");

function splitMessage(message: string): { title: string; detail: string } {
   const text = message.trim();
   const match = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(text);
   return { title: withoutPeriod(match ? match[1]! : text), detail: match ? match[2]!.trim() : "" };
}

export type ProblemInput = NotificationInput & { tone: NotificationTone };
const isProblem = (input: NotificationInput): input is ProblemInput => input.tone !== "success";

function create(input: ProblemInput, condition: boolean): NotificationEntry | null {
   const split = splitMessage(input.message);
   if (!split.title) return null;
   return {
      id: nextId++,
      key: input.key ?? null,
      condition,
      title: split.title,
      detail: input.detail?.trim() || split.detail,
      tone: input.tone,
      keep: condition || !!input.keep || input.toast === false,
      createdAt: Date.now(),
      action: input.action,
      phase: input.toast === false ? "chip" : "toast",
      source: input.key ?? null,
   };
}

const same = (a: NotificationEntry, b: NotificationEntry) => a.title === b.title && a.detail === b.detail;

const lasting = (entry: NotificationEntry) => entry.condition || (entry.tone === "error" && lastingKeys.has(entry.key ?? ""));

function schedule() {
   for (const [id, timer] of timers)
      if (!state.entries.some((entry) => entry.id === id && entry.phase === "chip")) {
         clearTimeout(timer);
         timers.delete(id);
      }
   for (const entry of state.entries) {
      if (entry.phase !== "chip" || lasting(entry) || timers.has(entry.id)) continue;
      timers.set(
         entry.id,
         setTimeout(() => expireChip(entry.id), entry.keep ? KEPT_CHIP_MS : CHIP_MS)
      );
   }
}

function expireChip(id: number) {
   timers.delete(id);
   if (state.open.includes(id)) {
      timers.set(
         id,
         setTimeout(() => expireChip(id), 5_000)
      );
      return;
   }
   remove(id);
}

function update(entries: NotificationEntry[], open = state.open) {
   const kept = entries.slice(0, MAX_ENTRIES);
   commit({ entries: kept, open: open.filter((id) => kept.some((item) => item.id === id)) });
   schedule();
}

function reportResult({ message, detail, key, undo, toast }: NotificationInput): void {
   const label = withoutPeriod(message.trim());
   if (!label) return;
   if (key) clearNotification(key);
   showResult({
      key: `result:${key ?? "action"}`,
      label,
      ...(detail ? { detail } : {}),
      icon: undo ? "trash" : "check",
      ...(undo ? { undo } : {}),
      // Long enough to read, so a sentence stays longer than "Copied clip".
      holdMs: undo ? UNDO_MS : toast === false ? UNSEEN_RESULT_MS : 1_800 + label.length * 40,
   });
}

export function notify(input: NotificationInput): void {
   if (!isProblem(input)) return reportResult(input);
   const entry = create(input, false);
   if (!entry) return;
   if (state.entries.some((item) => item.condition && same(item, entry))) return;
   // The main process and the window can both report one failure, and only one of them may know what resolves it.
   const twin = state.entries.find((item) => !item.condition && same(item, entry));
   const merged = twin ? { ...entry, key: entry.key ?? twin.key, keep: entry.keep || twin.keep } : entry;
   update([merged, ...state.entries.filter((item) => item.condition || (item !== twin && (!merged.key || item.key !== merged.key)))]);
}

export function clearNotification(key: string): void {
   clearTask(`result:${key}`);
   forget((item) => item.key === key && !item.condition);
   const now = Date.now();
   const cleared = state.entries.filter((item) => item.key === key && !item.condition);
   const waiting = cleared.filter((item) => now - item.createdAt < RESOLVED_SHOWN_MS);
   for (const item of waiting) setTimeout(() => remove(item.id), item.createdAt + RESOLVED_SHOWN_MS - now);
   if (cleared.length > waiting.length) update(state.entries.filter((item) => !cleared.includes(item) || waiting.includes(item)));
}

function setCondition(key: string, input: ProblemInput | null): void {
   const current = state.entries.find((item) => item.condition && item.key === key);
   if (!input || !input.message.trim()) {
      dismissedConditions.delete(key);
      conditionMessages.delete(key);
      forget((item) => item.condition && item.key === key);
      if (current) remove(current.id);
      return;
   }
   if (dismissedConditions.get(key) === input.message) return;
   dismissedConditions.delete(key);
   conditionMessages.set(key, input.message);
   forget((item) => item.condition && item.key === key);
   const entry = create({ ...input, key }, true);
   if (!entry) return;
   if (current) {
      if (same(current, entry) && current.tone === entry.tone) return;
      update(state.entries.map((item) => (item.id === current.id ? { ...entry, id: current.id, phase: current.phase } : item)));
      return;
   }
   update([entry, ...state.entries.filter((item) => item.condition || !same(item, entry))]);
}

export function useCondition(key: string, input: ProblemInput | null): void {
   const message = input?.message ?? "";
   const detail = input?.detail ?? "";
   const tone = input?.tone ?? "error";
   const { label = "", event = "" } = input?.action ?? {};
   useEffect(() => {
      setCondition(key, message ? { message, detail, tone, ...(event ? { action: { label, event } } : {}) } : null);
   }, [key, message, detail, tone, label, event]);
   useEffect(() => () => setCondition(key, null), [key]);
}

function remove(id: number) {
   update(state.entries.filter((item) => item.id !== id));
}

/** Leaves only the chip, whether the card came up by itself or was opened. */
export function minimize(id: number): void {
   update(
      state.entries.map((item) => (item.id === id && item.phase === "toast" ? { ...item, phase: "chip" as const } : item)),
      state.open.filter((item) => item !== id)
   );
}

/** Takes notifications away, with a few seconds to bring them back. */
export function dismiss(...ids: number[]): void {
   const gone = state.entries.filter((item) => ids.includes(item.id));
   if (!gone.length) return;
   for (const entry of gone) if (entry.condition && entry.key) dismissedConditions.set(entry.key, conditionMessages.get(entry.key) ?? "");
   dismissed.push(gone);
   update(state.entries.filter((item) => !gone.includes(item)));
   offerRestore();
}

function offerRestore() {
   clearTimeout(forgetTimer);
   const count = dismissed.flat().length;
   if (!count) return clearTask(dismissedChip);
   showResult({ key: dismissedChip, label: count === 1 ? "Dismissed" : `Dismissed ${count}`, icon: "dismissed", undo: restore, holdMs: RESTORE_MS });
   forgetTimer = setTimeout(() => (dismissed = []), RESTORE_MS);
}

/** Drops dismissed notifications that are no longer true, so undo can't bring them back. */
function forget(resolved: (entry: NotificationEntry) => boolean) {
   if (!dismissed.flat().some(resolved)) return;
   dismissed = dismissed.map((group) => group.filter((item) => !resolved(item))).filter((group) => group.length);
   offerRestore();
}

function restore(): void {
   const group = dismissed.pop();
   if (!group) return;
   for (const entry of group) if (entry.condition && entry.key) dismissedConditions.delete(entry.key);
   const phase = group.length === 1 ? "toast" : "chip";
   const back = group.map((entry) => ({ ...entry, phase, source: dismissedChip }) as const);
   update([...back, ...state.entries.filter((item) => !back.some((entry) => same(item, entry)))]);
   offerRestore();
}

export function open(ids: readonly number[]): void {
   commit({ ...state, open: ids.slice(0, MAX_OPEN) });
}

export function chipGroups(entries: NotificationEntry[]): { tone: NotificationTone; entries: NotificationEntry[] }[] {
   return notificationTones
      .map((tone) => ({ tone, entries: entries.filter((entry) => entry.phase === "chip" && entry.tone === tone) }))
      .filter((group) => group.entries.length > 0);
}

function subscribe(listener: () => void): () => void {
   listeners.add(listener);
   return () => listeners.delete(listener);
}

export function getSnapshot(): NotificationState {
   return state;
}

export function useNotifications(): NotificationState {
   return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function resetNotifications(): void {
   dismissedConditions.clear();
   conditionMessages.clear();
   for (const timer of timers.values()) clearTimeout(timer);
   timers.clear();
   clearTimeout(forgetTimer);
   dismissed = [];
   clearTask(dismissedChip);
   commit({ entries: [], open: [] });
}
