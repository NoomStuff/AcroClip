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
import type { StatsSummary } from "../../shared/stats-summary";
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
               {!empty && (
                  <div className="stats-nav">
                     <Tabs value={page} onChange={choosePage} />
                     <div className="stats-range">
                        {page === "library" ? (
                           <span>Your library as it is now</span>
                        ) : (
                           <Segmented label="Time range" value={range} values={ranges} onChange={setRange} />
                        )}
                     </div>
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
                     {page === "library" && <Library summary={summary} categories={state.categories} looks={looks} />}
                  </div>
               )}
            </div>
         </div>
      </div>
   );
}

function Tabs({ value, onChange }: { value: Page; onChange: (page: Page) => void }) {
   return (
      <div className="stats-tabs" role="tablist" aria-label="Stats pages">
         {pages.map((item) => (
            <button key={item.value} role="tab" aria-selected={value === item.value} onClick={() => onChange(item.value)}>
               {item.label}
            </button>
         ))}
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
         watch: bucketSums(buckets, summary.days, (entry) => entry.watchSeconds),
         shared: bucketSums(buckets, summary.days, (entry) => entry.shareables + entry.copies),
      }),
      [buckets, summary.days]
   );
   const days = rangeDays(range) ?? Math.max(1, Math.round((Date.now() - (summary.since ?? Date.now())) / day) + 1);
   const shared = summary.sharing.copies.clipboard + summary.sharing.copies.drag + summary.sharing.shareables;
   const unit = range === "all" ? "month" : "day";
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
            <div className="stats-hero-chart">
               {summary.saves.moments === 0 ? (
                  <div className="stats-blank">
                     <strong>No clips {scopeText(range, summary.since)}</strong>
                     {range !== "all" && (
                        <button className="stats-link" onClick={() => setRange("all")}>
                           Show all time
                        </button>
                     )}
                  </div>
               ) : range === "year" ? (
                  <Heatmap days={summary.days} />
               ) : (
                  <BarChart
                     label={`Clips per ${unit}`}
                     values={series.clips}
                     names={names}
                     ticks={buckets.flatMap((bucket, index) => (bucket.tick ? [{ index, label: bucket.tick }] : []))}
                     format={clipCount}
                     average={unit}
                  />
               )}
            </div>
         </section>
         <section className="stats-tiles" aria-label="Totals">
            <Tile label="Captured" value={formatDuration(summary.capture.seconds)} detail={plural(summary.capture.sessions, "session")}>
               <Sparkline values={series.capture} names={names} format={formatDuration} />
            </Tile>
            <Tile label="Watched" value={formatDuration(summary.watching.seconds)} detail={plural(summary.watching.views, "view")}>
               <Sparkline values={series.watch} names={names} format={formatDuration} />
            </Tile>
            <Tile label="Shared" value={shared.toLocaleString()} detail={`${plural(summary.sharing.shareables, "shareable")} made`}>
               <Sparkline values={series.shared} names={names} format={(value) => value.toLocaleString()} />
            </Tile>
            <Tile
               label="Active days"
               value={summary.activeDays.toLocaleString()}
               detail={summary.streaks.longest > 1 ? `Best streak ${plural(summary.streaks.longest, "day")}` : `Of ${days.toLocaleString()}`}
            >
               <Ring fraction={Math.min(1, summary.activeDays / days)} label={`${percent(Math.min(1, summary.activeDays / days))} of days`} />
            </Tile>
         </section>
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
                           {count > 0 && <span style={{ "--size": Math.sqrt(count / max), "--index": hour + row } as CSSProperties} />}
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

