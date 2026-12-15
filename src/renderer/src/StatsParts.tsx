import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import { ArrowUpRight, Clapperboard, Play } from "lucide-react";
import type { Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { formatTime } from "./format";
import { addDays, cellDate, clipCount, dayKey, monthName, today } from "./stats-model";

/**
 * A game's row or card that opens the library filtered to that game. An arrow slides in on hover to say so.
 * Without a library filter for the game, it stays a plain block.
 */
export function GameLink({
   as: Tag,
   open,
   label,
   className,
   style,
   big,
   children,
}: {
   as: "li" | "div";
   big?: boolean;
   open: (() => void) | undefined;
   label: string;
   className?: string;
   style?: CSSProperties;
   children: ReactNode;
}) {
   if (!open)
      return (
         <Tag className={className} style={style} data-big={big || undefined}>
            {children}
         </Tag>
      );
   return (
      <Tag className={`${className ?? ""} stats-game-link`} style={style} data-big={big || undefined}>
         <button className="stats-game-open" onClick={open} aria-label={label} />
         {children}
         <ArrowUpRight size={16} className="stats-game-arrow" aria-hidden="true" />
      </Tag>
   );
}
/** A clip's thumbnail as the library shows it, with its length, and a play mark on hover. */
export function ClipThumb({ clip }: { clip: Clip }) {
   return (
      <span className="stats-thumb">
         {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={22} aria-hidden="true" />}
         {clip.duration > 0 && <span className="duration">{formatTime(clip.duration)}</span>}
         <Play size={22} className="stats-clip-play" aria-hidden="true" />
      </span>
   );
}
/**
 * Chart marks name themselves in `data-tip`. Their tip shows at once and slides between marks,
 * unlike the app's tooltips, which wait so they don't flash while the pointer passes buttons.
 * A mark can point the tip at a child with `data-tip-anchor`, such as a bar inside its column.
 */
export function ChartTips({ children, className, ...rest }: { children: ReactNode; className: string; "data-direction": string }) {
   const ref = useRef<HTMLDivElement>(null);
   const hiding = useRef<number | undefined>(undefined);
   const [tip, setTip] = useState<{ text: string; x: number; y: number; shown: boolean; glide: boolean } | null>(null);
   // Crossing the gap between two marks keeps the tip up, so it slides to the next one instead of fading out and back in.
   const hide = () => {
      window.clearTimeout(hiding.current);
      hiding.current = window.setTimeout(() => setTip((current) => current && { ...current, shown: false, glide: false }), 120);
   };
   useEffect(() => () => window.clearTimeout(hiding.current), []);
   const point = (event: PointerEvent) => {
      const mark = (event.target as Element).closest<HTMLElement>("[data-tip]");
      const box = ref.current?.getBoundingClientRect();
      if (!mark || !box) return hide();
      window.clearTimeout(hiding.current);
      const anchor = mark.querySelector<HTMLElement>("[data-tip-anchor]") ?? mark;
      const rect = anchor.getBoundingClientRect();
      const next = { text: mark.dataset["tip"]!, x: rect.left + rect.width / 2 - box.left, y: rect.top - box.top };
      setTip((current) => ({ ...next, shown: true, glide: current?.shown ?? false }));
   };
   return (
      <div ref={ref} className={className} {...rest} onPointerOver={point} onPointerLeave={hide}>
         {children}
         {tip && (
            <span
               className="stats-tip"
               style={{ left: tip.x, top: tip.y }}
               data-shown={tip.shown || undefined}
               data-glide={tip.glide || undefined}
               role="tooltip"
               aria-hidden={!tip.shown}
            >
               {tip.text}
            </span>
         )}
      </div>
   );
}
export function SectionHeading({ title, children }: { title: string; children?: ReactNode }) {
   return (
      <div className="stats-section-heading">
         <h2>{title}</h2>
         {children}
      </div>
   );
}
/** Counts from the previous value to the new one, so a range change reads as a change. */
export function CountUp({ value }: { value: number }) {
   const [shown, setShown] = useState(value);
   const from = useRef(value);
   useEffect(() => {
      const start = from.current;
      from.current = value;
      if (start === value || matchMedia("(prefers-reduced-motion: reduce)").matches) {
         setShown(value);
         return;
      }
      const began = performance.now();
      let frame = 0;
      const step = (now: number) => {
         const progress = Math.min(1, (now - began) / 650);
         setShown(Math.round(start + (value - start) * (1 - (1 - progress) ** 3)));
         if (progress < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
      return () => cancelAnimationFrame(frame);
   }, [value]);
   return <>{shown.toLocaleString()}</>;
}
export function Heatmap({ days }: { days: StatsSummary["days"] }) {
   const { weeks, months } = useMemo(() => {
      const counts = new Map(days.map((entry) => [entry.date, entry.moments]));
      const end = today();
      // 53 columns ending with this week, each starting on Monday.
      const start = addDays(end, -((end.getDay() + 6) % 7) - 52 * 7);
      const max = Math.max(1, ...counts.values());
      const weeks: Array<Array<{ key: string; label: string; level: number } | null>> = [];
      const months: Array<{ column: number; label: string }> = [];
      for (let column = 0; column < 53; column++) {
         const week: (typeof weeks)[number] = [];
         for (let row = 0; row < 7; row++) {
            const date = addDays(start, column * 7 + row);
            if (date > end) {
               week.push(null);
               continue;
            }
            if (date.getDate() === 1 || (column === 0 && row === 0)) months.push({ column, label: monthName.format(date) });
            const key = dayKey(date);
            const count = counts.get(key) ?? 0;
            week.push({ key, label: count ? `${cellDate.format(date)} · ${clipCount(count)}` : "", level: count ? Math.ceil((count / max) * 4) : 0 });
         }
         weeks.push(week);
      }
      // The first label would collide with the next month's when the year starts late in a month.
      return { weeks, months: months.filter((month, index) => index === 0 || month.column - months[index - 1]!.column >= 3) };
   }, [days]);
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>Clips per day</span>
         </figcaption>
         <div className="stats-heatmap-scroll">
            <div className="stats-heatmap" role="img" aria-label="Clips saved per day over the last year">
               {months.map((month) => (
                  <span key={`${month.column}-${month.label}`} className="stats-heatmap-month" style={{ gridColumn: month.column + 2 }} aria-hidden="true">
                     {month.label}
                  </span>
               ))}
               {["Mon", "Wed", "Fri"].map((name, index) => (
                  <span key={name} className="stats-heatmap-day" style={{ gridRow: index * 2 + 2 }} aria-hidden="true">
                     {name}
                  </span>
               ))}
               {weeks.map((week, column) =>
                  week.map((cell, row) =>
                     cell ? (
                        <span
                           key={cell.key}
                           className="stats-heatmap-cell"
                           data-level={cell.level}
                           data-tip={cell.label || undefined}
                           style={{ gridColumn: column + 2, gridRow: row + 2, "--column": column } as CSSProperties}
                        />
                     ) : null
                  )
               )}
            </div>
            <div className="stats-heatmap-legend" aria-hidden="true">
               <span>Less</span>
               {[0, 1, 2, 3, 4].map((level) => (
                  <span key={level} className="stats-heatmap-cell" data-level={level} />
               ))}
               <span>More</span>
            </div>
         </div>
      </figure>
   );
}
/** The smallest round number at or above the maximum, so gridlines land on readable values. */
function niceCeiling(max: number) {
   if (max <= 4) return Math.max(1, Math.ceil(max));
   const power = 10 ** Math.floor(Math.log10(max));
   return ([1, 2, 2.5, 5, 10].find((step) => step * power >= max) ?? 10) * power;
}
export function BarChart({
   label,
   values,
   names,
   ticks,
   format,
   average,
   stacks,
   legend,
}: {
   label: string;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   format: (value: number) => string;
   /** Draws the mean per bar, named by `unit`, over the last `over` bars, so bars from before the history began don't count. */
   average?: { unit: string; over: number };
   /** Splits each bar into colored parts, bottom up. */
   stacks?: Array<Array<{ key: string; value: number; color: string }>>;
   legend?: ReactNode;
}) {
   const top = niceCeiling(Math.max(...values));
   const lines = top >= 2 && top % 2 === 0 ? [top, top / 2] : [top];
   const mean = values.reduce((sum, value) => sum + value, 0) / Math.min(values.length, average?.over ?? values.length);
   const highest = Math.max(...values);
   const peak = values.filter((value) => value === highest).length === 1 ? values.indexOf(highest) : -1;
   const showMean = average !== undefined && values.filter(Boolean).length > 1 && mean >= 0.5;
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>{label}</span>
            {legend}
         </figcaption>
         <div className="stats-bars-frame">
            <div className="stats-bars-scale" aria-hidden="true">
               {[...lines, 0].map((line) => (
                  <span key={line} style={{ bottom: `${(line / top) * 100}%` }}>
                     {line.toLocaleString()}
                  </span>
               ))}
            </div>
            <div
               className="stats-bars-plot"
               role="img"
               aria-label={`${label}. ${values.map((value, index) => `${names[index]}: ${format(value)}`).join(", ")}`}
            >
               {lines.map((line) => (
                  <span key={line} className="stats-bars-grid" style={{ bottom: `${(line / top) * 100}%` }} aria-hidden="true" />
               ))}
               {showMean && <span className="stats-bars-mean" style={{ bottom: `${(mean / top) * 100}%` }} aria-hidden="true" />}
               {values.map((value, index) => (
                  // Keyed by date, so a day keeps its bar across ranges instead of sliding to a neighbour's height.
                  <span
                     key={names[index]}
                     className="stats-bar"
                     data-tip={value ? `${names[index]} · ${format(value)}` : undefined}
                     data-peak={(!stacks && value > 0 && index === peak) || undefined}
                     data-stacked={stacks ? "" : undefined}
                  >
                     <span data-tip-anchor="" style={{ "--fill": value / top, "--index": index } as CSSProperties}>
                        {stacks?.[index]?.map((part) => (
                           <span key={part.key} style={{ flexGrow: part.value, background: part.color }} />
                        ))}
                     </span>
                  </span>
               ))}
            </div>
            <div className="stats-bars-axis" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${values.length}, 1fr)` }}>
               {ticks.map((tick) => (
                  <span key={tick.index} style={{ gridColumn: tick.index + 1 }}>
                     {tick.label}
                  </span>
               ))}
            </div>
         </div>
         {showMean && (
            <span className="stats-bars-key">
               <span className="stats-bars-dash" aria-hidden="true" />
               {mean >= 10 ? Math.round(mean) : mean.toFixed(1)} a {average.unit} on average
            </span>
         )}
      </figure>
   );
}
const softening = [1, 4, 1];
function softened(values: number[]) {
   return values.map((_, index) => {
      let [sum, weight] = [0, 0];
      softening.forEach((share, offset) => {
         const value = values[index + offset - 1];
         if (value === undefined) return;
         sum += value * share;
         weight += share;
      });
      return sum / weight;
   });
}
/** A monotone curve through the points, so it never swings past a neighbouring value or below zero. */
export function smoothPath(points: Array<[number, number]>) {
   const slopes = points.slice(1).map(([x, y], index) => (y - points[index]![1]) / (x - points[index]![0]));
   const tangents = points.map((_, index) => {
      if (index === 0) return slopes[0] ?? 0;
      if (index === points.length - 1) return slopes[index - 1]!;
      const [before, after] = [slopes[index - 1]!, slopes[index]!];
      return before * after <= 0 ? 0 : (before + after) / 2;
   });
   slopes.forEach((slope, index) => {
      if (slope === 0) {
         tangents[index] = 0;
         tangents[index + 1] = 0;
         return;
      }
      const [a, b] = [tangents[index]! / slope, tangents[index + 1]! / slope];
      const length = Math.hypot(a, b);
      if (length > 3) {
         tangents[index] = (3 / length) * a * slope;
         tangents[index + 1] = (3 / length) * b * slope;
      }
   });
   return points.reduce((path, [x, y], index) => {
      if (index === 0) return `M${x} ${y}`;
      const [px, py] = points[index - 1]!;
      const third = (x - px) / 3;
      return `${path} C${px + third} ${py + tangents[index - 1]! * third} ${x - third} ${y - tangents[index]! * third} ${x} ${y}`;
   }, "");
}
export function AreaChart({
   label,
   values,
   names,
   ticks,
   format,
   note,
   partial = false,
   rest = "latest",
   soften = false,
   marker,
}: {
   label: string;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   format: (value: number) => string;
   /** Replaces the best value in the caption. */
   note?: string;
   /** The last point is a period still running, drawn dashed so its dip doesn't read as a drop. */
   partial?: boolean;
   /** Where the cursor sits unhovered: the highest point, the latest on a tie, or the latest point. */
   rest?: "peak" | "latest";
   /** Draws the line through lightly averaged values, so a drop to nothing eases out over a few points. The tooltips keep the real values. */
   soften?: boolean;
   /** A moment to point out, at a fractional position: 2.5 is halfway through the third point's period. */
   marker?: { at: number; label: string };
}) {
   const top = niceCeiling(Math.max(...values));
   const lines = top >= 2 && top % 2 === 0 ? [top, top / 2] : [top];
   const resting = rest === "peak" ? values.lastIndexOf(Math.max(...values)) : values.length - 1;
   const [hovered, setHovered] = useState<number | null>(null);
   // Leaving fades the cursor out where it was and back in where it rests, rather than gliding across.
   const [away, setAway] = useState(false);
   const settle = useRef<number | undefined>(undefined);
   useEffect(() => () => clearTimeout(settle.current), []);
   const leave = () => {
      setAway(true);
      clearTimeout(settle.current);
      settle.current = window.setTimeout(() => {
         setHovered(null);
         settle.current = window.setTimeout(() => setAway(false), 40);
      }, 180);
   };
   const enter = (index: number) => {
      clearTimeout(settle.current);
      setAway(false);
      setHovered(index);
   };
   const shown = hovered ?? resting;
   const drawn = soften ? softened(values) : values;
   const points = drawn.map((value, index): [number, number] => [((index + 0.5) / values.length) * 100, 100 - (value / top) * 100]);
   const line = smoothPath(points);
   const area = `${line} L${points.at(-1)![0]} 100 L${points[0]![0]} 100Z`;
   const open = partial && points.length > 2;
   const tip = (index: number) => `${names[index]}${open && index === values.length - 1 ? " so far" : ""} · ${format(values[index]!)}`;
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>{label}</span>
            {note && <span className="stats-bars-key">{note}</span>}
         </figcaption>
         <div className="stats-bars-frame">
            <div className="stats-bars-scale" aria-hidden="true">
               {[...lines, 0].map((line) => (
                  <span key={line} style={{ bottom: `${(line / top) * 100}%` }}>
                     {line.toLocaleString()}
                  </span>
               ))}
            </div>
            <div
               className="stats-bars-plot stats-area"
               onPointerLeave={leave}
               role="img"
               aria-label={`${label}. ${values.map((value, index) => `${names[index]}: ${format(value)}`).join(", ")}`}
            >
               {lines.map((line) => (
                  <span key={line} className="stats-bars-grid" style={{ bottom: `${(line / top) * 100}%` }} aria-hidden="true" />
               ))}
               {marker && (
                  <span
                     className="stats-area-marker"
                     style={{ left: `${(marker.at / values.length) * 100}%` }}
                     data-flip={marker.at / values.length > 0.7 || undefined}
                     aria-hidden="true"
                  >
                     <span>{marker.label}</span>
                  </span>
               )}
               <svg className="stats-area-fill" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d={area} />
               </svg>
               <svg className="stats-area-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d={open ? smoothPath(points.slice(0, -1)) : line} vectorEffect="non-scaling-stroke" />
                  {open && <path className="stats-area-open" d={smoothPath(points.slice(-2))} vectorEffect="non-scaling-stroke" />}
               </svg>
               {/* One cursor that glides from point to point, rather than a dot per point. */}
               <span
                  className="stats-area-guide"
                  style={{ left: `${points[shown]![0]}%` }}
                  data-active={(hovered !== null && !away) || undefined}
                  aria-hidden="true"
               />
               <span
                  className="stats-area-cursor"
                  data-away={away || undefined}
                  style={{ left: `${points[shown]![0]}%`, bottom: `${100 - points[shown]![1]}%` }}
                  aria-hidden="true"
               />
               {drawn.map((value, index) => (
                  <span key={index} className="stats-area-point" data-tip={tip(index)} onPointerEnter={() => enter(index)}>
                     <span data-tip-anchor="" style={{ bottom: `${(value / top) * 100}%` }} />
                  </span>
               ))}
            </div>
            <div className="stats-bars-axis" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${values.length}, 1fr)` }}>
               {ticks.map((tick) => (
                  <span key={tick.index} style={{ gridColumn: tick.index + 1 }}>
                     {tick.label}
                  </span>
               ))}
            </div>
         </div>
      </figure>
   );
}
