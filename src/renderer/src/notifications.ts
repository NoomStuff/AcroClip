import { useEffect, useSyncExternalStore } from "react";

const notificationTones = ["error", "warning", "success"] as const;
export type NotificationTone = (typeof notificationTones)[number];

type NotificationPhase = "toast" | "chip";

/** A way to solve what the notification is about. Pressing it sends `event` to the window. */
interface NotificationAction {
   label: string;
   event: string;
}

export interface NotificationEntry {
   id: number;
   key: string | null;
   condition: boolean;
   title: string;
   detail: string;
   tone: NotificationTone;
   chip: boolean;
   createdAt: number;
   /** Offers to bring back the clips deleted last. */
   undo: boolean;
   action: NotificationAction | undefined;
   phase: NotificationPhase;
}

export interface NotificationInput {
   message: string;
   detail?: string;
   tone?: NotificationTone;
   chip?: boolean;
   toast?: boolean;
   key?: string;
   undo?: boolean;
   action?: NotificationAction | undefined;
}

interface NotificationState {
   entries: NotificationEntry[];
   open: number | null;
}

const MAX_ENTRIES = 20;
// A resolved problem still stays this long, so a notice that flickers in and out can be read.
const RESOLVED_SHOWN_MS = 5_000;
const CHIP_LIFETIME: Record<NotificationTone, number> = { error: 5 * 60_000, warning: 5 * 60_000, success: 30_000 };
// Lost footage usually happens behind a game, so these stay until they're dismissed or resolved.
const lastingKeys = new Set(["capture", "save", "save-timeout"]);

let state: NotificationState = { entries: [], open: null };
const listeners = new Set<() => void>();
let nextId = 1;
const dismissedConditions = new Map<string, string>();
const conditionMessages = new Map<string, string>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function commit(next: NotificationState) {
   state = next;
   for (const listener of listeners) listener();
}

function splitMessage(message: string): { title: string; detail: string } {
   const text = message.trim();
   const match = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(text);
   const title = (match ? match[1]! : text).replace(/(?<!\.)\.$/, "");
   return { title, detail: match ? match[2]!.trim() : "" };
}

function create(input: NotificationInput, condition: boolean): NotificationEntry | null {
   const split = splitMessage(input.message);
   if (!split.title) return null;
   const tone = input.tone ?? "success";
   const entry: NotificationEntry = {
      id: nextId++,
      key: input.key ?? null,
      condition,
      title: split.title,
      detail: input.detail?.trim() || split.detail,
      tone,
      chip: condition || !!input.chip || input.toast === false,
      createdAt: Date.now(),
      undo: !!input.undo,
      action: input.action,
      phase: input.toast === false ? "chip" : "toast",
   };
   return entry;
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
         setTimeout(() => expireChip(entry.id), CHIP_LIFETIME[entry.tone])
      );
   }
}

function expireChip(id: number) {
   timers.delete(id);
   if (state.open === id) {
      timers.set(
         id,
         setTimeout(() => expireChip(id), 5_000)
      );
      return;
   }
   remove(id);
}

function update(entries: NotificationEntry[]) {
   const kept = entries.slice(0, MAX_ENTRIES);
   commit({ entries: kept, open: kept.some((item) => item.id === state.open) ? state.open : null });
   schedule();
}

export function notify(input: NotificationInput): void {
   const entry = create(input, false);
   if (!entry) return;
   if (state.entries.some((item) => item.condition && same(item, entry))) return;
   // The main process and the window can both report one failure, and only one of them may know what resolves it.
   const twin = state.entries.find((item) => !item.condition && same(item, entry));
   const merged = twin ? { ...entry, key: entry.key ?? twin.key, chip: entry.chip || twin.chip } : entry;
   update([merged, ...state.entries.filter((item) => item.condition || (item !== twin && (!merged.key || item.key !== merged.key)))]);
}

export function clearNotification(key: string): void {
   const now = Date.now();
   const cleared = state.entries.filter((item) => item.key === key && !item.condition);
   const waiting = cleared.filter((item) => now - item.createdAt < RESOLVED_SHOWN_MS);
   for (const item of waiting) setTimeout(() => remove(item.id), item.createdAt + RESOLVED_SHOWN_MS - now);
   if (cleared.length > waiting.length) update(state.entries.filter((item) => !cleared.includes(item) || waiting.includes(item)));
}

function setCondition(key: string, input: NotificationInput | null): void {
   const current = state.entries.find((item) => item.condition && item.key === key);
   if (!input || !input.message.trim()) {
      dismissedConditions.delete(key);
      conditionMessages.delete(key);
      if (current) remove(current.id);
      return;
   }
   if (dismissedConditions.get(key) === input.message) return;
   dismissedConditions.delete(key);
   conditionMessages.set(key, input.message);
   const entry = create({ ...input, key }, true);
   if (!entry) return;
   if (current) {
      if (same(current, entry) && current.tone === entry.tone) return;
      update(state.entries.map((item) => (item.id === current.id ? { ...entry, id: current.id, phase: current.phase } : item)));
      return;
   }
   update([entry, ...state.entries.filter((item) => item.condition || !same(item, entry))]);
}

export function useCondition(key: string, input: NotificationInput | null): void {
   const message = input?.message ?? "";
   const detail = input?.detail ?? "";
   const tone = input?.tone ?? "success";
   const { label = "", event = "" } = input?.action ?? {};
   useEffect(() => {
      setCondition(key, message ? { message, detail, tone, ...(event ? { action: { label, event } } : {}) } : null);
   }, [key, message, detail, tone, label, event]);
   useEffect(() => () => setCondition(key, null), [key]);
}

function remove(id: number) {
   update(state.entries.filter((item) => item.id !== id));
}

export function expire(id: number): void {
   const entry = state.entries.find((item) => item.id === id);
   if (!entry || entry.phase !== "toast") return;
   if (!entry.chip) return remove(id);
   update(state.entries.map((item) => (item.id === id ? { ...item, phase: "chip" } : item)));
}

export function dismiss(id: number): void {
   const entry = state.entries.find((item) => item.id === id);
   if (entry?.condition && entry.key) dismissedConditions.set(entry.key, conditionMessages.get(entry.key) ?? "");
   remove(id);
}

export function clearAll(): void {
   for (const entry of state.entries) if (entry.phase === "chip") dismiss(entry.id);
}

export function toggleOpen(id: number): void {
   commit({ ...state, open: state.open === id ? null : id });
}

export function closeOpen(): void {
   if (state.open !== null) commit({ ...state, open: null });
}

export function chipGroups(entries: NotificationEntry[]): { tone: NotificationTone; entries: NotificationEntry[] }[] {
   return notificationTones
      .map((tone) => ({ tone, entries: entries.filter((entry) => entry.chip && entry.phase === "chip" && entry.tone === tone) }))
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
   commit({ entries: [], open: null });
}
