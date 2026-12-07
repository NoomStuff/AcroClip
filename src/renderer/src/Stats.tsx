import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
   Archive,
   CalendarDays,
   ChartNoAxesColumn,
   Clapperboard,
   Gem,
   Heart,
   Lock,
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
import type { ClipFate, StatsSummary } from "../../shared/stats-summary";
import { api, describeError } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { Button, Empty, Segmented } from "./ui";
import { formatDuration, formatSize, formatTime } from "./format";
import { clipperTraits, statsInsights } from "./stats-insights";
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
const day = 86_400_000;
const today = () => {
   const now = new Date();
   return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};
const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const rangeDays = (range: Range) => ranges.find((item) => item.value === range)?.days;
const rangeStart = (range: Range) => {
   const days = rangeDays(range);
   return days ? addDays(today(), 1 - days).getTime() : undefined;
};
const pad = (value: number) => String(value).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const monthKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const clipCount = (count: number) => plural(count, "clip");
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const weekdayLong = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const cellDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const monthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
/** Validated for the dark surface: neighbours stay apart for color-blind readers. Games past it fold into Other. */
const gamePalette = ["#9887ef", "#00a888", "#e76624", "#338ced", "#e24d8b"];
const otherColor = "#57545e";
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
/** Below these many saves, a section says what it needs instead of drawing noise. */
const minimums = { style: 5, rhythm: 8 };

export interface StatsState {
   clips: Clip[];
   applicationIcons: Record<string, string>;
   categories: Category[];
}
type OpenClip = (clip: Clip, queue?: undefined, options?: { play: number }) => void;
interface Data {
   range: Range;
   summary: StatsSummary;
   /** Saves in the period just before the range, to compare with. */
   previous: number | null;
}

