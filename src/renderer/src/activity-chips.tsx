import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Job } from "../../shared/types";

export interface Activity {
   key: string;
   label: string;
   /** Shown once done. The chip reserves room for whichever text is longer, so it never changes width. */
   outcome?: string;
   state: "active" | "done";
}

/** Matches the chip-leave animation in App.css. */
const doneMs = 2200;
const active = (job: Job) => job.state === "queued" || job.state === "running";

/** Chips for running jobs, plus jobs seen running that just completed, held while their outcome shows. */
export function useJobActivities(jobs: readonly Job[] | undefined): Activity[] {
   const seen = useRef(new Set<string>());
   const finished = useRef(new Map<string, number>());
   const [now, setNow] = useState(() => Date.now());
   const list = jobs ?? [];
   for (const job of list) {
      if (active(job)) seen.current.add(job.id);
      else if (seen.current.delete(job.id) && job.state === "complete") finished.current.set(job.id, Date.now() + doneMs);
   }
   const next = Math.min(Infinity, ...finished.current.values());
   useEffect(() => {
      if (!Number.isFinite(next)) return;
      const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
      return () => clearTimeout(timer);
   }, [next, now]);
   for (const [id, until] of finished.current) if (until <= now) finished.current.delete(id);
   return list.flatMap((job): Activity[] => {
      const shown = { key: job.id, label: job.label, outcome: job.outcome };
      if (active(job)) return [{ ...shown, state: "active" }];
      return finished.current.has(job.id) ? [{ ...shown, state: "done" }] : [];
   });
}

export function ActivityChip({ activity }: { activity: Activity }) {
   const chip = useRef<HTMLSpanElement>(null);
   const [width, setWidth] = useState<number | undefined>(undefined);
   const done = activity.state === "done";
   // The leave animation collapses from the chip's own width, so the chips after it slide over.
   useLayoutEffect(() => {
      if (done && chip.current) setWidth(chip.current.offsetWidth);
   }, [done]);
   return (
      <span
         ref={chip}
         className={`status-chip ${done ? "done" : "progress"}`}
         role="listitem"
         style={width ? ({ "--chip-width": `${width}px` } as CSSProperties) : undefined}
      >
         {done ? <Check size={12} /> : <LoaderCircle size={12} className="spin" />}
         <span className="status-chip-text">
            <span aria-hidden={done}>{activity.label}</span>
            {activity.outcome && <span aria-hidden={!done}>{activity.outcome}</span>}
         </span>
      </span>
   );
}
