import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
   Archive,
   CalendarDays,
   ChartNoAxesColumn,
   Clapperboard,
   Gem,
   Heart,
   Moon,
   Play,
   Repeat,
   Send,
   Shuffle,
   Sparkles,
   Sunrise,
   Tags,
   Trash2,
   Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { api, describeError } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { Button, Empty, Segmented } from "./ui";
import { formatDuration, formatTime } from "./format";
import { clipperTraits, hourPeak, statsInsights } from "./stats-insights";
import { settingCopy } from "./settings-catalog";
import "./Stats.css";

type Range = "week" | "month" | "year" | "all";
const ranges: { value: Range; label: string; days?: number }[] = [
   { value: "week", label: "7 days", days: 7 },
   { value: "month", label: "30 days", days: 30 },
   { value: "year", label: "Year", days: 365 },
   { value: "all", label: "All time" },
];
const rangeStart = (range: Range) => {
   const days = ranges.find((item) => item.value === range)?.days;
   if (!days) return undefined;
   const today = new Date();
   return new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1).getTime();
};
type Metric = "moments" | "captureSeconds";
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (value: number) => String(value).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const clipCount = (count: number) => `${count.toLocaleString()} ${count === 1 ? "clip" : "clips"}`;
const metricText = (metric: Metric, value: number) => (metric === "moments" ? clipCount(value) : formatDuration(value));
const cellDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const factLimit = 7;
const traitIcons: Record<string, LucideIcon> = {
   night: Moon,
   morning: Sunrise,
   weekend: CalendarDays,
   trigger: Zap,
   picky: Gem,
   rewatcher: Repeat,
   loyal: Heart,
   variety: Shuffle,
   archivist: Archive,
   tidy: Trash2,
   curator: Tags,
   sharer: Send,
};
const settingNames: Record<string, string> = Object.fromEntries(Object.entries(settingCopy).map(([key, copy]) => [key, copy.label]));

export interface StatsState {
   clips: Clip[];
   applicationIcons: Record<string, string>;
   categories: Category[];
}