export function Stats({ state, visible, openClip, openCapture }: { state: StatsState; visible: boolean; openClip: OpenClip; openCapture: () => void }) {
   const [page, setPage] = useState<Page>("overview");
   const [direction, setDirection] = useState<"forward" | "back">("forward");
   const [range, setRange] = useState<Range>("month");
   const [data, setData] = useState<Data | null>(null);
   const [error, setError] = useState("");
   useEffect(() => {
      if (!visible) return;
      let current = true;
      const days = rangeDays(range);
      const doubled = days ? addDays(today(), 1 - days * 2).getTime() : undefined;
      Promise.all([api.statsSummary(rangeStart(range)), doubled === undefined ? null : api.statsSummary(doubled)])
         .then(([summary, both]) => {
            if (!current) return;
            // A history younger than the doubled window has no full period before the range to compare with.
            const complete = both?.since != null && doubled !== undefined && both.since < doubled + day;
            setData({ range, summary, previous: both && complete ? both.saves.moments - summary.saves.moments : null });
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
   const looks = useMemo(() => gameLooks(summary), [summary]);
   return (
      <div className="stats-page">
         <div className="stats-scroll">
            <header className="stats-heading">
               <h1>Stats</h1>
               {!empty && <Segmented label="Page" value={page} values={pages} onChange={choosePage} />}
               {!empty && (
                  <div className="stats-range">
                     {page === "library" ? (
                        <span>Your library as it is now</span>
                     ) : (
                        <Segmented label="Time range" value={range} values={ranges} onChange={setRange} />
                     )}
                  </div>
               )}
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
                     {page === "overview" && <Overview data={data} icons={state.applicationIcons} looks={looks} setRange={setRange} />}
                     {page === "highlights" && <Highlights summary={summary} range={data.range} clips={state.clips} openClip={openClip} />}
                     {page === "library" && <Library summary={summary} clips={state.clips} categories={state.categories} looks={looks} openClip={openClip} />}
                  </div>
               )}
            </div>
         </div>
      </div>
   );
}

interface GameLooks {
   color: (name: string) => string | undefined;
   /** The library's key for a game, which its icon is stored under. The history only knows the name. */
   iconKey: (name: string, key: string) => string;
}
const gameName = (name: string) => name.trim().toLowerCase();

/** Colors follow the game, ranked by the whole library, so a range change never repaints one. */
function gameLooks(summary: StatsSummary | undefined): GameLooks {
   const colors = new Map<string, string>();
   const keys = new Map<string, string>();
   for (const entry of summary?.library.applications ?? []) {
      keys.set(gameName(entry.name), entry.key);
      if (colors.size < gamePalette.length) colors.set(gameName(entry.name), gamePalette[colors.size]!);
   }
   for (const entry of summary?.applications ?? [])
      if (!colors.has(gameName(entry.name)) && colors.size < gamePalette.length) colors.set(gameName(entry.name), gamePalette[colors.size]!);
   return { color: (name) => colors.get(gameName(name)), iconKey: (name, key) => keys.get(gameName(name)) ?? key };
}

const scopeText = (range: Range, since: number | null) =>
   range === "week"
      ? "in the last 7 days"
      : range === "month"
        ? "in the last 30 days"
        : range === "year"
          ? "in the last year"
          : since === null
            ? "so far"
            : `since ${monthYear.format(since)}`;
const previousText = (range: Range) => (range === "week" ? "the 7 days before" : range === "month" ? "the 30 days before" : "the year before");

/* Time buckets: days for a week or month, weeks for a year, months for all time */

interface Bucket {
   start: number;
   end: number;
   name: string;
   tick?: string;
}

function timeBuckets(range: Range, since: number | null): Bucket[] {
   const end = today();
   if (range === "week" || range === "month") {
      const length = range === "week" ? 7 : 30;
      return Array.from({ length }, (_, index) => {
         const date = addDays(end, index - length + 1);
         const tick = range === "week" ? weekdayNames[date.getDay()] : index % 7 === 0 ? shortDate.format(date) : undefined;
         return { start: date.getTime(), end: addDays(date, 1).getTime(), name: cellDate.format(date), ...(tick ? { tick } : {}) };
      });
   }
   if (range === "year") {
      const first = addDays(end, -((end.getDay() + 6) % 7) - 52 * 7);
      return Array.from({ length: 53 }, (_, index) => {
         const date = addDays(first, index * 7);
         return { start: date.getTime(), end: addDays(date, 7).getTime(), name: `Week of ${shortDate.format(date)}` };
      });
   }
   const first = since === null ? end : new Date(since);
   const buckets: Bucket[] = [];
   for (let date = new Date(first.getFullYear(), first.getMonth()); date <= end; date = new Date(date.getFullYear(), date.getMonth() + 1)) {
      const tick = buckets.length === 0 || date.getMonth() === 0 ? String(date.getFullYear()) : monthName.format(date);
      buckets.push({ start: date.getTime(), end: new Date(date.getFullYear(), date.getMonth() + 1).getTime(), name: monthYear.format(date), tick });
   }
   return buckets;
}

function bucketSums(buckets: Bucket[], days: StatsSummary["days"], pick: (entry: StatsSummary["days"][number]) => number) {
   const sums = buckets.map(() => 0);
   for (const entry of days) {
      const [year, month, date] = entry.date.split("-").map(Number) as [number, number, number];
      const at = new Date(year, month - 1, date).getTime();
      const index = buckets.findIndex((bucket) => at >= bucket.start && at < bucket.end);
      if (index >= 0) sums[index]! += pick(entry);
   }
   return sums;
}

/* Overview */

function Overview({ data, icons, looks, setRange }: { data: Data; icons: Record<string, string>; looks: GameLooks; setRange: (range: Range) => void }) {
   const { summary, range, previous } = data;
   const buckets = useMemo(() => timeBuckets(range, summary.since), [range, summary.since]);
   const names = buckets.map((bucket) => bucket.name);
   const series = useMemo(
      () => ({
         clips: bucketSums(buckets, summary.days, (entry) => entry.moments),
         capture: bucketSums(buckets, summary.days, (entry) => entry.captureSeconds),
         saved: bucketSums(buckets, summary.days, (entry) => entry.savedSeconds),
         watch: bucketSums(buckets, summary.days, (entry) => entry.watchSeconds),
      }),
      [buckets, summary.days]
   );
   const days = rangeDays(range) ?? Math.max(1, Math.round((Date.now() - (summary.since ?? Date.now())) / day) + 1);
   const unit = range === "all" ? "month" : "day";
   const ticks = buckets.flatMap((bucket, index) => (bucket.tick ? [{ index, label: bucket.tick }] : []));
   const chart = !summary.saves.moments
      ? "blank"
      : range === "week"
        ? "dots"
        : range === "year"
          ? "heatmap"
          : range === "all" && buckets.length >= 3
            ? "area"
            : "bars";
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
               {previous !== null && <Change current={summary.saves.moments} previous={previous} against={previousText(range)} />}
            </div>
            {/* Keyed by the kind of chart, so a new kind fades in while the same kind glides to its new values. */}
            <div key={chart} className="stats-hero-chart">
               {chart === "blank" && (
                  <div className="stats-blank">
                     <strong>No clips {scopeText(range, summary.since)}</strong>
                     {range !== "all" && (
                        <button className="stats-link" onClick={() => setRange("all")}>
                           Show all time
                        </button>
                     )}
                  </div>
               )}
               {chart === "dots" && <DotColumns buckets={buckets} days={summary.days} looks={looks} />}
               {chart === "heatmap" && <Heatmap days={summary.days} />}
               {chart === "area" && <AreaChart label="Clips per month" values={series.clips} names={names} ticks={ticks} format={clipCount} />}
               {chart === "bars" && (
                  <BarChart label={`Clips per ${unit}`} values={series.clips} names={names} ticks={ticks} format={clipCount} average={unit} />
               )}
            </div>
         </section>
         <section className="stats-tiles" aria-label="Totals">
            <Tile label="Captured" value={formatDuration(summary.capture.seconds)} detail={plural(summary.capture.sessions, "session")}>
               <Sparkline values={series.capture} names={names} format={formatDuration} />
            </Tile>
            <Tile
               label="Saved"
               value={formatDuration(summary.saves.savedSeconds)}
               detail={summary.saves.averageClipSeconds ? `${formatDuration(summary.saves.averageClipSeconds)} a clip on average` : "No clips yet"}
            >
               <Sparkline values={series.saved} names={names} format={formatDuration} />
            </Tile>
            <Tile label="Watched" value={formatDuration(summary.watching.seconds)} detail={plural(summary.watching.views, "view")}>
               <Sparkline values={series.watch} names={names} format={formatDuration} />
            </Tile>
            <Tile
               label="Active days"
               value={summary.activeDays.toLocaleString()}
               detail={summary.streaks.longest > 1 ? `Best streak ${plural(summary.streaks.longest, "day")}` : `Of ${days.toLocaleString()}`}
            >
               <Ring fraction={Math.min(1, summary.activeDays / days)} label={`${percent(Math.min(1, summary.activeDays / days))} of days`} />
            </Tile>
         </section>
         <Fates summary={summary} range={range} />
         <Rhythm summary={summary} />
         <Games summary={summary} icons={icons} looks={looks} />
      </>
   );
}

function Change({ current, previous, against }: { current: number; previous: number; against: string }) {
   const difference = current - previous;
   const text =
      difference === 0 ? "Same as" : previous === 0 ? "Up from none in" : `${difference > 0 ? "Up" : "Down"} ${percent(Math.abs(difference) / previous)} from`;
   return (
      <span className="stats-change" data-trend={difference > 0 ? "up" : difference < 0 ? "down" : undefined}>
         {text} {against}
      </span>
   );
}

function Tile({ label, value, detail, children }: { label: string; value: string; detail: string; children: ReactNode }) {
   return (
      <div className="stats-tile">
         <div className="stats-tile-text">
            <span>{label}</span>
            <strong>{value}</strong>
            <small>{detail}</small>
         </div>
         <div className="stats-tile-visual">{children}</div>
      </div>
   );
}

function Sparkline({ values, names, format }: { values: number[]; names: string[]; format: (value: number) => string }) {
   const max = Math.max(...values);
   if (!max) return <span className="stats-tile-none">None yet</span>;
   return (
      <div className="stats-spark">
         {values.map((value, index) => (
            <span key={index} data-tooltip={`${names[index]}: ${format(value)}`}>
               <span style={{ "--fill": value / max, "--index": index } as CSSProperties} />
            </span>
         ))}
      </div>
   );
}

function Ring({ fraction, label }: { fraction: number; label: string }) {
   const radius = 19;
   const length = 2 * Math.PI * radius;
   return (
      <span className="stats-ring">
         <svg viewBox="0 0 48 48" aria-hidden="true">
            <circle cx="24" cy="24" r={radius} />
            <circle cx="24" cy="24" r={radius} style={{ "--length": length, "--offset": length * (1 - fraction) } as CSSProperties} />
         </svg>
         <span>{label}</span>
      </span>
   );
}

const dayPart = (hour: number) => (hour < 5 ? "nights" : hour < 12 ? "mornings" : hour < 17 ? "afternoons" : hour < 22 ? "evenings" : "nights");

/** When saves happen, weekday by hour, with the busiest stretch said in words. */
function Rhythm({ summary }: { summary: StatsSummary }) {
   const max = Math.max(1, ...summary.week.flat());
   const saves = summary.saves.moments;
   const sparse = saves < minimums.rhythm;
   const peak = useMemo(() => {
      const totals = new Map<string, number>();
      summary.week.forEach((hours, weekday) =>
         hours.forEach((count, hour) => totals.set(`${weekday}:${dayPart(hour)}`, (totals.get(`${weekday}:${dayPart(hour)}`) ?? 0) + count))
      );
      const [key, count] = [...totals].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
      const [weekday, part] = key.split(":");
      return count ? { text: `${weekdayLong[Number(weekday)]} ${part}`, count } : null;
   }, [summary.week]);
   const busiestHour = summary.hours.moments.indexOf(Math.max(...summary.hours.moments));
   return (
      <section className="stats-section">
         <SectionHeading title="When you clip" />
         <div className="stats-rhythm">
            <div className="stats-rhythm-text">
               {sparse || !peak ? (
                  <>
                     <strong>Not enough clips yet</strong>
                     <p>
                        This fills in after {minimums.rhythm} saves. {saves ? `${clipCount(saves)} so far.` : "None in this range yet."}
                     </p>
                     <Meter fraction={saves / minimums.rhythm} />
                  </>
               ) : (
                  <>
                     <span>You clip most on</span>
                     <strong>{peak.text}</strong>
                     <p>
                        {clipCount(peak.count)}, {percent(peak.count / saves)} of the range. Your busiest hour is {pad(busiestHour)}:00.
                     </p>
                  </>
               )}
            </div>
            <div className="stats-punch" data-sparse={sparse || undefined} role="img" aria-label="Clips saved by weekday and hour">
               {weekdayOrder.map((weekday, row) => (
                  <div key={weekday} className="stats-punch-row">
                     <span className="stats-punch-day">{weekdayNames[weekday]}</span>
                     {summary.week[weekday]!.map((count, hour) => (
                        <span
                           key={hour}
                           className="stats-punch-cell"
                           data-tooltip={`${weekdayNames[weekday]} ${pad(hour)}:00: ${count ? clipCount(count) : "No clips"}`}
                        >
                           <span style={{ "--size": Math.sqrt(count / max), "--on": count ? 1 : 0, "--index": hour + row } as CSSProperties} />
                        </span>
                     ))}
                  </div>
               ))}
               <div className="stats-punch-row stats-punch-axis" aria-hidden="true">
                  <span className="stats-punch-day" />
                  {Array.from({ length: 24 }, (_, hour) => (
                     <span key={hour}>{hour % 6 === 0 ? `${pad(hour)}:00` : ""}</span>
                  ))}
               </div>
            </div>
         </div>
      </section>
   );
}

const fates: Array<{ key: ClipFate; label: string; color: string }> = [
   { key: "shared", label: "Shared", color: "var(--accent)" },
   { key: "watched", label: "Watched", color: "color-mix(in srgb, var(--accent) 45%, var(--raised))" },
   { key: "untouched", label: "Not watched yet", color: "color-mix(in srgb, var(--muted) 30%, var(--raised))" },
   { key: "deleted", label: "Deleted", color: "repeating-linear-gradient(135deg, var(--raised) 0 3px, transparent 3px 6px)" },
];

/** Each clip saved in the range, by the furthest it got. */
function Fates({ summary, range }: { summary: StatsSummary; range: Range }) {
   const total = fates.reduce((sum, fate) => sum + summary.fates[fate.key], 0);
   return (
      <section className="stats-section">
         <SectionHeading title="Where your clips went">
            {total > 0 && (
               <span>
                  {clipCount(total)} saved {scopeText(range, summary.since)}
               </span>
            )}
         </SectionHeading>
         {total === 0 ? (
            <p className="stats-sentence">Save clips and this shows how many you went on to watch, share or delete.</p>
         ) : (
            <>
               <ShareBar
                  className="stats-fates-bar"
                  segments={fates.flatMap((fate) =>
                     summary.fates[fate.key] ? [{ key: fate.key, name: fate.label, value: summary.fates[fate.key], color: fate.color }] : []
                  )}
                  format={clipCount}
               />
               <ul className="stats-fates">
                  {fates.map((fate) => {
                     const value = summary.fates[fate.key];
                     return (
                        <li key={fate.key} style={{ "--color": fate.color } as CSSProperties} data-empty={!value || undefined}>
                           <span>{fate.label}</span>
                           <strong>{percent(value / total)}</strong>
                           <small>{clipCount(value)}</small>
                        </li>
                     );
                  })}
               </ul>
            </>
         )}
      </section>
   );
}

/** A week as columns of blocks, one per clip, colored by game. Past a dozen in a day, a block stands for more. */
function DotColumns({ buckets, days, looks }: { buckets: Bucket[]; days: StatsSummary["days"]; looks: GameLooks }) {
   const byDate = new Map(days.map((entry) => [entry.date, entry]));
   const columns = buckets.map((bucket) => {
      const date = new Date(bucket.start);
      const entry = byDate.get(dayKey(date));
      const games = Object.entries(entry?.games ?? {}).sort((a, b) => b[1] - a[1]);
      return { bucket, date, total: entry?.moments ?? 0, games };
   });
   const per = Math.max(1, Math.ceil(Math.max(...columns.map((column) => column.total)) / 12));
   const tallest = Math.max(1, ...columns.map((column) => column.games.reduce((sum, [, count]) => sum + Math.ceil(count / per), 0)));
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>Clips per day</span>
            {per > 1 && (
               <span className="stats-bars-key">
                  <span className="stats-block-key" aria-hidden="true" />
                  {per} clips each
               </span>
            )}
         </figcaption>
         <div
            className="stats-blocks"
            style={{ "--blocks": tallest } as CSSProperties}
            role="img"
            aria-label={columns.map((column) => `${column.bucket.name}: ${clipCount(column.total)}`).join(", ")}
         >
            {columns.map((column, index) => {
               const blocks = column.games.flatMap(([name, count]) => Array<string>(Math.ceil(count / per)).fill(name));
               return (
                  <div
                     key={index}
                     className="stats-blocks-day"
                     data-tooltip={
                        column.total
                           ? `${column.bucket.name}: ${column.games.map(([name, count]) => `${name} ${count.toLocaleString()}`).join(", ")}`
                           : `${column.bucket.name}: No clips`
                     }
                  >
                     <span className="stats-blocks-stack">
                        {blocks.map((name, block) => (
                           <span key={block} style={{ background: looks.color(name) ?? otherColor, "--index": index * 3 + block } as CSSProperties} />
                        ))}
                        <strong>{column.total || ""}</strong>
                     </span>
                     <span className="stats-blocks-label">
                        {index === columns.length - 1 ? "Today" : weekdayNames[column.date.getDay()]}
                        <small>{column.date.getDate()}</small>
                     </span>
                  </div>
               );
            })}
         </div>
      </figure>
   );
}

