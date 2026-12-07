import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import {
   Archive,
   CalendarDays,
   ChartNoAxesColumn,
   Clapperboard,
   Flame,
   Gamepad2,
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
   Timer,
   Trash2,
   Trophy,
   Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { ClipFate, StatsSummary } from "../../shared/stats-summary";
import { api, describeError } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { categoryColors } from "./category-color";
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
   { value: "year", label: "12 months", days: 365 },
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
const percent = (fraction: number) => (fraction > 0 && fraction < 0.005 ? "<1%" : `${Math.round(fraction * 100)}%`);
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
const minimums = { style: 5, rhythm: 8, fates: 5, records: 10 };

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
            setData({ range, summary, previous: both && complete ? both.saves.newClips - summary.saves.newClips : null });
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
   const quiet = summary && page !== "library" && !summary.saves.moments && !summary.capture.sessions && !summary.watching.views;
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
                        <Segmented compact label="Time range" value={range} values={ranges} onChange={setRange} />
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
                  <ChartTips key={page} className="stats-view" data-direction={direction}>
                     {quiet && <Quiet summary={summary} range={data.range} setRange={setRange} openLibrary={() => choosePage("library")} />}
                     {!quiet && page === "overview" && <Overview data={data} icons={state.applicationIcons} looks={looks} setRange={setRange} />}
                     {!quiet && page === "highlights" && <Highlights summary={summary} range={data.range} clips={state.clips} openClip={openClip} />}
                     {page === "library" && (
                        <Library
                           summary={summary}
                           clips={state.clips}
                           categories={state.categories}
                           icons={state.applicationIcons}
                           looks={looks}
                           openClip={openClip}
                        />
                     )}
                  </ChartTips>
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
   const months: Date[] = [];
   for (let date = new Date(first.getFullYear(), first.getMonth()); date <= end; date = new Date(date.getFullYear(), date.getMonth() + 1)) months.push(date);
   const ticks = new Map(monthTicks(months).map((tick) => [tick.index, tick.label]));
   return months.map((date, index) => ({
      start: date.getTime(),
      end: new Date(date.getFullYear(), date.getMonth() + 1).getTime(),
      name: monthYear.format(date),
      ...(ticks.has(index) ? { tick: ticks.get(index)! } : {}),
   }));
}

