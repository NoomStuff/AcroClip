import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Job } from "../../shared/types";

export interface Activity {
   key: string;
   label: string;
   state: "active" | "done";
}

/** Matches the length of the chip-done animation in App.css. */
const doneMs = 2400;
const active = (job: Job) => job.state === "queued" || job.state === "running";

/** Chips for running jobs, plus jobs seen running that just completed, held while their done state shows. */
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
      if (active(job)) return [{ key: job.id, label: job.label, state: "active" }];
      return finished.current.has(job.id) ? [{ key: job.id, label: job.label, state: "done" }] : [];
   });
}

export function ActivityChip({ activity }: { activity: Activity }) {
   const chip = useRef<HTMLSpanElement>(null);
   const width = useRef<number | undefined>(undefined);
   // The chip keeps the width it had while running, so the outcome doesn't shift its neighbours.
   useLayoutEffect(() => {
      if (activity.state === "active" && chip.current) width.current = chip.current.offsetWidth;
   });
   const done = activity.state === "done";
   return (
      <span
         ref={chip}
         className={`status-chip ${done ? "done" : "progress"}`}
         role="listitem"
         style={done && width.current ? { width: width.current } : undefined}
      >
         {done ? <Check size={12} /> : <LoaderCircle size={12} className="spin" />}
         <span className="status-chip-label">{activity.label}</span>
      </span>
   );
}
