import { useEffect, useRef } from "react";
import { ListenButton } from "./AudioListening";
import { AudioMeter } from "./AudioMeter";
import { onFilterLevels } from "./desktop";

const floor = -60;
const historyMs = 5000;
const staleMs = 400;

export interface TapReading {
   peak: number;
   at: number;
}
export type TapStore = Map<string, TapReading>;

/** Keeps the latest peak of each tap in a store that canvases and dots read every frame, so levels never re-render React. */
export function useTapStore(ids: readonly string[]): TapStore {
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

export function tapPeak(store: TapStore, id: string | undefined, now: number): number {
   const reading = id ? store.get(id) : undefined;
   return reading && now - reading.at < staleMs ? reading.peak : floor;
}

function cssColor(node: HTMLElement, name: string): string {
   return getComputedStyle(node).getPropertyValue(name).trim();
}

export function FilterMonitor({
   store,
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
   store: TapStore;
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
   const canvas = useRef<HTMLCanvasElement>(null);
   const marks = useRef(markers);
   marks.current = markers;
   useEffect(() => {
      const node = canvas.current;
      const context = node?.getContext("2d");
      if (!node || !context) return;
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
         const y = (db: number) => height - (Math.max(floor, Math.min(0, db)) / -floor + 1) * height;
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
            context.fillStyle = text;
            context.fillText(`${marker.label} ${marker.db.toFixed(0)} dB`, width - 4, line - 2);
         }
         frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(frame);
   }, [store, input, output, bypassed]);
   return (
      <div className="filter-monitor">
         <div className="filter-monitor-head">
            <ListenButton id={sourceId} name={name} enabled={listenable} />
            <span className="filter-monitor-title">{label}</span>
            <span className="filter-monitor-legend" aria-hidden="true">
               <span data-series="input">In</span>
               <span data-series="output">Out</span>
               <span data-series="reduced">Turned down</span>
            </span>
         </div>
         <canvas ref={canvas} className="filter-monitor-history" aria-label={`${label} input and output over the last five seconds`} role="img" />
         <div className="filter-monitor-final">
            <span>Recorded</span>
            <AudioMeter name={`${name} recorded level`} sourceId={sourceId} captureLevel={captureLevel} muted={false} enabled visible />
         </div>
      </div>
   );
}