/** Every month for a year or less, else every quarter. January and the first month carry the year. */
function monthTicks(months: Date[]): Array<{ index: number; label: string }> {
   const every = months.length > 14 ? 3 : 1;
   return months.flatMap((date, index) => {
      // The first month's year would crowd a January right after it.
      const opensYear = index === 0 && months.slice(1, every === 1 ? 2 : 3).every((next) => next.getMonth() !== 0);
      if (date.getMonth() === 0 || opensYear) return [{ index, label: String(date.getFullYear()) }];
      return index > 0 && date.getMonth() % every === 0 ? [{ index, label: monthName.format(date) }] : [];
   });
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

/** A range with nothing in it at all says so once, instead of a page of zeros. */
function Quiet({ summary, range, setRange, openLibrary }: { summary: StatsSummary; range: Range; setRange: (range: Range) => void; openLibrary: () => void }) {
   const clips = summary.library.clips;
   return (
      <div className="stats-blank stats-quiet">
         <ChartNoAxesColumn size={30} aria-hidden="true" />
         <strong>{range === "all" ? "Nothing recorded yet" : `Nothing ${scopeText(range, summary.since)}`}</strong>
         <span>
            {range === "all"
               ? `AcroClip counts captures, saves and views from ${summary.since === null ? "now" : shortDate.format(summary.since)} on.`
               : "No captures, saves or views in this range."}
            {clips > 0 && ` The ${clipCount(clips)} already in your folder are on the Library page.`}
         </span>
         <div className="stats-quiet-actions">
            {range !== "all" && (
               <button className="stats-link" onClick={() => setRange("all")}>
                  Show all time
               </button>
            )}
            {clips > 0 && (
               <button className="stats-link" onClick={openLibrary}>
                  See your library
               </button>
            )}
         </div>
      </div>
   );
}

/* Overview */

function Overview({ data, icons, looks, setRange }: { data: Data; icons: Record<string, string>; looks: GameLooks; setRange: (range: Range) => void }) {
   const { summary, range, previous } = data;
   const buckets = useMemo(() => timeBuckets(range, summary.since), [range, summary.since]);
   const names = buckets.map((bucket) => bucket.name);
   const series = useMemo(
      () => ({
         clips: bucketSums(buckets, summary.days, (entry) => entry.clips),
         capture: bucketSums(buckets, summary.days, (entry) => entry.captureSeconds),
         saved: bucketSums(buckets, summary.days, (entry) => entry.savedSeconds),
         watch: bucketSums(buckets, summary.days, (entry) => entry.watchSeconds),
      }),
      [buckets, summary.days]
   );
   // Only days since the history began count, so a young history isn't measured against a whole year.
   const tracked = Math.max(1, Math.round((today().getTime() - new Date(summary.historyStart ?? Date.now()).setHours(0, 0, 0, 0)) / day) + 1);
   const days = Math.min(rangeDays(range) ?? tracked, tracked);
   const clips = summary.saves.newClips;
   const unit = range === "all" ? "month" : "day";
   const ticks = buckets.flatMap((bucket, index) => (bucket.tick ? [{ index, label: bucket.tick }] : []));
   const chart = !clips ? "blank" : range === "week" ? "dots" : range === "year" ? "heatmap" : range === "all" && buckets.length >= 3 ? "area" : "bars";
   return (
      <>
         <section className="stats-hero">
            <div className="stats-hero-total">
               <strong className="stats-hero-number">
                  <CountUp value={clips} />
               </strong>
               <span className="stats-hero-label">
                  {clips === 1 ? "clip" : "clips"} saved {scopeText(range, summary.since)}
                  {summary.saves.extensions > 0 && `, ${plural(summary.saves.extensions, "extended", "extended")} later`}
               </span>
               {previous !== null && <Change current={clips} previous={previous} against={previousText(range)} />}
               {days >= 3 && (
                  <span className="stats-hero-note">
                     Active on {summary.activeDays.toLocaleString()} of {plural(days, "day")} ({percent(Math.min(1, summary.activeDays / days))})
                     {summary.streaks.longest > 1 && <>, best streak {plural(summary.streaks.longest, "day")}</>}
                  </span>
               )}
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
               {chart === "area" && <AreaChart label="Clips per month" values={series.clips} names={names} ticks={ticks} format={clipCount} partial />}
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
               label="Footage kept"
               value={formatDuration(summary.saves.savedSeconds)}
               detail={
                  summary.capture.seconds >= 60 && summary.saves.savedSeconds
                     ? `${percent(Math.min(1, summary.saves.savedSeconds / summary.capture.seconds))} of what you captured`
                     : summary.saves.averageClipSeconds
                       ? `${formatDuration(summary.saves.averageClipSeconds)} a clip on average`
                       : "No clips yet"
               }
            >
               <Sparkline values={series.saved} names={names} format={formatDuration} />
            </Tile>
            <Tile label="Watched" value={formatDuration(summary.watching.seconds)} detail={plural(summary.watching.views, "view")}>
               <Sparkline values={series.watch} names={names} format={formatDuration} />
            </Tile>
         </section>
         <Fates summary={summary} range={range} />
         <Rhythm summary={summary} />
         <Playing summary={summary} icons={icons} looks={looks} />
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
   if (values.length < 2) return null;
   return (
      <div className="stats-spark">
         {values.map((value, index) => (
            <span key={index} data-tip={`${names[index]}: ${format(value)}`}>
               <span style={{ "--fill": value / max, "--index": index } as CSSProperties} />
            </span>
         ))}
      </div>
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
                     <strong>{saves ? `${clipCount(saves)} so far` : "No clips yet"}</strong>
                     <p>Your busiest time shows once you've saved {minimums.rhythm} in this range.</p>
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
                           data-tip={`${weekdayNames[weekday]} ${pad(hour)}:00: ${count ? clipCount(count) : "No clips"}`}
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
         {total < minimums.fates ? (
            <p className="stats-sentence">Once you've saved {minimums.fates} clips in this range, this shows how many you went on to watch, share or delete.</p>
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
                  {fates
                     .filter((fate) => summary.fates[fate.key] > 0)
                     .map((fate) => {
                        const value = summary.fates[fate.key];
                        return (
                           <li key={fate.key} style={{ "--color": fate.color } as CSSProperties}>
                              <span>{fate.label}</span>
                              <strong>{value.toLocaleString()}</strong>
                              <small>{percent(value / total)}</small>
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
      return { bucket, date, total: entry?.clips ?? 0, games };
   });
   const per = Math.max(1, Math.ceil(Math.max(...columns.map((column) => column.total)) / 12));
   const tallest = Math.max(1, ...columns.map((column) => column.games.reduce((sum, [, count]) => sum + Math.ceil(count / per), 0)));
   const weekTotals = new Map<string, number>();
   for (const column of columns) for (const [name, count] of column.games) weekTotals.set(name, (weekTotals.get(name) ?? 0) + count);
   const weekGames = [...weekTotals].sort((a, b) => b[1] - a[1]).map(([name]) => name);
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>Clips per day</span>
            <span className="stats-blocks-legend">
               {weekGames.slice(0, 4).map((name) => (
                  <span key={name} style={{ "--color": looks.color(name) ?? otherColor } as CSSProperties}>
                     {name}
                  </span>
               ))}
               {weekGames.length > 4 && <span style={{ "--color": otherColor } as CSSProperties}>{plural(weekGames.length - 4, "other")}</span>}
               {per > 1 && <span className="stats-blocks-per">A block is {per} clips</span>}
            </span>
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
                     data-tip={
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
                        <small>{shortDate.format(column.date)}</small>
                     </span>
                  </div>
               );
            })}
         </div>
      </figure>
   );
}

/** Games in the range by time played, which also keys the game colors in the week chart. */
function Playing({ summary, icons, looks }: { summary: StatsSummary; icons: Record<string, string>; looks: GameLooks }) {
   const rows = summary.applications
      .filter((entry) => entry.captureSeconds > 0 || entry.moments > 0)
      .sort((a, b) => b.captureSeconds - a.captureSeconds || b.moments - a.moments);
   if (!rows.length) return null;
   const longest = Math.max(1, rows[0]!.captureSeconds);
   return (
      <section className="stats-section">
         <SectionHeading title="What you've been playing">
            <span>{plural(rows.length, "game")}</span>
         </SectionHeading>
         <ol className="stats-playing">
            {rows.slice(0, 5).map((row, index) => (
               <li
                  key={row.key}
                  style={{ "--color": looks.color(row.name) ?? otherColor, "--fill": row.captureSeconds / longest, "--index": index } as CSSProperties}
               >
                  <span className="stats-playing-name">
                     <ApplicationIcon src={icons[looks.iconKey(row.name, row.key)]} size={20} />
                     <span data-tooltip={row.name} data-tooltip-overflow="">
                        {row.name}
                     </span>
                  </span>
                  <span className="stats-playing-bar" aria-hidden="true" />
                  <span className="stats-playing-figures">
                     <strong>{row.captureSeconds ? formatDuration(row.captureSeconds) : clipCount(row.moments)}</strong>
                     <small>
                        {row.captureSeconds ? clipCount(row.moments) : ""}
                        {row.captureSeconds >= 1800 && row.moments ? `, ${(row.moments / (row.captureSeconds / 3600)).toFixed(1)} an hour` : ""}
                     </small>
                  </span>
               </li>
            ))}
         </ol>
         {rows.length > 5 && <p className="stats-sentence stats-after">Plus {plural(rows.length - 5, "other game")}.</p>}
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
               data-tip={`${segment.name}: ${format(segment.value)}, ${percent(segment.value / total)}`}
            />
         ))}
      </div>
   );
}