function ShareBar({ segments, format }: { segments: Array<{ key: string; name: string; value: number; color: string }>; format: (value: number) => string }) {
   const total = segments.reduce((sum, segment) => sum + segment.value, 0);
   return (
      <div className="stats-share" role="img" aria-label={segments.map((segment) => `${segment.name}: ${format(segment.value)}`).join(", ")}>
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

function Library({ summary, categories, looks }: { summary: StatsSummary; categories: Category[]; looks: GameLooks }) {
   const { library } = summary;
   const months = useMemo(() => libraryMonths(library.months), [library.months]);
   const tagNames = new Map(categories.map((category) => [category.id, category.name]));
   const shade = (index: number) => `color-mix(in srgb, var(--accent) ${Math.max(20, 100 - index * 24)}%, var(--raised))`;
   const games = library.applications.filter((entry) => looks.color(entry.name));
   const otherGames = library.applications.filter((entry) => !looks.color(entry.name));
   const breakdowns = [
      {
         title: "Games",
         segments: [
            ...games.map((entry) => ({ key: entry.key, name: entry.name, value: entry.clips, color: looks.color(entry.name)! })),
            ...(otherGames.length
               ? [
                    {
                       key: "other",
                       name: plural(otherGames.length, "other game"),
                       value: otherGames.reduce((sum, entry) => sum + entry.clips, 0),
                       color: otherColor,
                    },
                 ]
               : []),
         ],
         single: (name: string) => (name === "Unknown" ? "None of these clips know their game yet." : `Every clip is from ${name}.`),
      },
      {
         title: "Resolution",
         segments: library.resolutions.map((entry, index) => ({
            key: String(entry.height),
            name: `${entry.height}p`,
            value: entry.clips,
            color: shade(index),
         })),
         single: (name: string) => `Every clip is ${name}.`,
      },
      {
         title: "Frame rate",
         segments: library.frameRates.map((entry, index) => ({ key: String(entry.fps), name: `${entry.fps} fps`, value: entry.clips, color: shade(index) })),
         single: (name: string) => `Every clip runs at ${name}.`,
      },
      {
         title: "Folders",
         segments: library.folders
            .slice(0, 5)
            .map((entry, index) => ({ key: entry.folder, name: entry.folder || "Collection folder", value: entry.clips, color: shade(index) })),
         single: (name: string) => `Every clip is in ${name === "Collection folder" ? "the collection folder" : name}.`,
      },
   ].filter((breakdown) => breakdown.segments.length > 0);
   const tags = library.tags.flatMap((entry) => (tagNames.has(entry.id) ? [{ id: entry.id, name: tagNames.get(entry.id)!, clips: entry.clips }] : []));
   const tagMax = Math.max(1, ...tags.map((tag) => tag.clips));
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
               <Ring
                  fraction={library.clips ? library.unwatched / library.clips : 0}
                  label={library.clips ? `${percent(library.unwatched / library.clips)} unwatched` : "No clips"}
               />
            </Tile>
            <Tile label="Tagged" value={library.tagged.toLocaleString()} detail={library.clips ? `${percent(library.tagged / library.clips)} of clips` : ""}>
               <Ring
                  fraction={library.clips ? library.tagged / library.clips : 0}
                  label={library.clips ? `${percent(library.tagged / library.clips)} tagged` : "No clips"}
               />
            </Tile>
         </section>
         <section className="stats-section">
            <SectionHeading title="What's in it" />
            <div className="stats-breakdowns">
               {breakdowns.map((breakdown) => (
                  <div key={breakdown.title} className="stats-breakdown">
                     <h3>{breakdown.title}</h3>
                     {breakdown.segments.length === 1 ? (
                        <p className="stats-sentence">{breakdown.single(breakdown.segments[0]!.name)}</p>
                     ) : (
                        <>
                           <ShareBar segments={breakdown.segments} format={clipCount} />
                           <ul className="stats-legend">
                              {breakdown.segments.map((segment) => (
                                 <li key={segment.key} style={{ "--color": segment.color } as CSSProperties}>
                                    <span>{segment.name}</span>
                                    <span className="stats-muted">{percent(segment.value / library.clips)}</span>
                                 </li>
                              ))}
                           </ul>
                        </>
                     )}
                  </div>
               ))}
               <div className="stats-breakdown">
                  <h3>Tags</h3>
                  {tags.length ? (
                     <ul className="stats-tag-bars">
                        {tags.slice(0, 6).map((tag, index) => (
                           <li key={tag.id} style={{ "--fill": tag.clips / tagMax, "--index": index } as CSSProperties}>
                              <span>{tag.name}</span>
                              <span className="stats-muted">{tag.clips.toLocaleString()}</span>
                              <span className="stats-meter" aria-hidden="true" />
                           </li>
                        ))}
                     </ul>
                  ) : (
                     <p className="stats-sentence">No tags yet. Tag clips in the library to group them.</p>
                  )}
               </div>
            </div>
         </section>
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
