import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ListenButton } from "./AudioListening";
import { AudioMeter } from "./AudioMeter";
import { onFilterLevels } from "./desktop";
import { IconButton } from "./ui";

const floor = -60;
const historyMs = 5000;
const staleMs = 400;
// Silence still adds points, so the graph scrolls on instead of freezing on the last sound.
const idlePointMs = 100;
const openKey = "acroclip.filterHistoryOpen";
const colors = { kept: "#a98bfa", removed: "#f0606a", added: "#5aa8ff" } as const;

interface TapReading {
   peak: number;
   at: number;
}
type TapStore = Map<string, TapReading>;
interface Point {
   at: number;
   input: number;
   output: number;
}

/** Keeps the latest peak of each tap in a store the canvas reads every frame, so levels never re-render React. */
function useTapStore(ids: readonly string[]): TapStore {
   const store = useRef<TapStore>(new Map()).current;
   const key = ids.join("\n");
   useEffect(() => {
      const stops = key
         ? key.split("\n").map((id) =>
              onFilterLevels(id, (peak) => {
                 store.set(id, { peak, at: performance.now() });
              })
           )
         : [];
      return () => stops.forEach((stop) => stop());
   }, [key, store]);
   return store;
}

function reading(store: TapStore, id: string, now: number): TapReading | undefined {
   const value = store.get(id);
   return value && now - value.at < staleMs ? value : undefined;
}

export function FilterMonitor({
   input,
   output,
   bypassed,
   raises,
   sourceId,
   name,
   label,
   listenable,
   captureLevel,
   markers,
}: {
   input: string;
   output: string;
   bypassed: boolean;
   // Whether the filter can make anything louder, which only then needs the "Added" colour.
   raises: boolean;
   sourceId: string;
   name: string;
   label: string;
   listenable: boolean;
   captureLevel: boolean;
   markers: readonly { label: string; db: number }[];
}) {
   const [open, setOpen] = useState(() => localStorage.getItem(openKey) === "true");
   const store = useTapStore(open ? [input, output] : []);
   const canvas = useRef<HTMLCanvasElement>(null);
   const marks = useRef(markers);
   marks.current = markers;
   const history = useRef<{ input: string; points: Point[]; seen: number }>({ input, points: [], seen: 0 });
   if (history.current.input !== input) history.current = { input, points: [], seen: 0 };
   useEffect(() => {
      const node = canvas.current;
      const context = node?.getContext("2d");
      if (!open || !node || !context) return;
      let frame = 0;
      const draw = () => {
         const now = performance.now();
         const points = history.current.points;
         const before = reading(store, input, now),
            after = bypassed ? before : reading(store, output, now);
         const heard = Math.max(before?.at ?? 0, after?.at ?? 0);
         const last = points.at(-1);
         if (heard > history.current.seen || !last || now - last.at > idlePointMs) {
            history.current.seen = heard;
            const inPeak = before?.peak ?? floor;
            points.push({ at: now, input: inPeak, output: after?.peak ?? inPeak });
         }
         while (points.length > 2 && now - points[1]!.at > historyMs) points.shift();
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
         const x = (at: number) => width - ((now - at) / historyMs) * width;
         const y = (db: number) => bottom - (Math.max(floor, Math.min(0, db)) / -floor + 1) * (bottom - top);
         const band = (upper: (point: Point) => number, lower: (point: Point) => number, color: string, alpha: number) => {
            context.beginPath();
            points.forEach((point, index) => (index ? context.lineTo(x(point.at), y(upper(point))) : context.moveTo(x(point.at), y(upper(point)))));
            for (let index = points.length - 1; index >= 0; index--) context.lineTo(x(points[index]!.at), y(lower(points[index]!)));
            context.closePath();
            context.globalAlpha = alpha;
            context.fillStyle = color;
            context.fill();
         };
         const kept = (point: Point) => Math.min(point.input, point.output);
         if (points.length > 1) {
            band(kept, () => floor, colors.kept, 0.5);
            band((point) => point.input, kept, colors.removed, 0.75);
            if (raises) band((point) => point.output, kept, colors.added, 0.75);
            // The outline traces what leaves the filter, and stops at the floor so silence draws nothing.
            context.globalAlpha = 1;
            context.strokeStyle = colors.kept;
            context.lineWidth = 1.25;
            context.lineJoin = "round";
            context.beginPath();
            let drawing = false;
            for (const point of points) {
               if (point.output <= floor) {
                  drawing = false;
                  continue;
               }
               if (drawing) context.lineTo(x(point.at), y(point.output));
               else context.moveTo(x(point.at), y(point.output));
               drawing = true;
            }
            context.stroke();
         }
         context.font = "500 10px Inter, system-ui, sans-serif";
         context.textAlign = "right";
         context.textBaseline = "bottom";
         for (const marker of marks.current) {
            const line = Math.round(y(marker.db)) + 0.5;
            context.globalAlpha = 0.28;
            context.strokeStyle = "#ffffff";
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(0, line);
            context.lineTo(width, line);
            context.stroke();
            context.globalAlpha = 0.6;
            context.fillStyle = "#ffffff";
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
               <canvas ref={canvas} aria-label={`What ${label} kept and changed over the last five seconds`} role="img" />
               <span className="filter-monitor-legend" aria-hidden="true">
                  <span data-series="kept">Kept</span>
                  <span data-series="removed">Removed</span>
                  {raises && <span data-series="added">Added</span>}
               </span>
            </div>
         </div>
      </div>
   );
}
