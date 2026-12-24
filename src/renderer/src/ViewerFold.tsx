import { useId } from "react";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useStoredState } from "./stored-state";

const parsers = {
   details: (raw: string | null) => raw !== "false",
   "up-next": (raw: string | null) => raw === "true",
};

/** A part of the player's sidebar that folds away. Whether it's open stays the same for every clip. */
export function ViewerFold({ id, label, count, children }: { id: keyof typeof parsers; label: string; count?: number; children: ReactNode }) {
   const content = useId();
   const [open, setOpen] = useStoredState(`acroclip.player.open.${id}`, parsers[id], String);
   return (
      <section className="viewer-fold" aria-label={label}>
         <button className="fold-control" aria-expanded={open} aria-controls={content} onClick={() => setOpen((current) => !current)}>
            <ChevronRight size={12} aria-hidden="true" />
            {label}
            {count !== undefined && <span className="clip-group-count">{count}</span>}
         </button>
         <div className="fold" data-open={open || undefined} id={content} inert={!open} aria-hidden={!open}>
            <div>{children}</div>
         </div>
      </section>
   );
}