export function Stats({
   state,
   visible,
   openClip,
   openCapture,
}: {
   state: StatsState;
   visible: boolean;
   openClip: (clip: Clip, queue?: undefined, options?: { play: number }) => void;
   openCapture: () => void;
}) {
   const [range, setRange] = useState<Range>("all");
   const [metric, setMetric] = useState<Metric>("moments");
   const [data, setData] = useState<{ range: Range; summary: StatsSummary; year: StatsSummary } | null>(null);
   const [error, setError] = useState("");
   const [allFacts, setAllFacts] = useState(false);
   useEffect(() => {
      if (!visible) return;
      let current = true;
      // The heatmap always covers a year, whatever the range shows.
      const year = new Date();
      const yearStart = new Date(year.getFullYear() - 1, year.getMonth(), year.getDate() - 7).getTime();
      Promise.all([api.statsSummary(rangeStart(range)), range === "all" ? null : api.statsSummary(yearStart)])
         .then(([summary, yearSummary]) => {
            if (!current) return;
            setData({ range, summary, year: yearSummary ?? summary });
            setError("");
         })
         .catch((reason: unknown) => current && setError(describeError(reason)));
      return () => {
         current = false;
      };
   }, [visible, range, state.clips]);

   const summary = data?.summary;
   const clipById = useMemo(() => new Map(state.clips.map((clip) => [clip.id, clip])), [state.clips]);
   const insights = useMemo(() => {
      if (!summary) return [];
      const tags = new Map(state.categories.map((category) => [category.id, category.name]));
      return statsInsights(summary, { tag: (id) => tags.get(id), setting: (key) => settingNames[key] });
   }, [summary, state.categories]);
   const traits = useMemo(() => (summary ? clipperTraits(summary) : []), [summary]);

   const months = useMemo(() => (summary ? libraryMonths(summary.library.months) : []), [summary]);
   const empty = summary && !summary.since && !summary.library.clips;
   return (
      <div className="stats-page">
         <div className="stats-scroll">
            <header className="stats-heading">
               <h1>Stats</h1>
               <Segmented label="Time range" value={range} values={ranges} onChange={setRange} />
            </header>
            <div className="stats-body" data-loading={data?.range !== range || undefined}>
               {error && !summary && <Empty icon={<ChartNoAxesColumn size={38} />} title="Stats couldn't load" detail={error} />}
               {empty && (
                  <Empty icon={<ChartNoAxesColumn size={38} />} title="Nothing to count yet" detail="Save a clip and your stats start here.">
                     <Button className="primary" onClick={openCapture}>
                        Go to Capture
                     </Button>
                  </Empty>
               )}
               {summary && data && !empty && (
                  <>
                     <Headline summary={summary} />
                     <div className="stats-columns">
                        <div className="stats-column">
                           <section className="stats-panel stats-activity">
                              <PanelHeading title="Activity">
                                 <span>{clipCount(data.year.saves.moments)} in the last year</span>
                              </PanelHeading>
                              <Heatmap days={data.year.days} />
                           </section>
                           <section className="stats-panel stats-rhythm">
                              <PanelHeading title="When you clip">
                                 <Segmented
                                    compact
                                    label="Measure"
                                    value={metric}
                                    values={[
                                       { value: "moments", label: "Clips" },
                                       { value: "captureSeconds", label: "Capture time" },
                                    ]}
                                    onChange={setMetric}
                                 />
                              </PanelHeading>
                              <div className="stats-rhythm-charts">
                                 <BarChart
                                    label="By hour"
                                    metric={metric}
                                    values={summary.hours[metric]}
                                    names={summary.hours[metric].map((_, hour) => `${pad(hour)}:00`)}
                                    ticks={[0, 6, 12, 18].map((hour) => ({ index: hour, label: `${pad(hour)}:00` }))}
                                 />
                                 <BarChart
                                    label="By day"
                                    metric={metric}
                                    values={weekdayOrder.map((day) => summary.weekdays[metric][day]!)}
                                    names={weekdayOrder.map((day) => weekdayNames[day]!)}
                                    ticks={weekdayOrder.map((day, index) => ({ index, label: weekdayNames[day]! }))}
                                 />
                              </div>
                           </section>
                           <TopClips summary={summary} clips={clipById} openClip={openClip} />
                           {months.length > 1 && (
                              <section className="stats-panel stats-months">
                                 <PanelHeading title="Clips per month" />
                                 <BarChart
                                    label="Clips per month"
                                    caption={false}
                                    metric="moments"
                                    values={months.map((entry) => entry.clips)}
                                    names={months.map((entry) => entry.name)}
                                    ticks={months.flatMap((entry, index) =>
                                       months.length <= 12 || index === 0 || entry.date.getMonth() === 0
                                          ? [{ index, label: entry.date.getMonth() === 0 ? String(entry.date.getFullYear()) : monthName.format(entry.date) }]
                                          : []
                                    )}
                                 />
                              </section>
                           )}
                        </div>
                        <div className="stats-column stats-side">
                           {traits.length > 0 && (
                              <section className="stats-panel stats-style">
                                 <PanelHeading title="Your style" />
                                 <ul className="stats-traits">
                                    {traits.slice(0, 4).map((trait) => {
                                       const Icon = traitIcons[trait.id] ?? Sparkles;
                                       return (
                                          <li key={trait.id}>
                                             <span className="stats-trait-icon" aria-hidden="true">
                                                <Icon size={17} />
                                             </span>
                                             <span className="stats-trait-text">
                                                <strong>{trait.title}</strong>
                                                <span>{trait.detail}</span>
                                             </span>
                                          </li>
                                       );
                                    })}
                                 </ul>
                              </section>
                           )}
                           <Games summary={summary} icons={state.applicationIcons} />
                           {insights.length > 0 && (
                              <section className="stats-panel stats-highlights">
                                 <PanelHeading title="Highlights" />
                                 <dl className="stats-facts">
                                    {(allFacts ? insights : insights.slice(0, factLimit)).map((insight) => (
                                       <div key={insight.id} className="stats-fact">
                                          <dt>{insight.label}</dt>
                                          <dd className="stats-fact-value" data-tooltip={insight.value} data-tooltip-overflow="">
                                             {insight.value}
                                          </dd>
                                          <dd className="stats-fact-detail">{insight.detail}</dd>
                                       </div>
                                    ))}
                                 </dl>
                                 {insights.length > factLimit && (
                                    <button className="stats-more" onClick={() => setAllFacts((value) => !value)}>
                                       {allFacts ? "Show fewer" : `Show ${insights.length - factLimit} more`}
                                    </button>
                                 )}
                              </section>
                           )}
                        </div>
                     </div>
                  </>
               )}
            </div>
         </div>
      </div>
   );
}

