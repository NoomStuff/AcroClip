import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ListenButton } from "./AudioListening";
import { AudioMeter } from "./AudioMeter";
import { onFilterLevels } from "./desktop";
import { IconButton } from "./ui";

const floor = -60;
const historyMs = 5000;
const windowMs = 25;
// Drawing trails the newest audio by this much, so readings from both taps are in before a point scrolls into view.
const trailMs = 120;
// Differences smaller than this are rounding, not the filter.
const unchangedDb = 0.5;
const openKey = "acroclip.filterHistoryOpen";

// Switching filters eases the bands and outline from the old filter's levels to the new one's over this long.
const shiftMs = 280;
// Thresholds follow a dragged slider with this time constant instead of jumping a step per input event.
const markerMs = 70;

interface Tap {
   windows: Map<number, number>;
}
interface TapStore {
   taps: Map<string, Tap>;
   // Recorder clock to performance.now(), from the quickest recent arrival.
   offsets: number[];
}
interface Point {
   at: number;
   input: number;
   output: number;
}
interface Target {
   input: string;
   output: string;
   bypassed: boolean;
   raises: boolean;
}
interface ShownMarker {
   db: number;
   alpha: number;
}

/** Keeps recent windows of each tap where the canvas reads them every frame, so levels never re-render React. */
function useTapStore(ids: readonly string[]): TapStore {
   const store = useRef<TapStore>({ taps: new Map(), offsets: [] }).current;
   const stops = useRef(new Map<string, () => void>()).current;
   const key = ids.join("\n");
   // Taps that stay watched keep their history, so moving between filters shows the last five seconds straight away.
   useEffect(() => {
      const wanted = new Set(key ? key.split("\n") : []);
      for (const [id, stop] of stops)
         if (!wanted.has(id)) {
            stop();
            stops.delete(id);
            store.taps.delete(id);
         }
      for (const id of wanted) {
         if (stops.has(id)) continue;
         const tap: Tap = { windows: new Map() };
         store.taps.set(id, tap);
         stops.set(
            id,
            onFilterLevels(id, (peak, _rms, window) => {
               tap.windows.set(window, peak);
               for (const old of tap.windows.keys()) {
                  if (window - old <= historyMs + 1000) break;
                  tap.windows.delete(old);
               }
               store.offsets.push(performance.now() - window);
               if (store.offsets.length > 160) store.offsets.shift();
            })
         );
      }
   }, [key, store, stops]);
   useEffect(() => {
      // Main drops levels while the window is hidden, so history from before then would not line up with what comes after.
      const restart = () => {
         if (document.hidden) return;
         for (const tap of store.taps.values()) tap.windows.clear();
         store.offsets.length = 0;
      };
      document.addEventListener("visibilitychange", restart);
      return () => {
         document.removeEventListener("visibilitychange", restart);
         stops.forEach((stop) => stop());
         stops.clear();
         store.taps.clear();
         store.offsets.length = 0;
      };
   }, [store, stops]);
   return store;
}

function cssColor(node: HTMLElement, name: string): string {
   return getComputedStyle(node).getPropertyValue(name).trim();
}

// Curves through the midpoints between readings, so 40 readings a second draw as a smooth edge.
function trace(context: CanvasRenderingContext2D, xs: readonly number[], ys: readonly number[], start: boolean) {
   if (start) context.moveTo(xs[0]!, ys[0]!);
   else context.lineTo(xs[0]!, ys[0]!);
   for (let index = 1; index < xs.length - 1; index++)
      context.quadraticCurveTo(xs[index]!, ys[index]!, (xs[index]! + xs[index + 1]!) / 2, (ys[index]! + ys[index + 1]!) / 2);
   if (xs.length > 1) context.lineTo(xs.at(-1)!, ys.at(-1)!);
}

const lerp = (from: number, to: number, amount: number) => from + (to - from) * amount;
const easeOut = (amount: number) => 1 - (1 - amount) ** 3;

function levels(store: TapStore, target: Target, window: number): { input: number; output: number } | undefined {
   const input = store.taps.get(target.input)?.windows.get(window);
   if (input === undefined) return undefined;
   const output = target.bypassed ? input : store.taps.get(target.output)?.windows.get(window);
   if (output === undefined) return undefined;
   return { input, output: Math.abs(output - input) < unchangedDb ? input : output };
}

