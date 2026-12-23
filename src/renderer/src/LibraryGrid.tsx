import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { gridPlaces, gridRows, measuredRows, rowKey, rowOffsets, rowsInView, rowsResized } from "./grid-window";
import type { GridItemKind, GridMeasure, GridPlace, GridSizes } from "./grid-window";

// Keep rows just outside the viewport mounted so Tab always lands on a real card.
const overscan = 600;
const scrollIdleMs = 200;
const estimates: Record<"grid" | "list", GridSizes> = {
   grid: { columns: 3, gap: 16, card: 227, placeholder: 227, header: 23, firstHeader: 9 },
   list: { columns: 1, gap: 2, card: 93, placeholder: 93, header: 35, firstHeader: 21 },
};

export function LibraryGrid<Item>({
   grid,
   scroller,
   view,
   visible,
   items,
   kind,
   itemKey,
   render,
   natural,
   onSettled,
}: {
   grid: RefObject<HTMLDivElement | null>;
   scroller: RefObject<HTMLElement | null>;
   view: "grid" | "list";
   visible: boolean;
   items: readonly Item[];
   kind: (item: Item) => GridItemKind;
   itemKey: (item: Item) => string;
   render: (item: Item) => ReactNode;
   natural: <Result>(read: () => Result) => Result;
   onSettled: (place: (key: string) => GridPlace | undefined) => void;
}) {
   // `layout` names the column tracks the heights were measured at. Other widths give other heights.
   const [measured, setMeasured] = useState<(GridMeasure & { view: "grid" | "list"; layout: string }) | null>(null);
   const measure = measured?.view === view ? measured : null;
   const sizes = measure?.sizes ?? estimates[view];
   const rows = useMemo(() => gridRows(items.map(kind), sizes.columns), [items, kind, sizes.columns]);
   const keys = useMemo(() => rows.map((row, index) => rowKey(row, index, (item) => itemKey(items[item]!))), [rows, items, itemKey]);
   const heights = measure?.heights;
   const offsets = useMemo(() => rowOffsets(rows, sizes, heights && ((index) => heights.get(keys[index]!))), [rows, sizes, heights, keys]);
   const [range, setRange] = useState({ first: 0, end: 0 });
   const first = Math.min(range.first, rows.length);
   const end = Math.min(Math.max(range.end, first), rows.length);
   const before = offsets[first]! - sizes.gap;
   const after = offsets[rows.length]! - offsets[end]! - sizes.gap;
   const observedResize = useRef(false);
   const anchoring = useRef<ReturnType<typeof setTimeout>>(undefined);
   const current = useRef({ items, itemKey, rows, keys, offsets, measure, sizes, view, first, end, before, natural, onSettled });
   current.current = { items, itemKey, rows, keys, offsets, measure, sizes, view, first, end, before, natural, onSettled };
   const update = useCallback(() => {
      const element = grid.current,
         viewport = scroller.current;
      if (!element || !viewport || !viewport.clientHeight) return;
      const { items, itemKey, rows, keys, offsets, measure, sizes, view, first, end, before, natural, onSettled } = current.current;
      const { layout, columns, gap, mounted } = natural(() => {
         const style = getComputedStyle(element);
         const tracks = style.gridTemplateRows.split(" ").map(Number.parseFloat);
         const mounted = tracks.slice(before > 0 ? 1 : 0, (before > 0 ? 1 : 0) + end - first);
         const widths = style.gridTemplateColumns.split(" ").map(Number.parseFloat);
         const columnGap = Number.parseFloat(style.columnGap) || 0;
         return {
            layout: widths.map((width) => Math.round(width * 2) / 2).join(" "),
            gap: Number.parseFloat(style.rowGap) || 0,
            mounted: mounted.every(Number.isFinite) ? mounted : [],
            columns: widths.every(Number.isFinite) ? widths.map((_, index) => widths.slice(0, index).reduce((left, width) => left + width + columnGap, 0)) : [],
         };
      });
      // Only an observer-reported resize resets known heights. A row mounted mid-animation would otherwise chase its neighbours forever.
      const resized = observedResize.current;
      observedResize.current = false;
      const base: GridMeasure =
         measure?.layout === layout && measure.sizes.gap === gap && !(resized && rowsResized(measure, keys, first, mounted))
            ? measure
            : { sizes: { ...sizes, columns: Math.max(1, columns.length), gap }, learned: new Set(), heights: new Map() };
      // Rows are packed by the measured column count, so a different count is placed again before its rows are read.
      const next = base.sizes.columns === sizes.columns ? measuredRows(base, rows, keys, first, mounted) : base;
      if (next !== measure) {
         setMeasured({ ...next, view, layout });
         return;
      }
      const top = viewport.getBoundingClientRect().top - element.getBoundingClientRect().top;
      const window = rowsInView(offsets, top - overscan, top + viewport.clientHeight + overscan);
      if (window.first === first && window.end === end) {
         clearTimeout(anchoring.current);
         anchoring.current = setTimeout(() => (viewport.style.overflowAnchor = ""), scrollIdleMs);
         onSettled(gridPlaces((index) => itemKey(items[index]!), rows, offsets, columns));
         return;
      }
      // Spacers keep cards in place. Scroll anchoring would scroll to compensate for unmounted rows, which mounts them again.
      // Chromium can still follow a card it picked a frame earlier, so anchoring only returns once scrolling has stopped.
      clearTimeout(anchoring.current);
      viewport.style.overflowAnchor = "none";
      setRange(window);
   }, [grid, scroller]);
   useLayoutEffect(() => {
      if (visible) update();
   });
   useEffect(() => {
      const element = grid.current,
         viewport = scroller.current;
      if (!element || !viewport || !visible) return;
      viewport.addEventListener("scroll", update, { passive: true });
      // Focus scrolls its target into view at once. Following it here keeps the next row mounted for the next Tab.
      element.addEventListener("focusin", update);
      // The list's thumbnails resize over several frames without a render.
      const observer = new ResizeObserver(() => {
         observedResize.current = true;
         update();
      });
      observer.observe(element);
      observer.observe(viewport);
      return () => {
         viewport.removeEventListener("scroll", update);
         element.removeEventListener("focusin", update);
         observer.disconnect();
         clearTimeout(anchoring.current);
         viewport.style.overflowAnchor = "";
      };
   }, [grid, scroller, visible, update]);
   const start = rows[first]?.start ?? items.length;
   const stop = end > first ? rows[end - 1]!.end : start;
   return (
      <div className="clip-grid" data-view={view} ref={grid}>
         {before > 0 && <div className="clip-grid-spacer" style={{ height: before }} aria-hidden="true" />}
         {items.slice(start, stop).map(render)}
         {after > 0 && <div className="clip-grid-spacer" style={{ height: after }} aria-hidden="true" />}
      </div>
   );
}
