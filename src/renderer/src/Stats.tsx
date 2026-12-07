import { useEffect, useMemo, useRef, useState } from "react";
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
   Trash2,
   Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { api, describeError } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { Button, Empty, Segmented } from "./ui";
import { formatDuration, formatSize, formatTime } from "./format";
import { clipperTraits, hourPeak, statsInsights } from "./stats-insights";
import "./Stats.css";

type Page = "overview" | "highlights" | "library";
const pages: { value: Page; label: string }[] = [
   { value: "overview", label: "Overview" },
   { value: "highlights", label: "Highlights" },
   { value: "library", label: "Library" },
];
type Range = "week" | "month" | "year" | "all";
const ranges: { value: Range; label: string; days?: number }[] = [
   { value: "week", label: "7 days", days: 7 },
   { value: "month", label: "30 days", days: 30 },
   { value: "year", label: "Year", days: 365 },
   { value: "all", label: "All time" },
];
const today = () => {
   const now = new Date();
   return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};
const rangeStart = (range: Range) => {
   const days = ranges.find((item) => item.value === range)?.days;
   if (!days) return undefined;
   const start = today();
   return new Date(start.getFullYear(), start.getMonth(), start.getDate() - days + 1).getTime();
};
type Metric = "moments" | "captureSeconds";
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (value: number) => String(value).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const monthKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const clipCount = (count: number) => plural(count, "clip");
const metricText = (metric: Metric, value: number) => (metric === "moments" ? clipCount(value) : formatDuration(value));
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
const cellDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const monthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
const factLimit = 8;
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
   sharer: Send,
};

export interface StatsState {
   clips: Clip[];
   applicationIcons: Record<string, string>;
   categories: Category[];
}
type OpenClip = (clip: Clip, queue?: undefined, options?: { play: number }) => void;

export function Stats({ state, visible, openClip, openCapture }: { state: StatsState; visible: boolean; openClip: OpenClip; openCapture: () => void }) {
   const [page, setPage] = useState<Page>("overview");
   const [direction, setDirection] = useState<"forward" | "back">("forward");
   const [range, setRange] = useState<Range>("year");
   const [data, setData] = useState<{ range: Range; summary: StatsSummary } | null>(null);
   const [error, setError] = useState("");
   useEffect(() => {
      if (!visible) return;
      let current = true;
      api.statsSummary(rangeStart(range))
         .then((summary) => {
            if (!current) return;
            setData({ range, summary });
            setError("");
         })
         .catch((reason: unknown) => current && setError(describeError(reason)));
      return () => {
         current = false;
      };
   }, [visible, range, state.clips]);

   const choosePage = (next: Page) => {
      const index = (value: Page) => pages.findIndex((item) => item.value === value);
      setDirection(index(next) > index(page) ? "forward" : "back");
      setPage(next);
   };
   const summary = data?.summary;
   const empty = summary && !summary.since && !summary.library.clips;
   return (
      <div className="stats-page">
         <div className="stats-scroll">
            <header className="stats-heading">
               <h1>Stats</h1>
               {!empty && <Segmented label="Page" value={page} values={pages} onChange={choosePage} />}
               <div className="stats-range">
                  {!empty && page !== "library" ? (
                     <Segmented label="Time range" value={range} values={ranges} onChange={setRange} />
                  ) : (
                     !empty && <span>Right now</span>
                  )}
               </div>
            </header>
            <div className="stats-body" data-loading={(page !== "library" && data?.range !== range) || undefined}>
               {error && !summary && <Empty icon={<ChartNoAxesColumn size={38} />} title="Stats couldn't load" detail={error} />}
               {empty && (
                  <Empty icon={<ChartNoAxesColumn size={38} />} title="Nothing to count yet" detail="Save a clip and your stats start here.">
                     <Button className="primary" onClick={openCapture}>
                        Go to Capture
                     </Button>
                  </Empty>
               )}
               {summary && data && !empty && (
                  <div key={page} className="stats-view" data-direction={direction}>
                     {page === "overview" && <Overview summary={summary} range={data.range} icons={state.applicationIcons} />}
                     {page === "highlights" && <Highlights summary={summary} range={data.range} clips={state.clips} openClip={openClip} />}
                     {page === "library" && <Library summary={summary} categories={state.categories} icons={state.applicationIcons} />}
                  </div>
               )}
            </div>
         </div>
      </div>
   );
}