/* Highlights */

const recordIcons: Record<string, LucideIcon> = { "best-day": Trophy, streak: Flame, session: Timer, worthy: Gamepad2 };
const clipTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** A name the app stamped with a date reads as the game and when; a name the user chose stays as it is. */
const clipTitle = (clip: Clip) => (/\d{4}-\d{2}-\d{2}/.test(clip.name) ? `${clip.source || "Clip"}, ${clipTime.format(clip.createdAt)}` : clip.name);

function Highlights({ summary, range, clips, openClip }: { summary: StatsSummary; range: Range; clips: Clip[]; openClip: OpenClip }) {
   const insights = useMemo(() => statsInsights(summary), [summary]);
   const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clipById.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   const bestDay = summary.records.bestDay?.date;
   const bestDayClips = bestDay ? clips.filter((clip) => dayKey(new Date(clip.createdAt)) === bestDay && clip.thumbnail).slice(0, 4) : [];
   const saves = summary.saves.newClips;
   return (
      <>
         <Style summary={summary} range={range} />
         <section className="stats-section">
            <SectionHeading title="Most watched" />
            {top.length > 0 ? (
               <>
                  <TopClip clip={top[0]!.clip} entry={top[0]!.entry} openClip={openClip} />
                  {top.length > 1 && (
                     <ol className="stats-backlog stats-runners">
                        {top.slice(1, 5).map(({ entry, clip }, index) => (
                           <li key={clip.id} style={{ "--index": index } as CSSProperties}>
                              <button className="stats-backlog-clip" onClick={() => openClip(clip, undefined, playFrom(entry))}>
                                 <span className="stats-ranking-thumb">
                                    {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={18} aria-hidden="true" />}
                                    <span className="stats-clip-rank">{index + 2}</span>
                                    <Play size={20} className="stats-clip-play" aria-hidden="true" />
                                 </span>
                                 <strong data-tooltip={clip.name}>{clipTitle(clip)}</strong>
                                 <small>{plural(entry.views, "view")}</small>
                              </button>
                           </li>
                        ))}
                     </ol>
                  )}
               </>
            ) : (
               <p className="stats-sentence">Clips you rewatch {scopeText(range, summary.since)} show up here, with the part you replay most.</p>
            )}
         </section>
         <section className="stats-section">
            <SectionHeading title="Records" />
            {saves < minimums.records ? (
               <Locked
                  title={`Records start at ${minimums.records} clips`}
                  detail={`${clipCount(saves)} ${scopeText(range, summary.since)} so far.`}
                  fraction={saves / minimums.records}
               />
            ) : insights.length === 0 ? (
               <p className="stats-sentence">No records stand out {scopeText(range, summary.since)} yet.</p>
            ) : (
               <div className="stats-spotlight" data-count={insights.length}>
                  {insights.map((insight, index) => {
                     const Icon = recordIcons[insight.id] ?? Sparkles;
                     return (
                        <div key={insight.id} className="stats-spot" style={{ "--index": index } as CSSProperties}>
                           <span className="stats-spot-icon" aria-hidden="true">
                              <Icon size={20} />
                           </span>
                           <span className="stats-spot-label">{insight.label}</span>
                           <strong data-tooltip={insight.value} data-tooltip-overflow="">
                              {insight.value}
                           </strong>
                           <small>{insight.detail}</small>
                           {insight.id === "streak" && (
                              <span className="stats-streak" aria-hidden="true">
                                 {Array.from({ length: Math.min(14, summary.streaks.longest) }, (_, day) => (
                                    <span key={day} style={{ "--index": day } as CSSProperties} />
                                 ))}
                              </span>
                           )}
                           {insight.id === "best-day" && bestDayClips.length > 0 && (
                              <span className="stats-spot-clips">
                                 {bestDayClips.map((clip) => (
                                    <button key={clip.id} onClick={() => openClip(clip)} data-tooltip={clipTitle(clip)}>
                                       <img src={clip.thumbnail} alt="" draggable={false} />
                                    </button>
                                 ))}
                              </span>
                           )}
                        </div>
                     );
                  })}
               </div>
            )}
         </section>
      </>
   );
}

