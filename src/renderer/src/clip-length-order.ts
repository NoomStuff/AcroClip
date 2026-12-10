import { useRef, useState } from "react";
import type { FocusEvent } from "react";
import type { ClipLength } from "../../shared/clip-lengths";

const longestFirst = (ids: readonly string[], lengths: readonly ClipLength[]) =>
   [...ids].sort((a, b) => lengths[ids.indexOf(b)]!.seconds - lengths[ids.indexOf(a)]!.seconds);

// Rows keep their place while being edited and re-sort once focus leaves the group.
export function useClipLengthRows(lengths: readonly ClipLength[]) {
   const next = useRef(0);
   const fresh = () => `length-${next.current++}`;
   const [ids, setIds] = useState(() => lengths.map(fresh));
   const [order, setOrder] = useState(() => longestFirst(ids, lengths));
   let current = ids;
   if (ids.length !== lengths.length) {
      current = lengths.map((_, index) => ids[index] ?? fresh());
      setIds(current);
      setOrder(longestFirst(current, lengths));
   }
   const shown = [...order.filter((id) => current.includes(id)), ...current.filter((id) => !order.includes(id))];
   return {
      rows: shown.map((id) => ({ id, index: current.indexOf(id) })),
      onBlur: (event: FocusEvent<HTMLElement>) => {
         if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOrder(longestFirst(current, lengths));
      },
      added: (after: readonly ClipLength[]) => {
         const grown = [...current, fresh()];
         setIds(grown);
         setOrder(longestFirst(grown, after));
      },
      removed: (index: number) => setIds(current.filter((_, at) => at !== index)),
   };
}