function Games({ summary, icons, looks }: { summary: StatsSummary; icons: Record<string, string>; looks: GameLooks }) {
   const rows = summary.applications.filter((entry) => entry.moments > 0);
   if (!rows.length) return null;
   const named = rows.filter((row) => looks.color(row.name));
   const rest = rows.filter((row) => !looks.color(row.name));
   const segments = [
      ...named.map((row) => ({ key: row.key, name: row.name, value: row.moments, color: looks.color(row.name)! })),
      ...(rest.length
         ? [{ key: "other", name: plural(rest.length, "other game"), value: rest.reduce((sum, row) => sum + row.moments, 0), color: otherColor }]
         : []),
   ];
   return (
      <section className="stats-section">
         <SectionHeading title="Games">
            <span>{plural(rows.length, "game")}</span>
         </SectionHeading>
         {rows.length === 1 ? (
            <p className="stats-sentence">
               Every clip came from <strong>{rows[0]!.name}</strong>.
            </p>
         ) : (
            <ShareBar segments={segments} format={clipCount} />
         )}
         <div className="stats-cards">
            {named.map((row, index) => (
               <div key={row.key} className="stats-card" style={{ "--color": looks.color(row.name), "--index": index } as CSSProperties}>
                  <span className="stats-card-name">
                     <ApplicationIcon src={icons[looks.iconKey(row.name, row.key)]} size={18} />
                     <span data-tooltip={row.name} data-tooltip-overflow="">
                        {row.name}
                     </span>
                  </span>
                  <strong>{clipCount(row.moments)}</strong>
                  <small>{percent(row.moments / summary.saves.moments)} of all clips</small>
                  {row.captureSeconds >= 600 && (
                     <small>
                        {formatDuration(row.captureSeconds)} played, {(row.moments / (row.captureSeconds / 3600)).toFixed(1)} clips an hour
                     </small>
                  )}
               </div>
            ))}
         </div>
      </section>
   );
}