function scopeText(range: Range, since: number | null) {
   if (range === "week") return "in the last 7 days";
   if (range === "month") return "in the last 30 days";
   if (range === "year") return "in the last year";
   return since === null ? "so far" : `since ${monthYear.format(since)}`;
}

/* Overview */

function Overview({ summary, range, icons }: { summary: StatsSummary; range: Range; icons: Record<string, string> }) {
   const [metric, setMetric] = useState<Metric>("moments");
   const days = ranges.find((item) => item.value === range)?.days;
   const shared = summary.sharing.copies.clipboard + summary.sharing.copies.drag;
   return (
      <>
         <section className="stats-hero">
            <div className="stats-hero-total">
               <strong className="stats-hero-number">
                  <CountUp value={summary.saves.moments} />
               </strong>
               <span className="stats-hero-label">
                  {summary.saves.moments === 1 ? "clip" : "clips"} saved {scopeText(range, summary.since)}
               </span>
               <dl className="stats-hero-rows">
                  <Row label="Captured" value={formatDuration(summary.capture.seconds)} detail={plural(summary.capture.sessions, "session")} />
                  <Row label="Watched" value={formatDuration(summary.watching.seconds)} detail={plural(summary.watching.views, "view")} />
                  <Row label="Shared" value={shared.toLocaleString()} detail={plural(summary.sharing.shareables, "shareable")} />
                  <Row
                     label="Active days"
                     value={summary.activeDays.toLocaleString()}
                     detail={days ? `of ${days}` : summary.streaks.longest > 1 ? `Best streak ${summary.streaks.longest}` : ""}
                  />
               </dl>
            </div>
            <div className="stats-hero-chart">
               <h2>{range === "all" ? "Clips per month" : "Clips per day"}</h2>
               {range === "year" ? <Heatmap days={summary.days} /> : <ActivityChart range={range} summary={summary} />}
            </div>
         </section>
         <section className="stats-section">
            <SectionHeading title="When you clip">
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
            </SectionHeading>
            <div className="stats-rhythm">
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
         <GamesTable summary={summary} icons={icons} />
      </>
   );
}

/** Daily bars for a week or a month, monthly bars for all time. A year shows the heatmap instead. */
function ActivityChart({ range, summary }: { range: Range; summary: StatsSummary }) {
   const series = useMemo(() => {
      const counts = new Map(summary.days.map((entry) => [entry.date, entry.moments]));
      const end = today();
      if (range === "all") {
         const totals = new Map<string, number>();
         for (const entry of summary.days) totals.set(entry.date.slice(0, 7), (totals.get(entry.date.slice(0, 7)) ?? 0) + entry.moments);
         const first = summary.since === null ? end : new Date(summary.since);
         const months: Date[] = [];
         for (let date = new Date(first.getFullYear(), first.getMonth()); date <= end; date = new Date(date.getFullYear(), date.getMonth() + 1))
            months.push(date);
         return {
            values: months.map((date) => totals.get(monthKey(date)) ?? 0),
            names: months.map((date) => monthYear.format(date)),
            ticks: months.flatMap((date, index) =>
               index === 0 || date.getMonth() === 0
                  ? [{ index, label: String(date.getFullYear()) }]
                  : months.length <= 14
                    ? [{ index, label: monthName.format(date) }]
                    : []
            ),
         };
      }
      const length = range === "week" ? 7 : 30;
      const dates = Array.from({ length }, (_, index) => new Date(end.getFullYear(), end.getMonth(), end.getDate() - length + 1 + index));
      return {
         values: dates.map((date) => counts.get(dayKey(date)) ?? 0),
         names: dates.map((date) => cellDate.format(date)),
         ticks: dates.flatMap((date, index) =>
            range === "week" ? [{ index, label: weekdayNames[date.getDay()]! }] : index % 7 === 0 ? [{ index, label: shortDate.format(date) }] : []
         ),
      };
   }, [range, summary]);
   return <BarChart label="Clips saved" metric="moments" caption={false} tall {...series} />;
}

