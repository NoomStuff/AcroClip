import { useEffect, useRef } from "react";
import { advanceMeter } from "./audio-meter";
import type { MeterReading } from "./audio-meter";
import { api, onAudioLevels, onFilterLevels } from "./desktop";

const staleAfterMs = 250;
const dbPercent = (db: number) => Math.max(0, Math.min(100, (db + 60) / 0.6));
export function AudioMeter({
   name,
   sourceId,
   captureLevel,
   muted,
   enabled,
   visible,
   filter,
   markers,
}: {
   name: string;
   sourceId: string;
   captureLevel: boolean;
   muted: boolean;
   enabled: boolean;
   visible: boolean;
   // Meters the level reaching this filter instead of the source's output.
   filter?: string | undefined;
   markers?: readonly { label: string; db: number }[] | undefined;
}) {
   const meter = useRef<HTMLDivElement>(null),
      target = useRef(0),
      heardAt = useRef(0);
   useEffect(() => {
      target.current = 0;
      if (!visible) return;
      // Meter samples bypass React state, so they never rebuild controls.
      const hear = (level: number) => {
         target.current = level;
         heardAt.current = performance.now();
      };
      const stopLevels = filter
         ? onFilterLevels(filter, (peak) => hear(dbPercent(peak)))
         : onAudioLevels((levels) => {
              const level = captureLevel ? levels.capture : levels.additional?.[sourceId];
              if (level !== undefined) hear(level);
           });
      const stopErrors = api.onEvent((event) => {
         if (event.type === "audio-monitor" && event.monitorError) target.current = 0;
      });
      return () => {
         stopLevels();
         stopErrors();
      };
   }, [sourceId, captureLevel, visible, filter]);
   useEffect(() => {
      const node = meter.current;
      if (!node) return;
      let painted = "";
      let frame = 0,
         previous = performance.now();
      let reading: MeterReading = { level: 0, peak: 0, holdUntil: 0, clipUntil: 0 };
      const paint = (now: number) => {
         const live = visible && enabled && !muted;
         if (now - heardAt.current > staleAfterMs) target.current = 0;
         reading = live ? advanceMeter(reading, target.current, now, Math.max(0, now - previous)) : { level: 0, peak: 0, holdUntil: 0, clipUntil: 0 };
         previous = now;
         const signature = `${reading.level.toFixed(2)}:${reading.peak.toFixed(2)}:${live && reading.clipUntil > now}`;
         if (signature !== painted) {
            painted = signature;
            node.style.setProperty("--meter-level", `${reading.level}%`);
            node.style.setProperty("--meter-peak", `${reading.peak}%`);
            node.dataset["clipping"] = live && reading.clipUntil > now ? "true" : "false";
            node.dataset["peakVisible"] = reading.peak > 0 ? "true" : "false";
            node.dataset["peakZone"] = reading.peak >= 90 ? "hot" : reading.peak >= 70 ? "warm" : "safe";
            node.setAttribute("aria-valuenow", String(Math.round(reading.level * 0.6 - 60)));
            node.setAttribute(
               "aria-valuetext",
               !enabled
                  ? "Disabled"
                  : muted
                    ? "Muted"
                    : reading.level <= 0
                      ? "Below -60 dB"
                      : `${(reading.level * 0.6 - 60).toFixed(1)} dB, held peak ${(reading.peak * 0.6 - 60).toFixed(1)} dB${reading.clipUntil > now ? ", clipping" : ""}`
            );
         }
         if (live) frame = requestAnimationFrame(paint);
      };
      paint(previous);
      return () => cancelAnimationFrame(frame);
   }, [enabled, muted, visible]);
   return (
      <div
         ref={meter}
         className="audio-db-meter"
         role="meter"
         aria-label={`${name} peak`}
         aria-valuemin={-60}
         aria-valuemax={0}
         aria-valuenow={-60}
         data-muted={muted || !enabled || undefined}
      >
         <div className="audio-db-track">
            <div className="audio-db-fill" />
            <span className="audio-db-peak" />
            <span className="audio-db-clip" />
         </div>
         {markers?.map((marker) => (
            <span
               key={`${filter ?? sourceId}:${marker.label}`}
               className="audio-db-marker"
               style={{ left: `${dbPercent(marker.db)}%` }}
               data-tooltip={`${marker.label} ${marker.db.toFixed(0)} dB`}
            />
         ))}
         <div className="audio-db-scale" aria-hidden="true">
            {[-60, -48, -36, -24, -12, 0].map((db) => (
               <span key={db}>{db}</span>
            ))}
         </div>
      </div>
   );
}