function ShareBar({
   segments,
   format,
   className = "",
}: {
   segments: Array<{ key: string; name: string; value: number; color: string }>;
   format: (value: number) => string;
   className?: string;
}) {
   const total = segments.reduce((sum, segment) => sum + segment.value, 0);
   return (
      <div className={`stats-share ${className}`} role="img" aria-label={segments.map((segment) => `${segment.name}: ${format(segment.value)}`).join(", ")}>
         {segments.map((segment, index) => (
            <span
               key={segment.key}
               style={{ flexGrow: segment.value, background: segment.color, "--index": index } as CSSProperties}
               data-tooltip={`${segment.name}: ${format(segment.value)}, ${percent(segment.value / total)}`}
            />
         ))}
      </div>
   );
}

/* Highlights */

function Highlights({ summary, range, clips, openClip }: { summary: StatsSummary; range: Range; clips: Clip[]; openClip: OpenClip }) {
   const [allRecords, setAllRecords] = useState(false);
   const traits = useMemo(() => clipperTraits(summary).slice(0, 3), [summary]);
   const insights = useMemo(() => statsInsights(summary), [summary]);
   const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clipById.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   const saves = summary.saves.moments;
   const missing = minimums.style - saves;
   return (
      <>
         <section className="stats-section">
            <SectionHeading title="Your style" />
            {traits.length > 0 ? (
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
            ) : (
               <div className="stats-locked">
                  <span className="stats-trait-icon" aria-hidden="true">
                     <Lock size={18} />
                  </span>
                  <div>
                     <strong>{missing > 0 ? `Save ${missing} more ${missing === 1 ? "clip" : "clips"} to see your style` : "No clear style yet"}</strong>
                     <span>
                        {missing > 0
                           ? `Your style reads at least ${minimums.style} saves ${scopeText(range, summary.since)}.`
                           : "Your habits are nicely mixed. A longer range may show more."}
                     </span>
                  </div>
                  {missing > 0 && <Meter fraction={saves / minimums.style} />}
               </div>
            )}
         </section>
         <section className="stats-section">
            <SectionHeading title="Most watched" />
            {top.length > 0 ? (
               <ol className="stats-clips" data-count={Math.min(top.length, 5)}>
                  {top.slice(0, 5).map(({ entry, clip }, index) => (
                     <ClipCard key={clip.id} clip={clip} entry={entry} rank={index + 1} openClip={openClip} />
                  ))}
               </ol>
            ) : (
               <p className="stats-sentence">Clips you rewatch {scopeText(range, summary.since)} show up here, with the part you replay most.</p>
            )}
         </section>
         <section className="stats-section">
            <SectionHeading title="Records" />
            {insights.length > 0 ? (
               <>
                  <dl className="stats-records">
                     {(allRecords ? insights : insights.slice(0, 8)).map((insight, index) => (
                        <div key={insight.id} className="stats-record" style={{ "--index": index } as CSSProperties}>
                           <dt>{insight.label}</dt>
                           <dd className="stats-record-value" data-tooltip={insight.value} data-tooltip-overflow="">
                              {insight.value}
                           </dd>
                           <dd className="stats-record-detail">{insight.detail}</dd>
                        </div>
                     ))}
                  </dl>
                  {insights.length > 8 && (
                     <button className="stats-link" onClick={() => setAllRecords((value) => !value)} aria-expanded={allRecords}>
                        {allRecords ? "Show fewer" : `Show ${insights.length - 8} more`}
                     </button>
                  )}
               </>
            ) : (
               <p className="stats-sentence">Records like your best day and longest session fill in as you save clips.</p>
            )}
         </section>
      </>
   );
}