function GamesTable({ summary, icons }: { summary: StatsSummary; icons: Record<string, string> }) {
   const [all, setAll] = useState(false);
   const rows = summary.applications.filter((entry) => entry.moments > 0 || entry.captureSeconds > 0);
   if (!rows.length) return null;
   const max = Math.max(1, ...rows.map((row) => row.moments));
   const shown = all ? rows : rows.slice(0, 6);
   return (
      <section className="stats-section">
         <SectionHeading title="Games" />
         <table className="stats-table">
            <thead>
               <tr>
                  <th className="stats-rank">#</th>
                  <th>Game</th>
                  <th>Clips</th>
                  <th className="stats-optional">Captured</th>
                  <th className="stats-optional" data-tooltip="Clips saved per hour of capture">
                     Per hour
                  </th>
                  <th>Share</th>
               </tr>
            </thead>
            <tbody>
               {shown.map((row, index) => (
                  <tr key={row.key} style={{ "--fill": row.moments / max, "--index": index } as CSSProperties}>
                     <td className="stats-rank">{index + 1}</td>
                     <td>
                        <span className="stats-name">
                           <ApplicationIcon src={icons[row.key]} size={18} />
                           <span data-tooltip={row.name} data-tooltip-overflow="">
                              {row.name}
                           </span>
                        </span>
                        <span className="stats-meter" aria-hidden="true" />
                     </td>
                     <td>{row.moments.toLocaleString()}</td>
                     <td className="stats-optional">{row.captureSeconds ? formatDuration(row.captureSeconds) : ""}</td>
                     <td className="stats-optional">{row.captureSeconds >= 600 ? (row.moments / (row.captureSeconds / 3600)).toFixed(1) : ""}</td>
                     <td className="stats-muted">{summary.saves.moments ? percent(row.moments / summary.saves.moments) : ""}</td>
                  </tr>
               ))}
            </tbody>
         </table>
         {rows.length > 6 && <MoreButton open={all} hidden={rows.length - 6} onToggle={() => setAll((value) => !value)} />}
      </section>
   );
}

/* Highlights */

function Highlights({ summary, range, clips, openClip }: { summary: StatsSummary; range: Range; clips: Clip[]; openClip: OpenClip }) {
   const [allFacts, setAllFacts] = useState(false);
   const traits = useMemo(() => clipperTraits(summary).slice(0, 3), [summary]);
   const insights = useMemo(() => statsInsights(summary), [summary]);
   const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clipById.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   if (!traits.length && !insights.length && !top.length)
      return (
         <Empty
            icon={<Sparkles size={38} />}
            title={`No highlights ${scopeText(range, summary.since)}`}
            detail="Save and watch a few clips, or pick a longer range."
         />
      );
   return (
      <>
         {traits.length > 0 && (
            <section className="stats-section">
               <SectionHeading title="Your style" />
               <ul className="stats-traits">
                  {traits.map((trait, index) => {
                     const Icon = traitIcons[trait.id] ?? Sparkles;
                     return (
                        <li key={trait.id} style={{ "--index": index } as CSSProperties}>
                           <span className="stats-trait-icon" aria-hidden="true">
                              <Icon size={18} />
                           </span>
                           <strong>{trait.title}</strong>
                           <span>{trait.detail}</span>
                        </li>
                     );
                  })}
               </ul>
            </section>
         )}
         <div className="stats-split">
            {top.length > 0 && (
               <section className="stats-section">
                  <SectionHeading title="Most watched" />
                  <ol className="stats-clips">
                     {top.slice(0, 5).map(({ entry, clip }, index) => {
                        const from = entry.replayPeak === null ? undefined : Math.max(0, entry.replayPeak - 2);
                        return (
                           <li key={clip.id} style={{ "--index": index } as CSSProperties}>
                              <button
                                 className="stats-clip"
                                 onClick={() => openClip(clip, undefined, from === undefined ? undefined : { play: from })}
                                 data-tooltip={from === undefined ? "Play" : `Play from ${formatTime(from)}, the most replayed part`}
                              >
                                 <span className="stats-clip-thumbnail">
                                    {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={20} aria-hidden="true" />}
                                    <Play size={18} className="stats-clip-play" aria-hidden="true" />
                                 </span>
                                 <span className="stats-clip-text">
                                    <strong>{clip.name}</strong>
                                    <span>
                                       {plural(entry.views, "view")} · {formatDuration(entry.watchSeconds)} watched
                                    </span>
                                 </span>
                              </button>
                           </li>
                        );
                     })}
                  </ol>
               </section>
            )}
            {insights.length > 0 && (
               <section className="stats-section">
                  <SectionHeading title="Records" />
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
                     <MoreButton open={allFacts} hidden={insights.length - factLimit} onToggle={() => setAllFacts((value) => !value)} />
                  )}
               </section>
            )}
         </div>
      </>
   );
}