function Locked({ title, detail, fraction }: { title: string; detail: string; fraction: number }) {
   return (
      <div className="stats-locked">
         <span className="stats-trait-icon" aria-hidden="true">
            <Lock size={18} />
         </span>
         <div>
            <strong>{title}</strong>
            <span>{detail}</span>
         </div>
         {fraction < 1 && <Meter fraction={fraction} />}
      </div>
   );
}

/** The strongest trait leads; the runners-up sit beside it. */
function Style({ summary, range }: { summary: StatsSummary; range: Range }) {
   const traits = useMemo(() => clipperTraits(summary).slice(0, 4), [summary]);
   const saves = summary.saves.moments;
   const missing = minimums.style - saves;
   const [main, ...rest] = traits;
   if (!main)
      return (
         <section className="stats-section">
            <SectionHeading title="Your style" />
            <Locked
               title={missing > 0 ? `Save ${missing} more ${missing === 1 ? "clip" : "clips"} to see your style` : "No clear style yet"}
               detail={
                  missing > 0
                     ? `${clipCount(saves)} of ${minimums.style} ${scopeText(range, summary.since)} so far.`
                     : "Your habits are nicely mixed. A longer range may show more."
               }
               fraction={missing > 0 ? saves / minimums.style : 1}
            />
         </section>
      );
   const MainIcon = traitIcons[main.id] ?? Sparkles;
   return (
      <section className="stats-style" data-single={rest.length === 0 || undefined}>
         <div className="stats-style-main">
            <span className="stats-style-badge" aria-hidden="true">
               <MainIcon size={36} strokeWidth={1.75} />
            </span>
            <div>
               <span className="stats-style-label">Your clipping style</span>
               <strong>{main.title}</strong>
               <p>{main.detail}</p>
            </div>
         </div>
         {rest.length > 0 && (
            <ul className="stats-style-more">
               {rest.map((trait, index) => {
                  const Icon = traitIcons[trait.id] ?? Sparkles;
                  return (
                     <li key={trait.id} style={{ "--index": index } as CSSProperties}>
                        <span className="stats-trait-icon" aria-hidden="true">
                           <Icon size={16} />
                        </span>
                        <div>
                           <strong>{trait.title}</strong>
                           <span>{trait.detail}</span>
                        </div>
                     </li>
                  );
               })}
            </ul>
         )}
      </section>
   );
}