export interface MonitoredFilter {
   input: string;
   output: string;
   bypassed: boolean;
   // Whether the filter can make anything louder, which only then needs the "Added" colour.
   raises: boolean;
   label: string;
   markers: readonly { label: string; db: number }[];
}

const noMarkers: MonitoredFilter["markers"] = [];

export function FilterMonitor({
   filter,
   taps,
   sourceId,
   name,
   listenable,
   captureLevel,
}: {
   filter: MonitoredFilter | undefined;
   // Every tap in the chain, watched together while the history is open.
   taps: readonly string[];
   sourceId: string;
   name: string;
   listenable: boolean;
   captureLevel: boolean;
}) {
   const [open, setOpen] = useState(() => localStorage.getItem(openKey) === "true");
   const raises = filter?.raises ?? false;
   const store = useTapStore(open && filter ? taps : []);
   const canvas = useRef<HTMLCanvasElement>(null);
   const marks = useRef(filter?.markers ?? noMarkers);
   const target: Target = { input: filter?.input ?? "", output: filter?.output ?? "", bypassed: filter?.bypassed ?? false, raises };
   const targetKey = JSON.stringify(target);
   const shift = useRef({ from: target, to: target, start: 0 });
   useEffect(() => {
      marks.current = filter?.markers ?? noMarkers;
   });
   useEffect(() => {
      const next = JSON.parse(targetKey) as Target;
      const current = shift.current;
      shift.current = { from: current.to.input ? current.to : next, to: next, start: performance.now() };
   }, [targetKey]);
   const hasFilter = !!filter;
   useEffect(() => {
      const node = canvas.current;
      const context = node?.getContext("2d");
      if (!open || !hasFilter || !node || !context) return;
      let frame = 0;
      let last = performance.now();
      const shown = new Map<string, ShownMarker>();
      const still = matchMedia("(prefers-reduced-motion: reduce)");
      const draw = () => {
         const now = performance.now();
         const step = still.matches ? 1 : 1 - Math.exp(-(now - last) / markerMs);
         last = now;
         const ratio = devicePixelRatio || 1;
         const width = node.clientWidth,
            height = node.clientHeight;
         if (node.width !== Math.round(width * ratio) || node.height !== Math.round(height * ratio)) {
            node.width = Math.round(width * ratio);
            node.height = Math.round(height * ratio);
         }
         context.setTransform(ratio, 0, 0, ratio, 0, 0);
         context.clearRect(0, 0, width, height);
         // The top band stays clear for the legend, and the bottom inset keeps silence off the rounded edge.
         const top = 26,
            bottom = height - 4;
         const y = (db: number) => bottom - (Math.max(floor, Math.min(0, db)) / -floor + 1) * (bottom - top);
         const { from, to, start } = shift.current;
         const eased = still.matches ? 1 : easeOut(Math.min(1, (now - start) / shiftMs));
         const offset = store.offsets.length ? Math.min(...store.offsets) : 0;
         const newest = now - trailMs - offset;
         const x = (window: number) => width - ((newest - window - windowMs / 2) / historyMs) * width;
         const points: Point[] = [];
         for (const window of store.taps.get(to.input)?.windows.keys() ?? []) {
            if (window < newest - historyMs - windowMs || window > newest) continue;
            const after = levels(store, to, window);
            if (!after) continue;
            const before = eased < 1 ? (levels(store, from, window) ?? after) : after;
            const lastPoint = points.at(-1);
            // Gaps mean the source went quiet without sending audio, so they drop to silence.
            if (lastPoint && window - lastPoint.at > windowMs * 3)
               points.push({ at: lastPoint.at + windowMs, input: floor, output: floor }, { at: window - windowMs, input: floor, output: floor });
            points.push({ at: window, input: lerp(before.input, after.input, eased), output: lerp(before.output, after.output, eased) });
         }
         const accent = cssColor(node, "--accent"),
            text = cssColor(node, "--text"),
            boosted = cssColor(node, "--tone-mint");
         const adding = lerp(from.raises ? 1 : 0, to.raises ? 1 : 0, eased);
         if (points.length > 1) {
            const xs = points.map((point) => x(point.at));
            const kept = points.map((point) => y(Math.min(point.input, point.output)));
            const band = (upper: readonly number[], lower: readonly number[], color: string, alpha: number) => {
               context.beginPath();
               trace(context, xs, upper, true);
               trace(context, [...xs].reverse(), [...lower].reverse(), false);
               context.closePath();
               context.globalAlpha = alpha;
               context.fillStyle = color;
               context.fill();
            };
            const silence = xs.map(() => bottom);
            band(kept, silence, accent, 0.45);
            band(
               points.map((point) => y(point.input)),
               kept,
               text,
               0.22
            );
            const outputs = points.map((point) => y(point.output));
            if (adding > 0) band(outputs, kept, boosted, 0.55 * adding);
            // The outline sits on the top of what's drawn.
            const outline = kept.map((value, index) => lerp(value, outputs[index]!, adding));
            context.globalAlpha = 1;
            context.strokeStyle = accent;
            context.lineWidth = 1.5;
            context.lineJoin = "round";
            context.beginPath();
            let run: number[] = [];
            const flush = () => {
               if (run.length > 1)
                  trace(
                     context,
                     run.map((index) => xs[index]!),
                     run.map((index) => outline[index]!),
                     true
                  );
               run = [];
            };
            const silent = outline.map((value) => value >= bottom - 0.5);
            // Falls into and rises out of silence keep their floor point, so only flat silence goes undrawn.
            silent.forEach((quiet, index) => (quiet && silent[index - 1] !== false && silent[index + 1] !== false ? flush() : run.push(index)));
            flush();
            context.stroke();
         }
         context.font = "500 10px Inter, system-ui, sans-serif";
         context.textAlign = "right";
         context.textBaseline = "bottom";
         const wanted = new Map(marks.current.map((marker) => [marker.label, marker.db]));
         for (const [label, db] of wanted) if (!shown.has(label)) shown.set(label, { db, alpha: 0 });
         for (const [label, marker] of shown) {
            const db = wanted.get(label);
            if (db !== undefined) marker.db = lerp(marker.db, db, step);
            marker.alpha = lerp(marker.alpha, db === undefined ? 0 : 1, step);
            if (db === undefined && marker.alpha < 0.01) {
               shown.delete(label);
               continue;
            }
            const line = Math.round(y(marker.db)) + 0.5;
            context.globalAlpha = 0.28 * marker.alpha;
            context.strokeStyle = text;
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(0, line);
            context.lineTo(width, line);
            context.stroke();
            context.globalAlpha = 0.6 * marker.alpha;
            context.fillStyle = text;
            context.fillText(`${label} ${(db ?? marker.db).toFixed(0)} dB`, width - 8, line - 3);
         }
         context.globalAlpha = 1;
         frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(frame);
   }, [open, hasFilter, store]);
   const toggle = () => {
      localStorage.setItem(openKey, String(!open));
      setOpen(!open);
   };
   return (
      <div className="filter-monitor" data-open={open || undefined}>
         <div className="filter-monitor-bar">
            <ListenButton id={sourceId} name={name} enabled={listenable} />
            <AudioMeter name={`${name} recorded level`} sourceId={sourceId} captureLevel={captureLevel} muted={false} enabled visible />
            <IconButton className="filter-monitor-toggle" label={open ? "Hide level history" : "Show level history"} aria-expanded={open} onClick={toggle}>
               <ChevronDown size={16} />
            </IconButton>
         </div>
         <div className="filter-monitor-drawer" inert={!open}>
            <div className="filter-monitor-graph">
               {filter ? (
                  <>
                     <canvas ref={canvas} aria-label={`What ${filter.label} kept and changed over the last five seconds`} role="img" />
                     <span className="filter-monitor-legend" aria-hidden="true">
                        <span data-series="kept">Kept</span>
                        <span data-series="removed">Removed</span>
                        {raises && <span data-series="added">Added</span>}
                     </span>
                  </>
               ) : (
                  <p className="filter-monitor-empty">Add a filter to see what it changes</p>
               )}
            </div>
         </div>
      </div>
   );
}