/* Library */

function Library({ summary, categories, icons }: { summary: StatsSummary; categories: Category[]; icons: Record<string, string> }) {
   const { library } = summary;
   const months = useMemo(() => libraryMonths(library.months), [library.months]);
   const tagNames = new Map(categories.map((category) => [category.id, category.name]));
   const lists = [
      {
         title: "Tags",
         rows: library.tags.flatMap((entry) => (tagNames.has(entry.id) ? [{ key: entry.id, name: tagNames.get(entry.id)!, clips: entry.clips }] : [])),
      },
      { title: "Folders", rows: library.folders.map((entry) => ({ key: entry.folder, name: entry.folder || "Collection folder", clips: entry.clips })) },
      { title: "Resolution", rows: library.resolutions.map((entry) => ({ key: String(entry.height), name: `${entry.height}p`, clips: entry.clips })) },
      { title: "Frame rate", rows: library.frameRates.map((entry) => ({ key: String(entry.fps), name: `${entry.fps} fps`, clips: entry.clips })) },
   ].filter((list) => list.rows.length > 0);
   return (
      <>
         <section className="stats-hero">
            <div className="stats-hero-total">
               <strong className="stats-hero-number">
                  <CountUp value={library.clips} />
               </strong>
               <span className="stats-hero-label">{library.clips === 1 ? "clip" : "clips"} in your library</span>
               <dl className="stats-hero-rows">
                  <Row label="Size" value={formatSize(library.bytes)} detail={`About ${plural(Math.ceil(library.bytes / 1_474_560), "floppy disk")}`} />
                  <Row label="Length" value={formatDuration(library.seconds)} detail="To watch them all back to back" />
                  <Row
                     label="Unwatched"
                     value={library.unwatched.toLocaleString()}
                     detail={library.clips ? `${percent(library.unwatched / library.clips)} of clips` : ""}
                  />
                  {library.oldest !== null && <Row label="Oldest clip" value={monthYear.format(library.oldest)} detail="" />}
               </dl>
            </div>
            <div className="stats-hero-chart">
               <h2>Clips per month</h2>
               {months.length > 1 ? (
                  <BarChart
                     label="Clips per month"
                     caption={false}
                     tall
                     metric="moments"
                     values={months.map((entry) => entry.clips)}
                     names={months.map((entry) => entry.name)}
                     ticks={months.flatMap((entry, index) =>
                        months.length <= 12 || index === 0 || entry.date.getMonth() === 0
                           ? [{ index, label: entry.date.getMonth() === 0 || index === 0 ? String(entry.date.getFullYear()) : monthName.format(entry.date) }]
                           : []
                     )}
                  />
               ) : (
                  <p className="stats-note">Every clip is from this month.</p>
               )}
            </div>
         </section>
         {library.applications.length > 0 && (
            <section className="stats-section">
               <SectionHeading title="Games" />
               <table className="stats-table">
                  <thead>
                     <tr>
                        <th className="stats-rank">#</th>
                        <th>Game</th>
                        <th>Clips</th>
                        <th className="stats-optional">Length</th>
                        <th>Share</th>
                     </tr>
                  </thead>
                  <tbody>
                     {library.applications.slice(0, 8).map((row, index) => (
                        <tr key={row.key} style={{ "--fill": row.clips / library.applications[0]!.clips, "--index": index } as CSSProperties}>
                           <td className="stats-rank">{index + 1}</td>
                           <td>
                              <span className="stats-name">
                                 <ApplicationIcon src={icons[row.key]} size={18} />
                                 <span data-tooltip={row.name} data-tooltip-overflow="">
                                    {row.name}
                                 </span>
                              </span>
                              <span className="stats-meter" aria-hidden="true" />
                           </td>
                           <td>{row.clips.toLocaleString()}</td>
                           <td className="stats-optional">{formatDuration(row.seconds)}</td>
                           <td className="stats-muted">{percent(row.clips / library.clips)}</td>
                        </tr>
                     ))}
                  </tbody>
               </table>
            </section>
         )}
         {lists.length > 0 && (
            <div className="stats-lists">
               {lists.map((list) => (
                  <section key={list.title} className="stats-section">
                     <SectionHeading title={list.title} />
                     <ul className="stats-list">
                        {list.rows.slice(0, 5).map((row, index) => (
                           <li key={row.key} style={{ "--fill": row.clips / list.rows[0]!.clips, "--index": index } as CSSProperties}>
                              <span data-tooltip={row.name} data-tooltip-overflow="">
                                 {row.name}
                              </span>
                              <span className="stats-muted">{row.clips.toLocaleString()}</span>
                              <span className="stats-meter" aria-hidden="true" />
                           </li>
                        ))}
                     </ul>
                  </section>
               ))}
            </div>
         )}
      </>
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
      months.push({ date, name: monthYear.format(date), clips: counts.get(monthKey(date)) ?? 0 });
   }
   return months;
}

