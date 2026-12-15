import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Job } from "../../shared/types";
import { glide } from "./notification-motion";

export interface JobChipItem {
   key: string;
   label: string;
   /** Shown once done. The chip reserves room for whichever text is longer, so it never changes width. */
   outcome?: string;
   state: "active" | "done";
}

/** Matches the done animations on .job-chip.done in App.css. */
const doneMs = 2000;
const active = (job: Job) => job.state === "queued" || job.state === "running";

/** Chips for running jobs, plus jobs seen running that just completed, held while their outcome shows. */
export function useJobChips(jobs: readonly Job[] | undefined): JobChipItem[] {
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
   return list.flatMap((job): JobChipItem[] => {
      const shown = { key: job.id, label: job.label, outcome: job.outcome };
      if (active(job)) return [{ ...shown, state: "active" }];
      return finished.current.has(job.id) ? [{ ...shown, state: "done" }] : [];
   });
}

/** New chips rise in like the capture bar, done chips fade out, and the others glide to their new places. */
export function JobChips({ chips }: { chips: readonly JobChipItem[] }) {
   const list = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, { x: number; y: number }>());
   useLayoutEffect(() => {
      if (list.current) glide(list.current, places.current, (child) => child.dataset["chip"]);
   });
   if (!chips.length) return null;
   return (
      <div className="job-chips" role="list" aria-label="Activity" ref={list}>
         {chips.map((chip) => (
            <JobChip key={chip.key} chip={chip} />
         ))}
      </div>
   );
}

function JobChip({ chip }: { chip: JobChipItem }) {
   const done = chip.state === "done";
   return (
      <span className={`job-chip${done ? " done" : ""}`} role="listitem" data-chip={chip.key}>
         {done ? <Check size={12} /> : <LoaderCircle size={12} className="spin" />}
         <span className="job-chip-text">
            <span aria-hidden={done}>{chip.label}</span>
            {chip.outcome && <span aria-hidden={!done}>{chip.outcome}</span>}
         </span>
      </span>
   );
}
