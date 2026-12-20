import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ListenButton } from "./AudioListening";
import { AudioMeter } from "./AudioMeter";
import { onFilterLevels } from "./desktop";
import { IconButton } from "./ui";

const floor = -60;
const historyMs = 5000;
const staleMs = 400;
const openKey = "acroclip.filterHistoryOpen";

interface TapReading {
   peak: number;
   at: number;
}
type TapStore = Map<string, TapReading>;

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

function tapPeak(store: TapStore, id: string | undefined, now: number): number {
   const reading = id ? store.get(id) : undefined;
   return reading && now - reading.at < staleMs ? reading.peak : floor;
}

function cssColor(node: HTMLElement, name: string): string {
   return getComputedStyle(node).getPropertyValue(name).trim();
}

export function FilterMonitor({
   input,
   output,
   bypassed,
   sourceId,
   name,
   label,
   listenable,
   captureLevel,
   markers,
}: {
   input: string;
   // Undefined until the recorder reports what leaves the last filter.
   output: string | undefined;
   bypassed: boolean;
   sourceId: string;
   name: string;
   label: string;
   listenable: boolean;
   captureLevel: boolean;
   markers: readonly { label: string; db: number }[];
}) {
   const [open, setOpen] = useState(() => localStorage.getItem(openKey) === "true");
   const store = useTapStore(open ? [input, ...(output ? [output] : [])] : []);
   const canvas = useRef<HTMLCanvasElement>(null);
   const marks = useRef(markers);
   marks.current = markers;
   useEffect(() => {
      const node = canvas.current;
      const context = node?.getContext("2d");
      if (!open || !node || !context) return;
      const samples: { at: number; input: number; output: number }[] = [];
      let frame = 0;
      const draw = () => {
         const now = performance.now();
         const inPeak = tapPeak(store, input, now);
         const outPeak = bypassed || !output ? inPeak : tapPeak(store, output, now);
         samples.push({ at: now, input: inPeak, output: outPeak });
         while (samples.length && now - samples[0]!.at > historyMs) samples.shift();
         const ratio = devicePixelRatio || 1;
         const width = node.clientWidth,
            height = node.clientHeight;
         if (node.width !== Math.round(width * ratio) || node.height !== Math.round(height * ratio)) {
            node.width = Math.round(width * ratio);
            node.height = Math.round(height * ratio);
         }
         context.setTransform(ratio, 0, 0, ratio, 0, 0);
         context.clearRect(0, 0, width, height);
         const x = (at: number) => width - ((now - at) / historyMs) * width;
         // The top band stays clear for the legend.
         const top = 26;
         const y = (db: number) => height - (Math.max(floor, Math.min(0, db)) / -floor + 1) * (height - top);
         const accent = cssColor(node, "--accent"),
            text = cssColor(node, "--text"),
            red = cssColor(node, "--red");
         context.strokeStyle = text;
         context.globalAlpha = 0.06;
         context.lineWidth = 1;
         for (const db of [-48, -36, -24, -12]) {
            context.beginPath();
            context.moveTo(0, Math.round(y(db)) + 0.5);
            context.lineTo(width, Math.round(y(db)) + 0.5);
            context.stroke();
         }
         context.globalAlpha = 1;
         const area = (key: "input" | "output") => {
            context.beginPath();
            context.moveTo(x(samples[0]!.at), height);
            for (const sample of samples) context.lineTo(x(sample.at), y(sample[key]));
            context.lineTo(width, height);
            context.closePath();
         };
         if (samples.length > 1) {
            area("input");
            context.fillStyle = text;
            context.globalAlpha = 0.14;
            context.fill();
            // The band the filter took away, between what reached it and what left it.
            context.beginPath();
            samples.forEach((sample, index) => (index ? context.lineTo : context.moveTo).call(context, x(sample.at), y(sample.input)));
            for (let index = samples.length - 1; index >= 0; index--)
               context.lineTo(x(samples[index]!.at), y(Math.min(samples[index]!.output, samples[index]!.input)));
            context.closePath();
            context.fillStyle = red;
            context.globalAlpha = 0.45;
            context.fill();
            area("output");
            context.fillStyle = accent;
            context.globalAlpha = 0.4;
            context.fill();
            context.globalAlpha = 1;
            context.beginPath();
            samples.forEach((sample, index) => (index ? context.lineTo : context.moveTo).call(context, x(sample.at), y(sample.output)));
            context.strokeStyle = accent;
            context.lineWidth = 1.5;
            context.stroke();
         }
         context.font = "600 10px Inter, system-ui, sans-serif";
         context.textAlign = "right";
         context.textBaseline = "bottom";
         for (const marker of marks.current) {
            const line = Math.round(y(marker.db)) + 0.5;
            context.setLineDash([4, 3]);
            context.strokeStyle = text;
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(0, line);
            context.lineTo(width, line);
            context.stroke();
            context.setLineDash([]);
            const caption = `${marker.label} ${marker.db.toFixed(0)} dB`;
            const captionWidth = context.measureText(caption).width;
            context.fillStyle = "#000";
            context.globalAlpha = 0.6;
            context.beginPath();
            context.roundRect(width - captionWidth - 14, line - 15, captionWidth + 10, 14, 4);
            context.fill();
            context.globalAlpha = 1;
            context.fillStyle = text;
            context.fillText(caption, width - 9, line - 3);
         }
         frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(frame);
   }, [open, store, input, output, bypassed]);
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
               <canvas ref={canvas} aria-label={`${label} input and output over the last five seconds`} role="img" />
               <span className="filter-monitor-legend" aria-hidden="true">
                  <span data-series="input">Into {label.toLowerCase()}</span>
                  <span data-series="output">Out</span>
                  <span data-series="reduced">Turned down</span>
               </span>
            </div>
         </div>
      </div>
   );
}