function ClipCard({ clip, entry, rank, openClip }: { clip: Clip; entry: StatsSummary["watching"]["topClips"][number]; rank: number; openClip: OpenClip }) {
   const from = entry.replayPeak === null ? undefined : Math.max(0, entry.replayPeak - 2);
   const heat = Math.max(...entry.heat);
   const step = (value: number) => (10 - (value / heat) * 9).toFixed(2);
   return (
      <li style={{ "--index": rank } as CSSProperties}>
         <button
            className="stats-clip"
            onClick={() => openClip(clip, undefined, from === undefined ? undefined : { play: from })}
            data-tooltip={from === undefined ? "Play" : `Play from ${formatTime(from)}, the most replayed part`}
         >
            <span className="stats-clip-thumbnail">
               {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={22} aria-hidden="true" />}
               <span className="stats-clip-rank">{rank}</span>
               <Play size={22} className="stats-clip-play" aria-hidden="true" />
               {heat > 0 && (
                  <svg className="stats-clip-heat" viewBox={`0 0 ${entry.heat.length} 10`} preserveAspectRatio="none" aria-hidden="true">
                     <path
                        d={`M0 10 ${entry.heat.map((value, index) => `L${index} ${step(value)} L${index + 1} ${step(value)}`).join(" ")} L${entry.heat.length} 10Z`}
                     />
                  </svg>
               )}
            </span>
            <span className="stats-clip-text">
               <strong>{clip.name}</strong>
               <span>
                  {plural(entry.views, "view")}, {formatDuration(entry.watchSeconds)} watched
               </span>
            </span>
         </button>
      </li>
   );
}

