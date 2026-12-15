import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Job } from "../../shared/types";

export interface JobChipItem {
   key: string;
   label: string;
   /** Shown once done. The chip reserves room for whichever text is longer, so it never changes width. */
   outcome?: string;
   state: "active" | "done";
}

/** How long a done chip shows its outcome before it leaves. */
const holdMs = 1800;
const ease = "cubic-bezier(0.22, 0.8, 0.3, 1)";
const active = (job: Job) => job.state === "queued" || job.state === "running";
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Chips for running jobs, plus jobs seen running that just completed, held while their outcome shows. */
export function useJobChips(jobs: readonly Job[] | undefined): JobChipItem[] {
   const seen = useRef(new Set<string>());
   const finished = useRef(new Map<string, number>());
   const [now, setNow] = useState(() => Date.now());
   const list = jobs ?? [];
   for (const job of list) {
      if (active(job)) seen.current.add(job.id);
      else if (seen.current.delete(job.id) && job.state === "complete") finished.current.set(job.id, Date.now() + holdMs);
   }
   const next = Math.min(Infinity, ...finished.current.values());
   useEffect(() => {
      if (!Number.isFinite(next)) return;
      const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
      return () => clearTimeout(timer);
   }, [next, now]);
   for (const [id, until] of finished.current) if (until <= now) finished.current.delete(id);
   return list.flatMap((job): JobChipItem[] => {
      const shown = { key: job.id, label: job.label, outcome: job.outcome };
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
      child.animate([{ transform: `translateX(${place - before}px)` }, { transform: "none" }], { duration: 300, easing: ease, composite: "add" });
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
   const done = chip.state === "done";
   return (
      <span
         className={`job-chip${done ? " done" : ""}`}
         role={exiting ? undefined : "listitem"}
         aria-hidden={exiting || undefined}
         data-chip={chip.key}
         data-exiting={exiting ? "" : undefined}
      >
         {done ? <Check size={12} /> : <LoaderCircle size={12} className="spin" />}
         <span className="job-chip-text">
            <span aria-hidden={done}>{chip.label}</span>
            {chip.outcome && <span aria-hidden={!done}>{chip.outcome}</span>}
         </span>
      </span>
   );
}
