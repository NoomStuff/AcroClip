import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Job } from "../../shared/types";
import { forgetDismissed, restoreDismissed } from "./notifications";
import { taskHoldMs } from "./tasks";

export interface ChipResult {
   icon: "check" | "trash";
   undo?: () => void;
   holdMs: number;
   /** Changes each time the result is shown again. */
   stamp: number;
}

export interface JobChipItem {
   key: string;
   label: string;
   detail?: string;
   /** Shown once done. The chip reserves room for whichever text is longer, so it never changes width. */
   outcome?: string;
   state: "active" | "done";
   /** Key of the notification that says it failed. */
   failure?: string;
   result?: ChipResult;
}

const resultIcons = { check: Check, trash: Trash2 };
const ease = "cubic-bezier(0.22, 0.8, 0.3, 1)";
const active = (job: Job) => job.state === "queued" || job.state === "running";
const slideMs = 300;
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Chips for running jobs, plus jobs seen running that just completed, held while their outcome shows. */
export function useJobChips(jobs: readonly Job[] | undefined): JobChipItem[] {
   const seen = useRef(new Set<string>());
   const finished = useRef(new Map<string, number>());
   const [now, setNow] = useState(() => Date.now());
   const list = jobs ?? [];
   for (const job of list) {
      if (active(job)) seen.current.add(job.id);
      else if (seen.current.delete(job.id) && job.state === "complete") finished.current.set(job.id, Date.now() + taskHoldMs);
   }
   const next = Math.min(Infinity, ...finished.current.values());
   useEffect(() => {
      if (!Number.isFinite(next)) return;
      const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
      return () => clearTimeout(timer);
   }, [next, now]);
   for (const [id, until] of finished.current) if (until <= now) finished.current.delete(id);
   return list.flatMap((job): JobChipItem[] => {
      const shown = { key: job.id, label: job.label, outcome: job.outcome, failure: `shareable:${job.clipId}` };
      if (active(job)) return [{ ...shown, state: "active" }];
      return finished.current.has(job.id) ? [{ ...shown, state: "done" }] : [];
   });
}

/**
 * Slides each keyed child from where it last sat to where it sits now. Places are measured from the container's right
 * edge, since the status bar grows leftward.
 */
export function slideChildren(container: HTMLElement, places: Map<string, number>, key: (child: HTMLElement) => string | undefined): void {
   const next = new Map<string, number>();
   for (const child of Array.from(container.children) as HTMLElement[]) {
      const id = key(child);
      // A hidden child has no place, so it can't slide in from one when it shows.
      if (!id || child.dataset["exiting"] !== undefined || !child.offsetParent) continue;
      // offsetLeft counts from the container only when it is the positioned ancestor.
      const right = child.offsetParent === container ? container.offsetWidth : container.offsetLeft + container.offsetWidth;
      const place = right - child.offsetLeft - child.offsetWidth;
      next.set(id, place);
      const before = places.get(id);
      if (before === undefined || still() || Math.abs(place - before) < 0.5) continue;
      child.animate([{ transform: `translateX(${place - before}px)` }, { transform: "none" }], { duration: slideMs, easing: ease, composite: "add" });
   }
   places.clear();
   for (const [id, place] of next) places.set(id, place);
}

interface Row {
   chip: JobChipItem;
   exiting: boolean;
}

/**
 * New chips rise in on the left like the capture bar, so the newest job sits furthest from the edge. A leaving chip lifts out where it was while the others slide into its place,
 * like rows in a MotionList. `onLayout` runs after every change, so neighbours outside the list can follow.
 */