/* Shared pieces */

function SectionHeading({ title, children }: { title: string; children?: ReactNode }) {
   return (
      <div className="stats-section-heading">
         <h2>{title}</h2>
         {children}
      </div>
   );
}

function Row({ label, value, detail }: { label: string; value: string; detail: string }) {
   return (
      <div className="stats-row">
         <dt>{label}</dt>
         <dd className="stats-row-detail">{detail}</dd>
         <dd className="stats-row-value">{value}</dd>
      </div>
   );
}

function MoreButton({ open, hidden, onToggle }: { open: boolean; hidden: number; onToggle: () => void }) {
   return (
      <button className="stats-more" onClick={onToggle} aria-expanded={open}>
         {open ? "Show fewer" : `Show ${hidden} more`}
      </button>
   );
}

/** Counts from the previous value to the new one, so a range change reads as a change. */
function CountUp({ value }: { value: number }) {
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

function Heatmap({ days }: { days: StatsSummary["days"] }) {
   const { weeks, months } = useMemo(() => {
      const counts = new Map(days.map((entry) => [entry.date, entry.moments]));
      const end = today();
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
   tall = false,
}: {
   label: string;
   metric: Metric;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   /** Off when a heading already names the chart. */
   caption?: boolean;
   tall?: boolean;
}) {
   const max = Math.max(...values);
   const peak = hourPeak(values);
   return (
      <figure className="stats-bars" data-tall={tall || undefined}>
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
                  // Keyed by position, so a range with as many bars glides to its new heights.
                  <span
                     key={index}
                     className="stats-bar"
                     data-tooltip={`${names[index]}: ${metricText(metric, value)}`}
                     data-peak={index === peak || undefined}
                  >
                     <span style={{ "--fill": value / max, "--index": index } as CSSProperties} />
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
