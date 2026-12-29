import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

const slide = "cubic-bezier(.22,.8,.3,1)";
const spring = "cubic-bezier(.22,1.7,.36,1)";

/** Wrapping items that glide to their new spot when one before them is added or removed. MotionList does the same for single rows and columns. */
export function MotionFlow<T extends { id: string }>({
   items,
   label,
   className,
   children,
}: {
   items: readonly T[];
   label: string;
   className: string;
   children: (item: T) => ReactNode;
}) {
   const ids = items.map((item) => item.id).join("\n");
   const [seen, setSeen] = useState({ ids, items });
   const [leaving, setLeaving] = useState<readonly T[]>([]);
   if (seen.ids !== ids) {
      const present = new Set(items.map((item) => item.id));
      setSeen({ ids, items });
      setLeaving([...leaving, ...seen.items].filter((item) => !present.has(item.id)));
   }
   const root = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, { left: number; top: number }>());
   const glides = useRef(new Map<string, Animation>());
   const exits = useRef(new Map<string, Animation>());
   useLayoutEffect(() => {
      const flow = root.current;
      if (!flow) return;
      const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
      const first = places.current.size === 0;
      const next = new Map<string, { left: number; top: number }>();
      const nodes = Array.from(flow.children).filter((node): node is HTMLElement => node instanceof HTMLElement);
      // Changes can come faster than the motion they start, so each one goes on from what's on screen.
      const looks = new Map(
         nodes.map((node) => {
            const { opacity, scale, translate } = getComputedStyle(node);
            const [left = 0, top = 0] = translate === "none" ? [] : translate.split(" ").map(parseFloat);
            return [node, { opacity, scale: scale === "none" ? "1" : scale, left, top }];
         })
      );
      for (const node of nodes) {
         const key = node.dataset["flowKey"]!;
         const before = places.current.get(key);
         const { opacity, scale, ...shift } = looks.get(node)!;
         const exit = exits.current.get(key);
         if (node.dataset["leaving"] !== undefined) {
            if (before) next.set(key, before);
            if (exit) continue;
            const remove = () => {
               exits.current.delete(key);
               places.current.delete(key);
               setLeaving((current) => current.filter((item) => item.id !== key));
            };
            if (still) {
               remove();
               continue;
            }
            if (before) {
               node.style.left = `${before.left}px`;
               node.style.top = `${before.top}px`;
            }
            const motion = node.animate(
               [
                  { opacity, scale },
                  { opacity: 0, scale: 0.8 },
               ],
               { duration: 160, easing: "ease-out", fill: "forwards" }
            );
            motion.onfinish = remove;
            exits.current.set(key, motion);
            continue;
         }
         node.style.removeProperty("left");
         node.style.removeProperty("top");
         const after = { left: node.offsetLeft, top: node.offsetTop };
         next.set(key, after);
         exit?.cancel();
         exits.current.delete(key);
         if (still || (first && !exit)) continue;
         if (!before || exit)
            node.animate([exit ? { opacity, scale } : { opacity: 0, scale: 0.6 }, { opacity: 1, offset: 0.5 }, { scale: 1 }], {
               duration: 440,
               easing: spring,
            });
         if (!before || (Math.abs(before.left - after.left) < 0.5 && Math.abs(before.top - after.top) < 0.5)) continue;
         glides.current.get(key)?.cancel();
         glides.current.set(
            key,
            node.animate([{ translate: `${before.left - after.left + shift.left}px ${before.top - after.top + shift.top}px` }, { translate: "0px 0px" }], {
               duration: 300,
               easing: slide,
            })
         );
      }
      places.current = next;
   }, [ids]);
   useLayoutEffect(() => {
      const flow = root.current;
      if (!flow) return;
      // Resizing the sidebar can rewrap the items, so the next change starts from where they are then.
      const observer = new ResizeObserver(() => {
         for (const node of flow.children)
            if (node instanceof HTMLElement && node.dataset["leaving"] === undefined && node.offsetWidth)
               places.current.set(node.dataset["flowKey"]!, { left: node.offsetLeft, top: node.offsetTop });
      });
      observer.observe(flow);
      return () => observer.disconnect();
   }, []);
   return (
      <div className={`motion-flow ${className}`} aria-label={label} role="group" ref={root} data-empty={!items.length || undefined}>
         {[...items, ...leaving.filter((item) => !items.some((other) => other.id === item.id))].map((item) => {
            const gone = !items.includes(item);
            return (
               <div key={item.id} data-flow-key={item.id} data-leaving={gone ? "" : undefined} inert={gone}>
                  {children(item)}
               </div>
            );
         })}
      </div>
   );
}