export function JobChips({ chips, onLayout }: { chips: readonly JobChipItem[]; onLayout?: () => void }) {
   const root = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, number>());
   const arrivals = useRef({ next: 0, order: new Map<string, number>() });
   const newestFirst = (list: readonly JobChipItem[]) => {
      const { order } = arrivals.current;
      const present = new Set(list.map((chip) => chip.key));
      for (const key of order.keys()) if (!present.has(key)) order.delete(key);
      for (const chip of list) if (!order.has(chip.key)) order.set(chip.key, arrivals.current.next++);
      return [...list].sort((a, b) => order.get(b.key)! - order.get(a.key)!);
   };
   const [snapshot, setSnapshot] = useState(() => ({ chips, rows: newestFirst(chips).map((chip): Row => ({ chip, exiting: false })) }));
   if (snapshot.chips !== chips) {
      const present = new Set(chips.map((chip) => chip.key));
      const rows = newestFirst(chips).map((chip): Row => ({ chip, exiting: false }));
      snapshot.rows.forEach((row, index) => {
         if (!present.has(row.chip.key)) rows.splice(Math.min(index, rows.length), 0, { ...row, exiting: true });
      });
      setSnapshot({ chips, rows });
   }
   useLayoutEffect(() => {
      const list = root.current;
      if (!list) return;
      const edge = list.offsetWidth;
      for (const element of Array.from(list.children) as HTMLElement[]) {
         if (element.dataset["exiting"] === undefined || element.dataset["leaving"] !== undefined) continue;
         const key = element.dataset["chip"]!;
         element.dataset["leaving"] = "";
         // Out of the flow at its last place, so the rest close the gap while it lifts away.
         element.style.right = `${places.current.get(key) ?? edge - element.offsetLeft - element.offsetWidth}px`;
         const remove = () => setSnapshot((current) => ({ ...current, rows: current.rows.filter((row) => row.chip.key !== key || !row.exiting) }));
         if (still()) {
            remove();
            continue;
         }
         element.animate(
            [
               { opacity: 1, transform: "none" },
               { opacity: 0, transform: "translateY(-8px)" },
            ],
            {
               duration: 200,
               easing: "ease-in",
               fill: "forwards",
            }
         ).onfinish = remove;
      }
      slideChildren(list, places.current, (child) => child.dataset["chip"]);
      onLayout?.();
   }, [snapshot.rows, onLayout]);
   return (
      <div className="job-chips" role="list" aria-label="Activity" ref={root} data-slot="jobs">
         {snapshot.rows.map(({ chip, exiting }) => (
            <JobChip key={chip.key} chip={chip} exiting={exiting} />
         ))}
      </div>
   );
}

function JobChip({ chip, exiting }: { chip: JobChipItem; exiting: boolean }) {
   const { result } = chip;
   const done = chip.state === "done";
   const element = useRef<HTMLSpanElement>(null);
   const shown = useRef({ stamp: result?.stamp, width: 0 });
   useLayoutEffect(() => {
      const node = element.current;
      if (!node) return;
      const { stamp, width } = shown.current;
      shown.current = { stamp: result?.stamp, width: node.offsetWidth };
      if (stamp === result?.stamp || still()) return;
      node.animate([{ color: "#fff", background: "color-mix(in srgb, var(--accent) 55%, transparent)" }, {}], { duration: 420, easing: "ease-out" });
      // In step with the neighbours that slide over.
      if (width && width !== node.offsetWidth) node.animate([{ width: `${width}px` }, { width: `${node.offsetWidth}px` }], { duration: slideMs, easing: ease });
   }, [result?.stamp]);
   const Icon = done ? resultIcons[result?.icon ?? "check"] : LoaderCircle;
   return (
      <span
         ref={element}
         className={`job-chip${done ? " done" : ""}${result ? " result" : ""}`}
         role={exiting ? undefined : "listitem"}
         aria-hidden={exiting || undefined}
         inert={exiting}
         data-chip={chip.key}
         data-source={chip.failure ?? chip.key}
         data-exiting={exiting ? "" : undefined}
      >
         <Icon size={12} className={done ? undefined : "spin"} />
         <span
            className={`job-chip-text${result ? " truncate" : ""}`}
            role={result ? "status" : undefined}
            data-tooltip={result ? (chip.detail ?? chip.label) : undefined}
            data-tooltip-overflow={result && !chip.detail ? "" : undefined}
         >
            {result ? (
               chip.label
            ) : (
               <>
                  <span aria-hidden={done}>{chip.label}</span>
                  {chip.outcome && <span aria-hidden={!done}>{chip.outcome}</span>}
               </>
            )}
         </span>
         {result?.undo && (
            <button className="chip-undo" aria-keyshortcuts="Control+Z" onClick={result.undo}>
               Undo
               <svg key={result.stamp} viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                  <circle cx="6" cy="6" r="4.5" pathLength="100" style={{ animationDuration: `${result.holdMs}ms` }} />
               </svg>
            </button>
         )}
      </span>
   );
}

/** Ctrl+Z takes back the newest result that can be, else the last dismissed problem, unless someone typed since. Then undo is for their text again. */
export function useUndoKey(chips: readonly JobChipItem[]): void {
   const newest = chips.reduce<ChipResult | undefined>((found, { result }) => (result?.undo && result.stamp > (found?.stamp ?? 0) ? result : found), undefined);
   useEffect(() => {
      let typed = false;
      const input = () => {
         typed = true;
         forgetDismissed();
      };
      const key = (event: KeyboardEvent) => {
         if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z") return;
         const undo = typed ? undefined : newest?.undo;
         if (!undo && !restoreDismissed()) return;
         event.preventDefault();
         undo?.();
      };
      window.addEventListener("input", input);
      window.addEventListener("keydown", key);
      return () => {
         window.removeEventListener("input", input);
         window.removeEventListener("keydown", key);
      };
   }, [newest]);
}