type TopEntry = StatsSummary["watching"]["topClips"][number];
const playFrom = (entry: TopEntry) => (entry.replayPeak === null ? undefined : { play: Math.max(0, entry.replayPeak - 2) });

function TopClip({ clip, entry, openClip }: { clip: Clip; entry: TopEntry; openClip: OpenClip }) {
   const play = () => openClip(clip, undefined, playFrom(entry));
   return (
      <div className="stats-feature">
         <button className="stats-feature-thumb" onClick={play} aria-label={`Play ${clipTitle(clip)}`}>
            {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={28} aria-hidden="true" />}
            <span className="stats-clip-rank">1</span>
            <Play size={28} className="stats-clip-play" aria-hidden="true" />
         </button>
         <div className="stats-feature-text">
            <strong className="stats-feature-name" data-tooltip={clip.name}>
               {clipTitle(clip)}
            </strong>
            <dl className="stats-feature-figures">
               <div>
                  <dt>Views</dt>
                  <dd>{entry.views.toLocaleString()}</dd>
               </div>
               <div>
                  <dt>Watched</dt>
                  <dd>{formatDuration(entry.watchSeconds)}</dd>
               </div>
               <div>
                  <dt>Watched to the end</dt>
                  <dd>
                     {entry.completions.toLocaleString()} <small>of {entry.views.toLocaleString()}</small>
                  </dd>
               </div>
            </dl>
            {Math.max(...entry.heat) > 0 && clip.duration > 0 && <ReplayChart heat={entry.heat} duration={clip.duration} peak={entry.replayPeak} />}
            {entry.replayPeak !== null && (
               <Button className="stats-feature-play" onClick={play}>
                  <Play size={14} aria-hidden="true" />
                  Play the best part
               </Button>
            )}
         </div>
      </div>
   );
}

/** How often playback passed each stretch of the clip, with the most replayed moment marked. */
function ReplayChart({ heat, duration, peak }: { heat: number[]; duration: number; peak: number | null }) {
   const max = Math.max(...heat);
   const points = heat.map((value, index): [number, number] => [((index + 0.5) / heat.length) * 100, 100 - (value / max) * 88]);
   const line = smoothPath(points);
   const top = heat.indexOf(max);
   return (
      <figure className="stats-replay">
         <figcaption>
            <span>What you replay</span>
            {peak !== null && <span className="stats-muted">Most at {formatTime(peak)}</span>}
         </figcaption>
         <div className="stats-replay-plot">
            <svg className="stats-area-fill" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
               <path d={`${line} L${points.at(-1)![0]} 100 L${points[0]![0]} 100Z`} />
            </svg>
            <svg className="stats-area-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
               <path d={line} vectorEffect="non-scaling-stroke" />
            </svg>
            {peak !== null && <span className="stats-replay-peak" style={{ left: `${points[top]![0]}%` }} aria-hidden="true" />}
         </div>
         <div className="stats-replay-axis" aria-hidden="true">
            <span>0:00</span>
            <span>{formatTime(duration)}</span>
         </div>
      </figure>
   );
}