function PanelHeading({ title, children }: { title: string; children?: ReactNode }) {
   return (
      <div className="stats-panel-heading">
         <h2>{title}</h2>
         {children}
      </div>
   );
}

/** The last two years of months, with empty months filled in so gaps read as gaps. */
function libraryMonths(entries: StatsSummary["library"]["months"]) {
   const counts = new Map(entries.map((entry) => [entry.month, entry.clips]));
   const first = entries[0]?.month;
   if (!first) return [];
   const [year, month] = first.split("-").map(Number) as [number, number];
   const now = new Date();
   const start = new Date(Math.max(new Date(year, month - 1).getTime(), new Date(now.getFullYear(), now.getMonth() - 23).getTime()));
   const months: Array<{ date: Date; name: string; clips: number }> = [];
   for (let date = start; date <= now; date = new Date(date.getFullYear(), date.getMonth() + 1)) {
      months.push({
         date,
         name: `${monthName.format(date)} ${date.getFullYear()}`,
         clips: counts.get(`${date.getFullYear()}-${pad(date.getMonth() + 1)}`) ?? 0,
      });
   }
   return months;
}

function Headline({ summary }: { summary: StatsSummary }) {
   const figures = [
      {
         label: "Clips saved",
         value: summary.saves.moments.toLocaleString(),
         detail: summary.saves.extensions ? `${summary.saves.extensions} extended` : `${summary.library.clips.toLocaleString()} in your library`,
      },
      { label: "Captured", value: formatDuration(summary.capture.seconds), detail: `${summary.capture.sessions.toLocaleString()} sessions` },
      { label: "Watched", value: formatDuration(summary.watching.seconds), detail: `${summary.watching.views.toLocaleString()} views` },
      {
         label: "Streak",
         value: `${summary.streaks.current} ${summary.streaks.current === 1 ? "day" : "days"}`,
         detail: summary.streaks.longest > summary.streaks.current ? `Best: ${summary.streaks.longest}` : summary.streaks.current ? "Your best yet" : "",
      },
   ];
   return (
      <section className="stats-panel stats-headline" aria-label="Totals">
         {figures.map((figure) => (
            <div key={figure.label} className="stats-figure">
               <span>{figure.label}</span>
               <strong>{figure.value}</strong>
               <small>{figure.detail}</small>
            </div>
         ))}
      </section>
   );
}

function Heatmap({ days }: { days: StatsSummary["days"] }) {
   const { weeks, months } = useMemo(() => {
      const counts = new Map(days.map((entry) => [entry.date, entry.moments]));
      const today = new Date();
      const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      // 53 columns ending with this week, each starting on Monday.
      const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - ((end.getDay() + 6) % 7) - 52 * 7);
      const max = Math.max(1, ...counts.values());
      const weeks: Array<Array<{ key: string; label: string; level: number } | null>> = [];
      const months: Array<{ column: number; label: string }> = [];
      for (let column = 0; column < 53; column++) {
         const week: (typeof weeks)[number] = [];
         for (let row = 0; row < 7; row++) {
            const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + column * 7 + row);
            if (date > end) {
               week.push(null);
               continue;
            }
            if (date.getDate() === 1 || (column === 0 && row === 0)) months.push({ column, label: monthName.format(date) });
            const key = dayKey(date);
            const count = counts.get(key) ?? 0;
            week.push({ key, label: `${count ? clipCount(count) : "No clips"} on ${cellDate.format(date)}`, level: count ? Math.ceil((count / max) * 4) : 0 });
         }
         weeks.push(week);
      }
      // The first label would collide with the next month's when the year starts late in a month.
      return { weeks, months: months.filter((month, index) => index === 0 || month.column - months[index - 1]!.column >= 3) };
   }, [days]);
   return (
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
                        data-tooltip={cell.label}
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
   );
}