/* Library */

function Library({
   summary,
   clips,
   categories,
   looks,
   openClip,
}: {
   summary: StatsSummary;
   clips: Clip[];
   categories: Category[];
   looks: GameLooks;
   openClip: OpenClip;
}) {
   const { library } = summary;
   const months = useMemo(() => libraryMonths(library.months), [library.months]);
   const games = library.applications.filter((entry) => looks.color(entry.name));
   const otherGames = library.applications.filter((entry) => !looks.color(entry.name));
   const gameSegments = [
      ...games.map((entry) => ({ key: entry.key, name: entry.name, value: entry.clips, color: looks.color(entry.name)! })),
      ...(otherGames.length
         ? [{ key: "other", name: plural(otherGames.length, "other game"), value: otherGames.reduce((sum, entry) => sum + entry.clips, 0), color: otherColor }]
         : []),
   ];
   const share = (count: number) => (library.clips ? count / library.clips : 0);
   return (
      <>
         <section className="stats-hero">
            <div className="stats-hero-total">
               <strong className="stats-hero-number">
                  <CountUp value={library.clips} />
               </strong>
               <span className="stats-hero-label">{library.clips === 1 ? "clip" : "clips"} in your library</span>
               {library.oldest !== null && <span className="stats-change">Oldest from {monthYear.format(library.oldest)}</span>}
            </div>
            <div className="stats-hero-chart">
               {months.length > 2 ? (
                  <BarChart
                     label="Clips per month"
                     values={months.map((entry) => entry.clips)}
                     names={months.map((entry) => entry.name)}
                     ticks={months.flatMap((entry, index) =>
                        months.length <= 12 || index === 0 || entry.date.getMonth() === 0
                           ? [{ index, label: entry.date.getMonth() === 0 || index === 0 ? String(entry.date.getFullYear()) : monthName.format(entry.date) }]
                           : []
                     )}
                     format={clipCount}
                  />
               ) : (
                  <div className="stats-blank">
                     <strong>A young library</strong>
                     <span>Clips per month shows once your clips span a few months.</span>
                  </div>
               )}
            </div>
         </section>
         <section className="stats-tiles" aria-label="Library totals">
            <Tile label="Size" value={formatSize(library.bytes)} detail={`About ${plural(Math.ceil(library.bytes / 1_474_560), "floppy disk")}`}>
               <span className="stats-tile-note">{library.clips ? `${formatSize(library.bytes / library.clips)} a clip on average` : ""}</span>
            </Tile>
            <Tile label="Length" value={formatDuration(library.seconds)} detail="Everything back to back">
               <span className="stats-tile-note">{library.clips ? `${formatDuration(library.seconds / library.clips)} a clip on average` : ""}</span>
            </Tile>
            <Tile
               label="Unwatched"
               value={library.unwatched.toLocaleString()}
               detail={library.unwatched ? "Clips you haven't opened" : "You've seen every clip"}
            >
               <Ring fraction={share(library.unwatched)} label={`${percent(share(library.unwatched))} unwatched`} />
            </Tile>
            <Tile label="Shareable" value={library.withShareables.toLocaleString()} detail="Clips with a shareable made">
               <Ring fraction={share(library.withShareables)} label={`${percent(share(library.withShareables))} of clips`} />
            </Tile>
         </section>
         <Tags clips={clips} categories={categories} openClip={openClip} />
         <section className="stats-section">
            <SectionHeading title="Games">{gameSegments.length > 1 && <span>{plural(library.applications.length, "game")}</span>}</SectionHeading>
            {gameSegments.length === 1 ? (
               <p className="stats-sentence">
                  {gameSegments[0]!.name === "Unknown" ? (
                     "None of these clips know their game yet."
                  ) : (
                     <>
                        Every clip is from <strong>{gameSegments[0]!.name}</strong>.
                     </>
                  )}
               </p>
            ) : (
               <>
                  <ShareBar segments={gameSegments} format={clipCount} />
                  <ul className="stats-legend">
                     {gameSegments.map((segment) => (
                        <li key={segment.key} style={{ "--color": segment.color } as CSSProperties}>
                           <span>{segment.name}</span>
                           <span className="stats-muted">{percent(share(segment.value))}</span>
                        </li>
                     ))}
                  </ul>
               </>
            )}
         </section>
      </>
   );
}