/* Library */

interface Shelf {
   key: string;
   name: string;
   clips: Clip[];
   seconds: number;
   cover: Clip | undefined;
}

/** The library's clips by game, biggest first, each with its newest clip as a cover. */
function gameShelves(clips: Clip[]): Shelf[] {
   const shelves = new Map<string, Shelf>();
   for (const clip of clips) {
      const key = clip.applicationId || `source:${clip.source || "Unknown"}`;
      const shelf = shelves.get(key) ?? { key, name: clip.source || clip.applicationId || "Unknown", clips: [], seconds: 0, cover: undefined };
      shelf.clips.push(clip);
      shelf.seconds += clip.duration;
      if (clip.thumbnail && (!shelf.cover || clip.createdAt > shelf.cover.createdAt)) shelf.cover = clip;
      shelves.set(key, shelf);
   }
   return [...shelves.values()].sort((a, b) => b.clips.length - a.clips.length || a.name.localeCompare(b.name));
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const age = (at: number) => {
   const days = Math.floor((Date.now() - at) / day);
   if (days < 30) return relative.format(-days, "day");
   if (days < 365) return relative.format(-Math.floor(days / 30), "month");
   return relative.format(-Math.floor(days / 365), "year");
};

function Library({
   summary,
   clips,
   categories,
   icons,
   looks,
   openClip,
}: {
   summary: StatsSummary;
   clips: Clip[];
   categories: Category[];
   icons: Record<string, string>;
   looks: GameLooks;
   openClip: OpenClip;
}) {
   const { library } = summary;
   const months = useMemo(() => libraryMonths(library.months), [library.months]);
   const growth = useMemo(() => {
      let total = library.clips - months.reduce((sum, entry) => sum + entry.clips, 0);
      return months.map((entry) => (total += entry.clips));
   }, [months, library.clips]);
   const shelves = useMemo(() => gameShelves(clips), [clips]);
   const unwatched = useMemo(() => clips.filter((clip) => !clip.watched).sort((a, b) => a.createdAt - b.createdAt), [clips]);
   return (
      <>
         <section className="stats-banner">
            <div className="stats-banner-text">
               <span className="stats-banner-label">Your library</span>
               <strong className="stats-hero-number">
                  <CountUp value={library.clips} />
               </strong>
               <span className="stats-hero-label">
                  {library.clips === 1 ? "clip" : "clips"}, {formatDuration(library.seconds)} of footage
               </span>
               <dl className="stats-facts">
                  <div>
                     <dt>On disk</dt>
                     <dd>{formatSize(library.bytes)}</dd>
                     <dd className="stats-muted">{plural(Math.ceil(library.bytes / 1_474_560), "floppy disk")}</dd>
                  </div>
                  {library.clips > 0 && (
                     <div>
                        <dt>Average clip</dt>
                        <dd>{formatDuration(library.seconds / library.clips)}</dd>
                        <dd className="stats-muted">{formatSize(library.bytes / library.clips)}</dd>
                     </div>
                  )}
                  {library.oldest !== null && (
                     <div>
                        <dt>Oldest clip</dt>
                        <dd>{monthYear.format(library.oldest)}</dd>
                        <dd className="stats-muted">{age(library.oldest)}</dd>
                     </div>
                  )}
               </dl>
            </div>
            <div className="stats-banner-chart">
               {months.length > 2 ? (
                  <AreaChart
                     label="How it grew"
                     values={growth}
                     names={months.map((entry) => entry.name)}
                     ticks={monthTicks(months.map((entry) => entry.date))}
                     format={(value) => `${clipCount(value)} total`}
                     note={`${plural(months.at(-1)!.clips, "clip")} added this month`}
                  />
               ) : (
                  <div className="stats-blank stats-blank-short">
                     <strong>A young library</strong>
                     <span>How it grew shows once your clips span a few months.</span>
                  </div>
               )}
            </div>
         </section>
         <GameShelves shelves={shelves} total={clips.length} icons={icons} looks={looks} />
         <TopTags clips={clips} categories={categories} />
         <section className="stats-section">
            <SectionHeading title="Not watched yet">
               {unwatched.length > 0 && <span>{percent(unwatched.length / Math.max(1, clips.length))} of your library</span>}
            </SectionHeading>
            {unwatched.length === 0 ? (
               <p className="stats-sentence">You've watched every clip in your library.</p>
            ) : (
               <>
                  <div className="stats-backlog">
                     {unwatched.slice(0, 5).map((clip, index) => (
                        <button key={clip.id} className="stats-backlog-clip" style={{ "--index": index } as CSSProperties} onClick={() => openClip(clip)}>
                           <span className="stats-ranking-thumb">
                              {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={18} aria-hidden="true" />}
                              <Play size={20} className="stats-clip-play" aria-hidden="true" />
                           </span>
                           <strong data-tooltip={clip.name}>{clipTitle(clip)}</strong>
                           <small>Saved {age(clip.createdAt)}</small>
                        </button>
                     ))}
                  </div>
                  {unwatched.length > 5 && <p className="stats-sentence stats-after">Oldest first. {clipCount(unwatched.length - 5)} more waiting.</p>}
               </>
            )}
         </section>
      </>
   );
}

function GameShelves({ shelves, total, icons, looks }: { shelves: Shelf[]; total: number; icons: Record<string, string>; looks: GameLooks }) {
   if (!shelves.length) return null;
   const shown = shelves.slice(0, 7);
   const rest = shelves.slice(7);
   const largest = shown[0]!.clips.length;
   return (
      <section className="stats-section">
         <SectionHeading title="Games">
            <span>{plural(shelves.length, "game")}</span>
         </SectionHeading>
         <div className="stats-shelves">
            {shown.map((shelf, index) => (
               <div key={shelf.key} className="stats-shelf" style={{ "--color": looks.color(shelf.name) ?? otherColor, "--index": index } as CSSProperties}>
                  {shelf.cover && <img src={shelf.cover.thumbnail} alt="" draggable={false} />}
                  <span className="stats-shelf-text">
                     <span className="stats-shelf-name">
                        <ApplicationIcon src={icons[shelf.key]} size={18} />
                        <span data-tooltip={shelf.name} data-tooltip-overflow="">
                           {shelf.name === "Unknown" ? "No game" : shelf.name}
                        </span>
                     </span>
                     <strong>{clipCount(shelf.clips.length)}</strong>
                     <small>
                        {percent(shelf.clips.length / total)} of your library, {formatDuration(shelf.seconds)}
                     </small>
                  </span>
                  <span className="stats-shelf-bar" style={{ "--fill": shelf.clips.length / largest } as CSSProperties} aria-hidden="true" />
               </div>
            ))}
         </div>
         {rest.length > 0 && (
            <p className="stats-sentence stats-after">
               Plus {plural(rest.length, "other game")} with {clipCount(rest.reduce((sum, shelf) => sum + shelf.clips.length, 0))}.
            </p>
         )}
      </section>
   );
}

function TopTags({ clips, categories }: { clips: Clip[]; categories: Category[] }) {
   const tags = useMemo(
      () =>
         categories
            .map((category) => ({ category, count: clips.filter((clip) => clip.categories.includes(category.id)).length }))
            .filter((tag) => tag.count > 0)
            .sort((a, b) => b.count - a.count),
      [clips, categories]
   );
   const untagged = clips.filter((clip) => clip.categories.length === 0).length;
   return (
      <section className="stats-section">
         <SectionHeading title="Top tags">
            {tags.length > 0 && <span>{untagged ? `${clipCount(untagged)} without a tag` : "Every clip has a tag"}</span>}
         </SectionHeading>
         {tags.length === 0 ? (
            <p className="stats-sentence">
               {categories.length ? "None of your clips have a tag yet." : "No tags yet. Tag clips in the library to group them, and your top tags show here."}
            </p>
         ) : (
            <ol className="stats-top-tags">
               {tags.slice(0, 8).map(({ category, count }, index) => {
                  const colors = categoryColors(category.color);
                  return (
                     <li key={category.id} style={{ "--color": colors.ink, "--tint": colors.tint, "--index": index } as CSSProperties}>
                        <CategoryMark category={category} size={16} />
                        <strong data-tooltip={category.name} data-tooltip-overflow="">
                           {category.name}
                        </strong>
                        <span data-tooltip={`${percent(count / Math.max(1, clips.length))} of your clips`}>{count.toLocaleString()}</span>
                     </li>
                  );
               })}
            </ol>
         )}
         {tags.length > 8 && <p className="stats-sentence stats-after">Plus {plural(tags.length - 8, "more tag")}.</p>}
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

/**
 * Chart marks name themselves in `data-tip`. Their tip shows at once and slides between marks,
 * unlike the app's tooltips, which wait so they don't flash while the pointer passes buttons.
 * A mark can point the tip at a child with `data-tip-anchor`, such as a bar inside its column.
 */
function ChartTips({ children, className, ...rest }: { children: ReactNode; className: string; "data-direction": string }) {
   const ref = useRef<HTMLDivElement>(null);
   const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
   const point = (event: PointerEvent) => {
      const mark = (event.target as Element).closest<HTMLElement>("[data-tip]");
      const box = ref.current?.getBoundingClientRect();
      if (!mark || !box) return setTip(null);
      const anchor = mark.querySelector<HTMLElement>("[data-tip-anchor]") ?? mark;
      const rect = anchor.getBoundingClientRect();
      setTip({ text: mark.dataset["tip"]!, x: rect.left + rect.width / 2 - box.left, y: rect.top - box.top });
   };
   return (
      <div ref={ref} className={className} {...rest} onPointerOver={point} onPointerLeave={() => setTip(null)}>
         {children}
         {tip && (
            <span className="stats-tip" style={{ left: tip.x, top: tip.y }} role="tooltip">
               {tip.text}
            </span>
         )}
      </div>
   );
}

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
                           data-tip={cell.label}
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
   const highest = Math.max(...values);
   const peak = values.filter((value) => value === highest).length === 1 ? values.indexOf(highest) : -1;
   const showMean = average !== undefined && values.filter(Boolean).length > 1 && mean >= 0.5;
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
                  <span key={index} className="stats-bar" data-tip={`${names[index]}: ${format(value)}`} data-peak={(value > 0 && index === peak) || undefined}>
                     <span data-tip-anchor="" style={{ "--fill": value / top, "--index": index } as CSSProperties} />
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
   note,
   partial = false,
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
}) {
   const top = niceCeiling(Math.max(...values));
   const lines = top >= 2 && top % 2 === 0 ? [top, top / 2] : [top];
   const peak = values.indexOf(Math.max(...values));
   const [hovered, setHovered] = useState<number | null>(null);
   const shown = hovered ?? peak;
   const points = values.map((value, index): [number, number] => [((index + 0.5) / values.length) * 100, 100 - (value / top) * 100]);
   const line = smoothPath(points);
   const area = `${line} L${points.at(-1)![0]} 100 L${points[0]![0]} 100Z`;
   const open = partial && points.length > 2;
   const tip = (index: number) => `${names[index]}${open && index === values.length - 1 ? " so far" : ""}: ${format(values[index]!)}`;
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>{label}</span>
            <span className="stats-bars-key">{note ?? `Best: ${names[peak]}, ${format(values[peak]!)}`}</span>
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
               onPointerLeave={() => setHovered(null)}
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
                  <path d={open ? smoothPath(points.slice(0, -1)) : line} vectorEffect="non-scaling-stroke" />
                  {open && <path className="stats-area-open" d={smoothPath(points.slice(-2))} vectorEffect="non-scaling-stroke" />}
               </svg>
               {/* One cursor that glides from point to point, rather than a dot per point. */}
               <span className="stats-area-guide" style={{ left: `${points[shown]![0]}%` }} data-active={hovered !== null || undefined} aria-hidden="true" />
               <span className="stats-area-cursor" style={{ left: `${points[shown]![0]}%`, bottom: `${100 - points[shown]![1]}%` }} aria-hidden="true" />
               {values.map((value, index) => (
                  <span key={index} className="stats-area-point" data-tip={tip(index)} onPointerEnter={() => setHovered(index)}>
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
