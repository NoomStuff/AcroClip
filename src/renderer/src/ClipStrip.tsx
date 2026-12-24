import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { Clip } from "../../shared/types";
import { formatTime } from "./format";
import { useThumbnailImage } from "./useThumbnailImage";

const tile = 100;
const step = tile + 8;
const spare = 4;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The clips Previous and Next go through, as pictures under the video. They stay in place, and the outline moves to the one that plays. */
export const ClipStrip = memo(function ClipStrip({
   clips,
   index,
   disabled,
   open,
}: {
   clips: readonly Clip[];
   index: number;
   disabled: boolean;
   open: (clip: Clip, index: number) => void;
}) {
   const strip = useRef<HTMLDivElement>(null);
   const outline = useRef<HTMLSpanElement>(null);
   const [view, setView] = useState({ first: 0, end: 0 });
   // Tagging or renaming hands over new clip objects. Only a different list starts over.
   const list = useMemo(() => clips.map((clip) => clip.id).join("\n"), [clips]);

   useLayoutEffect(() => {
      const node = strip.current;
      if (!node) return;
      const measure = () => {
         const first = Math.max(0, Math.floor(node.scrollLeft / step) - spare);
         const end = node.clientWidth ? Math.ceil((node.scrollLeft + node.clientWidth) / step) + spare : 0;
         setView((current) => (current.first === first && current.end === end ? current : { first, end }));
      };
      let heading: number | null = null;
      const settle = () => (heading = null);
      const wheel = (event: WheelEvent) => {
         if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
         event.preventDefault();
         const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
         // Touchpads send many small steps that are smooth already.
         if (Math.abs(delta) < 40 || reducedMotion()) {
            node.scrollLeft += delta;
            return;
         }
         heading = Math.min(node.scrollWidth - node.clientWidth, Math.max(0, (heading ?? node.scrollLeft) + delta * 2));
         node.scrollTo({ left: heading, behavior: "smooth" });
      };
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      node.addEventListener("scroll", measure, { passive: true });
      node.addEventListener("scrollend", settle);
      node.addEventListener("wheel", wheel, { passive: false });
      return () => {
         observer.disconnect();
         node.removeEventListener("scroll", measure);
         node.removeEventListener("scrollend", settle);
         node.removeEventListener("wheel", wheel);
      };
   }, []);

   const shown = view.end > 0;
   const outlined = useRef<{ index: number; list: string } | null>(null);
   const glide = useRef<Animation | null>(null);
   useLayoutEffect(() => {
      const node = strip.current;
      const mark = outline.current;
      if (!node || !mark || !shown) {
         outlined.current = null;
         return;
      }
      const before = outlined.current;
      outlined.current = { index, list };
      const stepped = before?.list === list && !reducedMotion();
      const left = index * step;
      // Keeps a neighbour in view on both sides, so there's always a next picture to go to.
      if (left - step < node.scrollLeft || left + tile + step > node.scrollLeft + node.clientWidth)
         node.scrollTo({ left: left - (node.clientWidth - tile) / 2, behavior: stepped ? "smooth" : "instant" });
      if (!stepped || before.index === index) return;
      const from = (before.index - index) * step + new DOMMatrixReadOnly(getComputedStyle(mark).transform).m41;
      glide.current?.cancel();
      glide.current = mark.animate([{ transform: `translateX(${from}px)` }, { transform: "none" }], { duration: 320, easing: "cubic-bezier(.22,.8,.3,1)" });
   }, [index, list, shown]);

   const keyDown = (event: KeyboardEvent) => {
      const by = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      // Arrows after a click run the player's shortcuts. Only tabbed focus walks the pictures.
      if (!by || event.altKey || event.ctrlKey || event.metaKey || !document.documentElement.hasAttribute("data-keyboard")) return;
      event.preventDefault();
      event.stopPropagation();
      const from = Number((event.target as HTMLElement).dataset["index"]);
      strip.current?.querySelector<HTMLElement>(`[data-index="${from + by}"]`)?.focus();
   };
   const mounted = clips.slice(view.first, view.end);
   const tabStop = index >= view.first && index < view.first + mounted.length ? index : view.first;
   return (
      <div className="clip-strip" role="group" aria-label="Next up" ref={strip} inert={disabled} onKeyDown={keyDown}>
         <div style={{ width: clips.length * step - (step - tile) }}>
            {mounted.map((clip, offset) => {
               const at = view.first + offset;
               return <StripTile key={clip.id} clip={clip} index={at} current={at === index} tabStop={at === tabStop} open={open} />;
            })}
            <span className="clip-strip-outline" ref={outline} style={{ left: index * step }} />
         </div>
      </div>
   );
});

const StripTile = memo(function StripTile({
   clip,
   index,
   current,
   tabStop,
   open,
}: {
   clip: Clip;
   index: number;
   current: boolean;
   tabStop: boolean;
   open: (clip: Clip, index: number) => void;
}) {
   const thumbnail = useThumbnailImage(clip.thumbnail);
   return (
      <button
         className="clip-strip-tile"
         style={{ left: index * step }}
         data-index={index}
         tabIndex={tabStop ? 0 : -1}
         aria-label={`Play ${clip.name}`}
         aria-current={current || undefined}
         data-tooltip={clip.name}
         onClick={() => !current && open(clip, index)}
      >
         {thumbnail.src && (
            <img src={thumbnail.src} alt="" decoding="async" draggable={false} data-ready={thumbnail.ready || undefined} onLoad={thumbnail.onLoad} />
         )}
         {clip.duration > 0 && <span className="tabular">{formatTime(clip.duration)}</span>}
      </button>
   );
});