function BarChart({
   label,
   metric,
   values,
   names,
   ticks,
   caption = true,
}: {
   label: string;
   metric: Metric;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   /** Off when the panel heading already names the chart. */
   caption?: boolean;
}) {
   const max = Math.max(...values);
   const peak = hourPeak(values);
   return (
      <figure className="stats-bars">
         {caption && (
            <figcaption>
               {label}
               {peak !== null && <span>Most at {names[peak]}</span>}
            </figcaption>
         )}
         <div
            className="stats-bars-plot"
            role="img"
            aria-label={`${label}. ${values.map((value, index) => `${names[index]}: ${metricText(metric, value)}`).join(", ")}`}
         >
            {!max && <span className="stats-bars-empty">{metric === "moments" ? "No clips in this range" : "No capture in this range"}</span>}
            {!!max &&
               values.map((value, index) => (
                  <span
                     key={names[index]}
                     className="stats-bar"
                     data-tooltip={`${names[index]}: ${metricText(metric, value)}`}
                     data-peak={index === peak || undefined}
                  >
                     <span style={{ "--fill": max ? value / max : 0, "--index": index } as CSSProperties} />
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
      </figure>
   );
}

function Games({ summary, icons }: { summary: StatsSummary; icons: Record<string, string> }) {
   const [all, setAll] = useState(false);
   const fromHistory = summary.applications.filter((entry) => entry.moments > 0 || entry.captureSeconds > 0);
   const rows = fromHistory.length
      ? fromHistory.map((entry) => ({
           key: entry.key,
           name: entry.name,
           value: entry.moments,
           detail: entry.captureSeconds ? `${formatDuration(entry.captureSeconds)} captured` : undefined,
        }))
      : summary.library.applications.map((entry) => ({ key: entry.key, name: entry.name, value: entry.clips, detail: "In your library" }));
   if (!rows.length) return null;
   const max = Math.max(1, ...rows.map((row) => row.value));
   const shown = all ? rows : rows.slice(0, 5);
   return (
      <section className="stats-panel">
         <PanelHeading title="Games" />
         <ol className="stats-games">
            {shown.map((row, index) => (
               <li key={row.key} style={{ "--fill": row.value / max, "--index": index } as CSSProperties} data-tooltip={row.detail}>
                  <ApplicationIcon src={icons[row.key]} size={22} />
                  <span className="stats-game-name" data-tooltip={row.name} data-tooltip-overflow="">
                     {row.name}
                  </span>
                  <span className="stats-game-count">{clipCount(row.value)}</span>
                  <span className="stats-game-bar" aria-hidden="true" />
               </li>
            ))}
         </ol>
         {rows.length > 5 && (
            <button className="stats-more" onClick={() => setAll((value) => !value)}>
               {all ? "Show fewer" : `Show ${rows.length - 5} more`}
            </button>
         )}
      </section>
   );
}

function TopClips({
   summary,
   clips,
   openClip,
}: {
   summary: StatsSummary;
   clips: Map<string, Clip>;
   openClip: (clip: Clip, queue?: undefined, options?: { play: number }) => void;
}) {
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clips.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   if (!top.length) return null;
   return (
      <section className="stats-panel">
         <PanelHeading title="Most watched" />
         <ol className="stats-clips">
            {top.slice(0, 5).map(({ entry, clip }) => (
               <li key={clip.id}>
                  <button
                     className="stats-clip"
                     onClick={() => openClip(clip, undefined, entry.replayPeak === null ? undefined : { play: Math.max(0, entry.replayPeak - 2) })}
                     data-tooltip={entry.replayPeak === null ? "Play" : `Play from ${formatTime(Math.max(0, entry.replayPeak - 2))}`}
                  >
                     <span className="stats-clip-thumbnail">
                        {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={20} aria-hidden="true" />}
                        <Play size={18} className="stats-clip-play" aria-hidden="true" />
                     </span>
                     <span className="stats-clip-text">
                        <strong>{clip.name}</strong>
                        <span>
                           {entry.views.toLocaleString()} {entry.views === 1 ? "view" : "views"} · {formatDuration(entry.watchSeconds)} watched
                           {entry.replayPeak !== null && ` · Most replayed at ${formatTime(entry.replayPeak)}`}
                        </span>
                     </span>
                  </button>
               </li>
            ))}
         </ol>
      </section>
   );
}
