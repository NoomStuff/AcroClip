import { useEffect, useRef } from "react";
import { ListenButton } from "./AudioListening";
import { onFilterLevels } from "./desktop";

const floor = -60;
const position = (db: number) => `${(Math.min(0, Math.max(floor, db)) / -floor + 1) * 100}%`;

export function FilterLevelMeter({
   filter,
   source,
   listenable,
   name,
   label,
   thresholds,
}: {
   filter: string;
   source: string;
   listenable: boolean;
   name: string;
   label: string;
   thresholds: readonly { label: string; value: number }[];
}) {
   const meter = useRef<HTMLDivElement>(null),
      readout = useRef<HTMLSpanElement>(null);
   useEffect(() => {
      const node = meter.current;
      if (!node) return;
      let heardAt = 0;
      const paint = (peak: number, rms: number) => {
         node.style.setProperty("--filter-level", position(rms));
         node.style.setProperty("--filter-peak", position(peak));
         node.dataset["silent"] = peak <= floor ? "true" : "false";
         node.setAttribute("aria-valuenow", String(Math.round(peak)));
         if (readout.current) readout.current.textContent = peak <= floor ? "-" : peak.toFixed(0);
         node.setAttribute("aria-valuetext", peak <= floor ? "Below -60 dB" : `Peak ${peak.toFixed(1)} dB, average ${rms.toFixed(1)} dB`);
      };
      paint(floor, floor);
      const stop = onFilterLevels(filter, (peak, rms) => {
         heardAt = performance.now();
         paint(peak, rms);
      });
      const stale = setInterval(() => {
         if (performance.now() - heardAt > 400) paint(floor, floor);
      }, 200);
      return () => {
         stop();
         clearInterval(stale);
      };
   }, [filter]);
   return (
      <div className="filter-level">
         <ListenButton id={source} name={name} enabled={listenable} />
         <div
            ref={meter}
            className="filter-level-meter"
            role="meter"
            aria-label={`Level reaching ${label}`}
            aria-valuemin={floor}
            aria-valuemax={0}
            aria-valuenow={floor}
            data-silent="true"
            data-tooltip={`Level reaching ${label}`}
         >
            <div className="filter-level-track">
               <div className="filter-level-fill" />
               <span className="filter-level-peak" />
            </div>
            {thresholds.map((threshold) => (
               <span
                  key={threshold.label}
                  className="filter-level-threshold"
                  style={{ left: position(threshold.value) }}
                  data-tooltip={`${threshold.label} ${threshold.value.toFixed(0)} dB`}
               />
            ))}
         </div>
         <span className="filter-level-value" aria-hidden="true">
            <span ref={readout}>-</span> dB
         </span>
      </div>
   );
}