/** Every tag with its newest clips, biggest first. */
function Tags({ clips, categories, openClip }: { clips: Clip[]; categories: Category[]; openClip: OpenClip }) {
   const tags = useMemo(
      () =>
         categories
            .map((category) => ({ category, clips: clips.filter((clip) => clip.categories.includes(category.id)).sort((a, b) => b.createdAt - a.createdAt) }))
            .sort((a, b) => b.clips.length - a.clips.length),
      [clips, categories]
   );
   const untagged = clips.filter((clip) => clip.categories.length === 0).length;
   return (
      <section className="stats-section">
         <SectionHeading title="Tags">
            {tags.length > 0 && clips.length > 0 && <span>{untagged ? `${clipCount(untagged)} without a tag` : "Every clip has a tag"}</span>}
         </SectionHeading>
         {tags.length === 0 ? (
            <div className="stats-blank stats-blank-short">
               <strong>No tags yet</strong>
               <span>Tag clips in the library to group them. Each tag gets a card here.</span>
            </div>
         ) : (
            <div className="stats-tags">
               {tags.map(({ category, clips: tagged }, index) => (
                  <div key={category.id} className="stats-tag" style={{ "--color": category.color, "--index": index } as CSSProperties}>
                     <div className="stats-tag-head">
                        <strong data-tooltip={category.name} data-tooltip-overflow="">
                           {category.name}
                        </strong>
                        <span className="stats-muted">{clips.length ? `${percent(tagged.length / clips.length)} of clips` : ""}</span>
                     </div>
                     <span className="stats-tag-count">{clipCount(tagged.length)}</span>
                     <Meter fraction={clips.length ? tagged.length / clips.length : 0} />
                     {tagged.length > 0 ? (
                        <div className="stats-tag-clips">
                           {tagged.slice(0, tagged.length > 4 ? 3 : 4).map((clip) => (
                              <button key={clip.id} className="stats-tag-clip" onClick={() => openClip(clip)} data-tooltip={clip.name}>
                                 {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={16} aria-hidden="true" />}
                              </button>
                           ))}
                           {tagged.length > 4 && <span className="stats-tag-more">+{(tagged.length - 3).toLocaleString()}</span>}
                        </div>
                     ) : (
                        <span className="stats-tag-none">No clips tagged yet</span>
                     )}
                  </div>
               ))}
            </div>
         )}
      </section>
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

function Meter({ fraction }: { fraction: number }) {
   return <span className="stats-progress" style={{ "--fill": Math.min(1, fraction) } as CSSProperties} aria-hidden="true" />;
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
            week.push({ key, label: `${count ? clipCount(count) : "No clips"} on ${cellDate.format(date)}`, level: count ? Math.ceil((count / max) * 4) : 0 });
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
      </figure>
   );
}

/** The smallest round number at or above the maximum, so gridlines land on readable values. */
function niceCeiling(max: number) {
   if (max <= 4) return Math.max(1, Math.ceil(max));
   const power = 10 ** Math.floor(Math.log10(max));
   return ([1, 2, 2.5, 5, 10].find((step) => step * power >= max) ?? 10) * power;
}

function BarChart({
   label,
   values,
   names,
   ticks,
   format,
   average,
}: {
   label: string;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   format: (value: number) => string;
   /** Draws the mean per bar, named by this unit. */
   average?: string;
}) {
   const top = niceCeiling(Math.max(...values));
   const lines = top >= 2 && top % 2 === 0 ? [top, top / 2] : [top];
   const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
   const peak = values.indexOf(Math.max(...values));
   const showMean = average !== undefined && values.filter(Boolean).length > 1;
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>{label}</span>
            {showMean && (
               <span className="stats-bars-key">
                  <span className="stats-bars-dash" aria-hidden="true" />
                  {mean >= 10 ? Math.round(mean) : mean.toFixed(1)} a {average} on average
               </span>
            )}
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
                  // Keyed by position, so a range with as many bars glides to its new heights.
                  <span
                     key={index}
                     className="stats-bar"
                     data-tooltip={`${names[index]}: ${format(value)}`}
                     data-peak={(value > 0 && index === peak) || undefined}
                  >
                     <span style={{ "--fill": value / top, "--index": index } as CSSProperties} />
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

/** A monotone curve through the points, so it never swings past a neighbouring value or below zero. */
function smoothPath(points: Array<[number, number]>) {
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

function AreaChart({
   label,
   values,
   names,
   ticks,
   format,
}: {
   label: string;
   values: number[];
   names: string[];
   ticks: Array<{ index: number; label: string }>;
   format: (value: number) => string;
}) {
   const top = niceCeiling(Math.max(...values));
   const lines = top >= 2 && top % 2 === 0 ? [top, top / 2] : [top];
   const peak = values.indexOf(Math.max(...values));
   const points = values.map((value, index): [number, number] => [((index + 0.5) / values.length) * 100, 100 - (value / top) * 100]);
   const line = smoothPath(points);
   const area = `${line} L${points.at(-1)![0]} 100 L${points[0]![0]} 100Z`;
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>{label}</span>
            <span className="stats-bars-key">
               Best: {names[peak]}, {format(values[peak]!)}
            </span>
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
               role="img"
               aria-label={`${label}. ${values.map((value, index) => `${names[index]}: ${format(value)}`).join(", ")}`}
            >
               {lines.map((line) => (
                  <span key={line} className="stats-bars-grid" style={{ bottom: `${(line / top) * 100}%` }} aria-hidden="true" />
               ))}
               <svg className="stats-area-fill" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d={area} />
               </svg>
               <svg className="stats-area-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <path d={line} vectorEffect="non-scaling-stroke" />
               </svg>
               {values.map((value, index) => (
                  <span key={index} className="stats-area-point" data-tooltip={`${names[index]}: ${format(value)}`} data-peak={index === peak || undefined}>
                     <span style={{ bottom: `${(value / top) * 100}%` }} />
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
