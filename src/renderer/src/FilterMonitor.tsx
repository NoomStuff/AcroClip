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

/** Keeps recent windows of each tap where the canvas reads them every frame, so levels never re-render React. */
function useTapStore(ids: readonly string[]): TapStore {
   const store = useRef<TapStore>({ taps: new Map(), offsets: [] }).current;
   const key = ids.join("\n");
   useEffect(() => {
      const stops = key
         ? key.split("\n").map((id) => {
              const tap: Tap = { windows: new Map() };
              store.taps.set(id, tap);
              return onFilterLevels(id, (peak, _rms, window) => {
                 tap.windows.set(window, peak);
                 for (const old of tap.windows.keys()) {
                    if (window - old <= historyMs + 1000) break;
                    tap.windows.delete(old);
                 }
                 store.offsets.push(performance.now() - window);
                 if (store.offsets.length > 80) store.offsets.shift();
              });
           })
         : [];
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
         store.taps.clear();
         store.offsets.length = 0;
      };
   }, [key, store]);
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
   sourceId,
   name,
   listenable,
   captureLevel,
}: {
   filter: MonitoredFilter | undefined;
   sourceId: string;
   name: string;
   listenable: boolean;
   captureLevel: boolean;
}) {
   const [open, setOpen] = useState(() => localStorage.getItem(openKey) === "true");
   const input = filter?.input ?? "",
      output = filter?.output ?? "",
      bypassed = filter?.bypassed ?? false,
      raises = filter?.raises ?? false,
      markers = filter?.markers ?? noMarkers;
   const store = useTapStore(open && filter ? [input, output] : []);
   const canvas = useRef<HTMLCanvasElement>(null);
   const marks = useRef(markers);
   marks.current = markers;
   useEffect(() => {
      const node = canvas.current;
      const context = node?.getContext("2d");
      if (!open || !input || !node || !context) return;
      let frame = 0;
      const draw = () => {
         const now = performance.now();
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
         const before = store.taps.get(input)?.windows,
            after = store.taps.get(output)?.windows;
         const offset = store.offsets.length ? Math.min(...store.offsets) : 0;
         const newest = now - trailMs - offset;
         const x = (window: number) => width - ((newest - window - windowMs / 2) / historyMs) * width;
         const points: Point[] = [];
         for (const [window, peak] of before ?? []) {
            if (window < newest - historyMs - windowMs || window > newest) continue;
            const leaving = bypassed ? peak : after?.get(window);
            if (leaving === undefined) continue;
            const last = points.at(-1);
            // Gaps mean the source went quiet without sending audio, so they drop to silence.
            if (last && window - last.at > windowMs * 3)
               points.push({ at: last.at + windowMs, input: floor, output: floor }, { at: window - windowMs, input: floor, output: floor });
            points.push({ at: window, input: peak, output: Math.abs(leaving - peak) < unchangedDb ? peak : leaving });
         }
         const accent = cssColor(node, "--accent"),
            text = cssColor(node, "--text"),
            boosted = cssColor(node, "--tone-mint");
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
            if (raises) band(outputs, kept, boosted, 0.55);
            // The outline sits on the top of what's drawn, and stays off the floor so silence draws nothing.
            const outline = raises ? outputs : kept;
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
            outline.forEach((value, index) => (value >= bottom - 0.5 ? flush() : run.push(index)));
            flush();
            context.stroke();
         }
         context.font = "500 10px Inter, system-ui, sans-serif";
         context.textAlign = "right";
         context.textBaseline = "bottom";
         for (const marker of marks.current) {
            const line = Math.round(y(marker.db)) + 0.5;
            context.globalAlpha = 0.28;
            context.strokeStyle = text;
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(0, line);
            context.lineTo(width, line);
            context.stroke();
            context.globalAlpha = 0.6;
            context.fillStyle = text;
            context.fillText(`${marker.label} ${marker.db.toFixed(0)} dB`, width - 8, line - 3);
         }
         context.globalAlpha = 1;
         frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(frame);
   }, [open, store, input, output, bypassed, raises]);
   const toggle = () => {
      localStorage.setItem(openKey, String(!open));
      setOpen(!open);
   };
   return (
      <div className="filter-monitor" data-open={open || undefined}>
         <div className="filter-monitor-bar">
            <ListenButton id={sourceId} name={name} enabled={listenable} />
            <AudioMeter name={`${name} recorded level`} sourceId={sourceId} captureLevel={captureLevel} muted={false} enabled visible markers={markers} />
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
