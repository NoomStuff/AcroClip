import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import {
   Archive,
   ArrowUpRight,
   BookOpen,
   CalendarCheck,
   Compass,
   Eye,
   Hourglass,
   Tags,
   Timer,
   CalendarDays,
   Check,
   ChartNoAxesColumn,
   Clapperboard,
   Crown,
   Gem,
   Heart,
   Monitor,
   Moon,
   Play,
   Repeat,
   Send,
   Sparkles,
   Sunrise,
   Trash2,
   Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { ClipFate, StatsSummary } from "../../shared/stats-summary";
import { isGameLabel, normalizeApplicationLabel } from "../../shared/application-label";
import { api, describeError } from "./desktop";
import { applicationKeys } from "./library-index";
import { useApplicationColors } from "./useApplicationColors";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { categoryColors } from "./category-color";
import { Button, Empty, Segmented } from "./ui";
import { formatDuration, formatSize, formatTime } from "./format";
import { clipperTraits, statsInsights, type Trait } from "./stats-insights";
import { hexHue, toneNames, tones, type Tone } from "../../shared/palette";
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
   if (range === "year") return yearStart().getTime();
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
const dayDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const shortMonth = (date: Date) => monthName.format(date).replace(/^Sept$/, "Sep");
const monthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
/** Validated for the dark surface: neighbours stay apart for color-blind readers. Games past it fold into Other. */
const gamePalette = (["blue", "mint", "gold", "coral", "pink", "red"] as const).map((tone) => tones[tone]);
const otherColor = "#57545e";
const desktopColor = tones.lavender;
const isDesktop = (name: string) => gameName(name) === "desktop";
/** The tag colors, so the page isn't one accent throughout. */
const toneOrder = toneNames;
const traitLooks: Record<string, { icon: LucideIcon; tone: Tone }> = {
   night: { icon: Moon, tone: "lavender" },
   morning: { icon: Sunrise, tone: "gold" },
   weekend: { icon: CalendarDays, tone: "coral" },
   trigger: { icon: Zap, tone: "gold" },
   picky: { icon: Gem, tone: "mint" },
   rewatcher: { icon: Repeat, tone: "pink" },
   loyal: { icon: Heart, tone: "coral" },
   archivist: { icon: Archive, tone: "blue" },
   tidy: { icon: Trash2, tone: "coral" },
   sharer: { icon: Send, tone: "mint" },
   marathon: { icon: Hourglass, tone: "blue" },
   storyteller: { icon: BookOpen, tone: "lavender" },
   snappy: { icon: Timer, tone: "gold" },
   explorer: { icon: Compass, tone: "mint" },
   organizer: { icon: Tags, tone: "pink" },
   regular: { icon: CalendarCheck, tone: "blue" },
   completionist: { icon: Eye, tone: "lavender" },
};
const traitLook = (id: string) => traitLooks[id] ?? { icon: Sparkles, tone: "lavender" as Tone };
const recordTones: Record<string, Tone> = { "best-day": "gold", streak: "coral", session: "blue", month: "mint" };
const recordOrder = ["best-day", "streak", "session", "month", "worthy"];
/** Record cards on four columns, the first one large: spans per card for each count. */
const recordSpans: Record<number, Array<[number, number]>> = {
   1: [[4, 1]],
   2: [
      [2, 1],
      [2, 1],
   ],
   3: [
      [2, 2],
      [2, 1],
      [2, 1],
   ],
   4: [
      [2, 2],
      [1, 1],
      [1, 1],
      [2, 1],
   ],
   5: [
      [2, 2],
      [1, 1],
      [1, 1],
      [1, 1],
      [1, 1],
   ],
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
}

export function Stats({
   state,
   visible,
   openClip,
   openLibrary,
}: {
   state: StatsState;
   visible: boolean;
   openClip: OpenClip;
   /** Shows the library with a filter, such as `source:<game>`. */
   openLibrary: (filter: string) => void;
}) {
   const [page, setPage] = useState<Page>("overview");
   const [direction, setDirection] = useState<"forward" | "back">("forward");
   const [range, setRange] = useState<Range>("all");
   const [data, setData] = useState<Data | null>(null);
   const [error, setError] = useState("");
   // A range with no clips in it has nothing to show, so it isn't offered.
   const newest = useMemo(() => state.clips.reduce((latest, clip) => Math.max(latest, clip.createdAt), 0), [state.clips]);
   const offered = ranges.filter((option) => option.days === undefined || newest >= today().getTime() - (option.days - 1) * day);
   const active: Range = offered.some((option) => option.value === range) ? range : "all";
   // Highlights are records, which only mean something across the whole history.
   const shown: Range = page === "highlights" ? "all" : active;
   // Thumbnails and jobs replace the clip list often; the summary only changes when clips come, go or get watched.
   const clipsKey = useMemo(() => `${state.clips.length}:${newest}:${state.clips.filter((clip) => clip.watched).length}`, [state.clips, newest]);
   useEffect(() => {
      if (!visible) return;
      let current = true;
      const range = shown;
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
   }, [visible, shown, clipsKey]);

   // Opening the page shows it as it is; only switching pages or ranges animates.
   const [still, setStill] = useState(true);
   const [wasVisible, setWasVisible] = useState(visible);
   // A clip opened from the backlog is just watched once you're back, until you leave Stats for anything else.
   const [opened, setOpened] = useState<string | null>(null);
   const [backlog, setBacklog] = useState<Backlog>({ justWatched: null, viewed: [] });
   if (visible !== wasVisible) {
      setWasVisible(visible);
      if (visible) setStill(true);
      if (visible && opened) {
         setBacklog({ justWatched: opened, viewed: [opened, ...backlog.viewed.filter((id) => id !== opened)] });
         setOpened(null);
      } else if (!visible && !opened && backlog.justWatched) setBacklog({ ...backlog, justWatched: null });
   }
   const openBacklogClip = (clip: Clip) => {
      setOpened(clip.id);
      openClip(clip);
   };
   const choosePage = (next: Page) => {
      const index = (value: Page) => pages.findIndex((item) => item.value === value);
      setDirection(index(next) > index(page) ? "forward" : "back");
      setStill(false);
      setPage(next);
   };
   const chooseRange = (next: Range) => {
      setStill(false);
      setRange(next);
   };
   const summary = data?.summary;
   const quiet = summary && page !== "library" && !summary.saves.moments && !summary.capture.sessions && !summary.watching.views;
   const sampled = useApplicationColors(state.applicationIcons, visible);
   const looks = useMemo(() => gameLooks(summary, sampled), [summary, sampled]);
   const gameFilters = useMemo(() => {
      const keys = applicationKeys(state.clips);
      const filters = new Map<string, string>();
      for (const clip of state.clips) {
         const key = keys.get(clip.id);
         if (key) filters.set(gameName(normalizeApplicationLabel(clip.source)), `source:${key}`);
      }
      return filters;
   }, [state.clips]);
   const openGame = (name: string) => {
      const filter = gameFilters.get(gameName(normalizeApplicationLabel(name)));
      return filter ? () => openLibrary(filter) : undefined;
   };
   return (
      <div className="stats-page" data-still={still || undefined}>
         <div className="stats-scroll">
            <header className="stats-heading">
               <h1>Stats</h1>
               <Segmented label="Page" value={page} values={pages} onChange={choosePage} />
               <div
                  className="stats-range"
                  data-hidden={page !== "overview" || offered.length < 2 || undefined}
                  inert={page !== "overview" || offered.length < 2}
               >
                  <Segmented compact label="Time range" value={active} values={offered} onChange={chooseRange} />
               </div>
            </header>
            <div className="stats-body" data-loading={(page !== "library" && data?.range !== shown) || undefined}>
               {error && !summary && <Empty icon={<ChartNoAxesColumn size={38} />} title="Stats couldn't load" detail={error} />}
               {summary && data && (
                  <ChartTips key={page} className="stats-view" data-direction={direction}>
                     {quiet && <Quiet summary={summary} range={data.range} setRange={chooseRange} openLibrary={() => choosePage("library")} />}
                     {!quiet && page === "overview" && (
                        <Overview data={data} icons={state.applicationIcons} looks={looks} setRange={chooseRange} openGame={openGame} />
                     )}
                     {!quiet && page === "highlights" && (
                        <Highlights summary={summary} clips={state.clips} icons={state.applicationIcons} looks={looks} openClip={openClip} />
                     )}
                     {page === "library" && (
                        <Library
                           summary={summary}
                           clips={state.clips}
                           categories={state.categories}
                           icons={state.applicationIcons}
                           looks={looks}
                           openClip={openBacklogClip}
                           openGame={openGame}
                           backlog={backlog}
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

const hueOf = (color: string) => Number(/^hsl\((\d+)/.exec(color)?.[1] ?? NaN);

/** Hues closer than this read as the same color in a legend. */
const HUE_GAP = 24;
/** How far an icon's hue may move to clear another game's before it counts as a different color. */
const nudges = [0, ...[4, 8, 12, 16, 20, 24, 28, 32].flatMap((step) => [step, -step])];
const hueDistance = (a: number, b: number) => {
   const difference = Math.abs(a - b) % 360;
   return Math.min(difference, 360 - difference);
};

/**
 * Colors follow the game, ranked by the whole library, so a range change never repaints one. A game takes its icon's
 * color, nudged a little when an earlier game holds a close hue. An icon without a clear color, or one that would have
 * to move too far, takes a free tone instead. Desktop's lavender is held back from games.
 */
function gameLooks(summary: StatsSummary | undefined, sampled: Record<string, string>): GameLooks {
   const colors = new Map<string, string>();
   const keys = new Map<string, string>();
   const hues: number[] = [hexHue(desktopColor)];
   const free = (hue: number) => !hues.some((other) => hueDistance(other, hue) < HUE_GAP);
   const paint = (name: string, key: string) => {
      if (colors.has(gameName(name)) || colors.size >= gamePalette.length) return;
      const icon = sampled[key];
      const hue = icon ? hueOf(icon) : NaN;
      const nudged = Number.isNaN(hue) ? undefined : nudges.map((step) => (hue + step + 360) % 360).find(free);
      if (icon && nudged !== undefined) {
         hues.push(nudged);
         colors.set(gameName(name), icon.replace(/^hsl\(\d+/, `hsl(${nudged}`));
         return;
      }
      const taken = new Set(colors.values());
      const tone = gamePalette.find((color) => !taken.has(color) && free(hexHue(color))) ?? gamePalette.find((color) => !taken.has(color)) ?? otherColor;
      hues.push(hexHue(tone));
      colors.set(gameName(name), tone);
   };
   for (const entry of summary?.library.applications ?? []) {
      keys.set(gameName(entry.name), entry.key);
      paint(entry.name, entry.key);
   }
   for (const entry of summary?.applications ?? []) paint(entry.name, keys.get(gameName(entry.name)) ?? entry.key);
   return { color: (name) => (isDesktop(name) ? desktopColor : colors.get(gameName(name))), iconKey: (name, key) => keys.get(gameName(name)) ?? key };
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

/* Time buckets: days for a week or month, weeks for a year, months for all time */

interface Bucket {
   start: number;
   end: number;
   name: string;
   tick?: string;
}

/** All time is always a line: days for a young history, weeks up to half a year, months beyond. */
const DAILY_UP_TO = 60;
const WEEKLY_UP_TO = 26;

/** The 12 month heatmap runs in whole weeks, from the Monday 52 weeks before this week's. */
function yearStart() {
   const end = today();
   return addDays(end, -((end.getDay() + 6) % 7) - 52 * 7);
}

function timeBuckets(view: Range, since: number | null): Bucket[] {
   const end = today();
   if (view === "week" || view === "month") {
      const length = view === "week" ? 7 : 30;
      return Array.from({ length }, (_, index) => {
         const date = addDays(end, index - length + 1);
         const tick = view === "week" ? weekdayNames[date.getDay()] : index % 7 === 0 ? shortDate.format(date) : undefined;
         return { start: date.getTime(), end: addDays(date, 1).getTime(), name: dayDate.format(date), ...(tick ? { tick } : {}) };
      });
   }
   if (view === "year") {
      const first = yearStart();
      return Array.from({ length: 53 }, (_, index) => {
         const date = addDays(first, index * 7);
         return { start: date.getTime(), end: addDays(date, 7).getTime(), name: `Week of ${shortDate.format(date)}` };
      });
   }
   const first = since === null ? end : new Date(since);
   const firstDay = new Date(first.getFullYear(), first.getMonth(), first.getDate());
   const historyDays = Math.round((end.getTime() - firstDay.getTime()) / day) + 1;
   if (historyDays <= DAILY_UP_TO) {
      const length = Math.max(7, historyDays);
      return Array.from({ length }, (_, index) => {
         const date = addDays(end, index - length + 1);
         return {
            start: date.getTime(),
            end: addDays(date, 1).getTime(),
            name: dayDate.format(date),
            ...(index % 7 === 0 ? { tick: shortDate.format(date) } : {}),
         };
      });
   }
   const firstWeek = addDays(new Date(first.getFullYear(), first.getMonth(), first.getDate()), -((first.getDay() + 6) % 7));
   const weeks = Math.floor((end.getTime() - firstWeek.getTime()) / (7 * day)) + 1;
   if (weeks <= WEEKLY_UP_TO)
      return Array.from({ length: weeks }, (_, index) => {
         const date = addDays(firstWeek, index * 7);
         const month = addDays(date, 6).getDate() <= 7 || index === 0;
         return {
            start: date.getTime(),
            end: addDays(date, 7).getTime(),
            name: `Week of ${shortDate.format(date)}`,
            ...(month ? { tick: shortMonth(addDays(date, 6)) } : {}),
         };
      });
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

/** Every month for a year or less, else every quarter. January carries the year instead of its name. */
function monthTicks(months: Date[]): Array<{ index: number; label: string }> {
   const every = months.length > 14 ? 3 : 1;
   return months.flatMap((date, index) => {
      if (date.getMonth() === 0) return [{ index, label: String(date.getFullYear()) }];
      return date.getMonth() % every === 0 ? [{ index, label: shortMonth(date) }] : [];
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
            {range === "all" && `AcroClip counts captures, saves and views from ${summary.since === null ? "now" : shortDate.format(summary.since)} on.`}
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

type OpenGame = (name: string) => (() => void) | undefined;

function Overview({
   data,
   icons,
   looks,
   setRange,
   openGame,
}: {
   data: Data;
   icons: Record<string, string>;
   looks: GameLooks;
   setRange: (range: Range) => void;
   openGame: OpenGame;
}) {
   const { summary, range } = data;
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
   const ticks = buckets.flatMap((bucket, index) => (bucket.tick ? [{ index, label: bucket.tick }] : []));
   const byGame = useMemo(() => gameStacks(buckets, summary.days, looks), [buckets, summary.days, looks]);
   const chart = !clips ? "blank" : range === "week" ? "dots" : range === "year" ? "heatmap" : range === "all" ? "area" : "bars";
   const bucketDays = buckets[0] ? (buckets[0].end - buckets[0].start) / day : 1;
   const lineUnit = bucketDays > 8 ? "month" : bucketDays > 1.5 ? "week" : "day";
   return (
      <>
         <section className="stats-hero">
            <div className="stats-hero-total">
               <strong className="stats-hero-number">
                  <CountUp value={clips} />
               </strong>
               <span className="stats-hero-label">
                  {clips === 1 ? "clip" : "clips"} saved {scopeText(range, summary.since)}
               </span>
               {days >= 3 && (
                  <span className="stats-hero-note">
                     Active on {Math.min(days, summary.activeDays).toLocaleString()} of {plural(days, "day")}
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
               {chart === "area" && (
                  <AreaChart label={`Clips per ${lineUnit}`} values={series.clips} names={names} ticks={ticks} format={clipCount} partial rest="peak" soften />
               )}
               {chart === "bars" && (
                  <BarChart
                     label="Clips per day"
                     values={series.clips}
                     names={names}
                     ticks={ticks}
                     format={clipCount}
                     average={{ unit: "day", over: days }}
                     stacks={byGame.stacks}
                     legend={<GameLegend games={byGame.games} looks={looks} />}
                  />
               )}
            </div>
         </section>
         <section className="stats-tiles" aria-label="Totals">
            <Tile label="Captured" tone="blue" value={formatDuration(summary.capture.seconds)} detail={plural(summary.capture.sessions, "session")}>
               <Sparkline values={series.capture} names={names} format={formatDuration} />
            </Tile>
            <Tile
               label="Footage kept"
               tone="mint"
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
            <Tile label="Watched" tone="gold" value={formatDuration(summary.watching.seconds)} detail={plural(summary.watching.views, "view")}>
               <Sparkline values={series.watch} names={names} format={formatDuration} />
            </Tile>
         </section>
         <Fates summary={summary} />
         <Rhythm summary={summary} />
         <Playing summary={summary} icons={icons} looks={looks} openGame={openGame} />
      </>
   );
}

/** Clips per bucket split by game: the range's top four in their colors, the rest as one. */
function gameStacks(buckets: Bucket[], days: StatsSummary["days"], looks: GameLooks) {
   const totals = new Map<string, number>();
   let desktop = false;
   for (const entry of days)
      for (const [name, count] of Object.entries(entry.games)) {
         if (isDesktop(name)) desktop = true;
         else if (isGameLabel(name)) totals.set(name, (totals.get(name) ?? 0) + count);
      }
   const ranked = [...totals].sort((a, b) => b[1] - a[1]).map(([name]) => name);
   // Only games with a color of their own get named; the rest share the gray.
   const named = [...ranked.filter((name) => looks.color(name)).slice(0, 4), ...(desktop ? ["Desktop"] : [])];
   const stacks = buckets.map(() => new Map<string, number>());
   for (const entry of days) {
      const [year, month, date] = entry.date.split("-").map(Number) as [number, number, number];
      const at = new Date(year, month - 1, date).getTime();
      const stack = stacks[buckets.findIndex((bucket) => at >= bucket.start && at < bucket.end)];
      if (!stack) continue;
      for (const [name, count] of Object.entries(entry.games)) {
         const key = named.includes(name) ? name : "";
         stack.set(key, (stack.get(key) ?? 0) + count);
      }
   }
   return {
      games: { named, others: ranked.length - named.length + (desktop ? 1 : 0), rest: stacks.some((stack) => stack.has("")) },
      stacks: stacks.map((stack) =>
         [...named, ""].flatMap((name) =>
            stack.get(name) ? [{ key: name || "other", value: stack.get(name)!, color: (name && looks.color(name)) || otherColor }] : []
         )
      ),
   };
}

function GameLegend({ games, looks, children }: { games: { named: string[]; others: number; rest: boolean }; looks: GameLooks; children?: ReactNode }) {
   return (
      <span className="stats-blocks-legend">
         {games.named.map((name) => (
            <span key={name} style={{ "--color": looks.color(name) ?? otherColor } as CSSProperties}>
               {name}
            </span>
         ))}
         {games.rest && <span style={{ "--color": otherColor } as CSSProperties}>{games.others > 0 ? plural(games.others, "other") : "Other"}</span>}
         {children}
      </span>
   );
}

function Tile({ label, value, detail, tone, children }: { label: string; value: string; detail: string; tone: Tone; children: ReactNode }) {
   return (
      <div className="stats-tile" data-tone={tone}>
         <div className="stats-tile-text">
            <span>{label}</span>
            <strong>{value}</strong>
            <small>{detail}</small>
         </div>
         <div className="stats-tile-visual">{children}</div>
      </div>
   );
}

const sparkHeight = 40;

function Sparkline({ values, names, format }: { values: number[]; names: string[]; format: (value: number) => string }) {
   const max = Math.max(...values);
   if (!max) return <span className="stats-tile-none">None yet</span>;
   if (values.length < 2) return null;
   return (
      <div className="stats-spark">
         {values.map((value, index) => (
            <span key={index} data-tip={`${names[index]} · ${format(value)}`}>
               {/* Whole pixels, so every bar sits on the same baseline. */}
               <span style={{ height: Math.max(2, Math.round((value / max) * sparkHeight)) }} />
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
      if (!count) return null;
      // The crown sits on the busiest hour of that stretch, the first one on a tie, so it lands where the words point.
      const hours = summary.week[Number(weekday)]!;
      const crown = hours.reduce((best, value, hour) => (dayPart(hour) === part && value > (hours[best] ?? 0) ? hour : best), -1);
      return { day: weekdayLong[Number(weekday)]!, part: part!, count, weekday: Number(weekday), hour: crown };
   }, [summary.week]);
   if (sparse || !peak) return null;
   return (
      <section className="stats-section">
         <SectionHeading title="When you clip" />
         <div className="stats-rhythm" data-tone="red">
            <div className="stats-punch" role="img" aria-label="Clips saved by weekday and hour">
               {weekdayOrder.map((weekday, row) => (
                  <div key={weekday} className="stats-punch-row">
                     <span className="stats-punch-day">{weekdayNames[weekday]}</span>
                     {summary.week[weekday]!.map((count, hour) => (
                        <span
                           key={hour}
                           className="stats-punch-cell"
                           data-tip={count ? `${weekdayNames[weekday]} ${pad(hour)}:00 · ${clipCount(count)}` : undefined}
                        >
                           {peak.weekday === weekday && peak.hour === hour ? (
                              <Crown size={22} strokeWidth={1.5} className="stats-punch-crown" aria-label="Your busiest hour" />
                           ) : (
                              <span style={{ "--size": Math.sqrt(count / max), "--on": count ? 1 : 0, "--index": hour + row } as CSSProperties} />
                           )}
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
            <div className="stats-rhythm-text">
               <span>You clip most on</span>
               <strong>
                  {peak.day}
                  <br />
                  {peak.part}
               </strong>
               <p>{clipCount(peak.count)}</p>
            </div>
         </div>
      </section>
   );
}

const fates: Array<{ key: ClipFate; label: string; color: string }> = [
   { key: "shared", label: "Shared", color: "var(--accent)" },
   { key: "edited", label: "Trimmed or extended", color: "color-mix(in srgb, var(--accent) 70%, var(--raised))" },
   { key: "watched", label: "Watched", color: "color-mix(in srgb, var(--accent) 45%, var(--raised))" },
   { key: "untouched", label: "Not watched yet", color: "color-mix(in srgb, var(--muted) 30%, var(--raised))" },
   { key: "deleted", label: "Deleted", color: "repeating-linear-gradient(135deg, var(--raised) 0 3px, transparent 3px 6px)" },
];

/** Each clip saved in the range, by the furthest it got. */
function Fates({ summary }: { summary: StatsSummary }) {
   const total = fates.reduce((sum, fate) => sum + summary.fates[fate.key], 0);
   // A sliver under one percent reads as noise next to the rest.
   const shown = fates.filter((fate) => summary.fates[fate.key] / Math.max(1, total) >= 0.01);
   if (total < minimums.fates) return null;
   return (
      <section className="stats-section">
         <SectionHeading title="Where your clips went" />
         <>
            <ShareBar
               className="stats-fates-bar"
               segments={shown.map((fate) => ({ key: fate.key, name: fate.label, value: summary.fates[fate.key], color: fate.color }))}
               format={clipCount}
            />
            <ul className="stats-fates" style={{ "--count": shown.length } as CSSProperties}>
               {shown.map((fate) => {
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
   const weekGames = [...weekTotals]
      .filter(([name]) => isGameLabel(name) && looks.color(name))
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name)
      .slice(0, 4);
   if (weekTotals.has("Desktop")) weekGames.push("Desktop");
   return (
      <figure className="stats-bars">
         <figcaption>
            <span>Clips per day</span>
            <GameLegend
               games={{
                  named: weekGames,
                  others: [...weekTotals.keys()].filter((name) => isGameLabel(name) || isDesktop(name)).length - weekGames.length,
                  rest: weekTotals.size > weekGames.length,
               }}
               looks={looks}
            >
               {per > 1 && <span className="stats-blocks-per">A block is {per} clips</span>}
            </GameLegend>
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
                        column.games.length
                           ? column.games
                                .slice(0, 2)
                                .map(([name, count]) => `${name} ${count.toLocaleString()}`)
                                .join(" · ") + (column.games.length > 2 ? ` · ${plural(column.games.length - 2, "other")}` : "")
                           : undefined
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

/**
 * A game's row or card that opens the library filtered to that game. An arrow slides in on hover to say so.
 * Without a library filter for the game, it stays a plain block.
 */
function GameLink({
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

/** Games in the range by time played, which also keys the game colors in the week chart. */
function Playing({ summary, icons, looks, openGame }: { summary: StatsSummary; icons: Record<string, string>; looks: GameLooks; openGame: OpenGame }) {
   const games = summary.applications.filter((entry) => entry.moments > 0);
   const screens = summary.screens.filter((entry) => entry.moments > 0);
   // One monitor is just the desktop; several are told apart by their screen.
   const screenName = (name: string) => (screens.length > 1 && name !== "Desktop" ? `Desktop (${name})` : "Desktop");
   const rows = [...games, ...screens].sort((a, b) => b.captureSeconds - a.captureSeconds || b.moments - a.moments);
   if (!rows.length) return null;
   const longest = Math.max(1, rows[0]!.captureSeconds);
   return (
      <section className="stats-section">
         <SectionHeading title="What you've been capturing">{games.length > 0 && <span>{plural(games.length, "game")}</span>}</SectionHeading>
         <ol className="stats-playing">
            {rows.slice(0, 5).map((row, index) => {
               const name = row.screen ? screenName(row.name) : row.name;
               return (
                  <GameLink
                     as="li"
                     key={row.key}
                     open={row.screen ? undefined : openGame(row.name)}
                     label={`Show ${name} in the library`}
                     style={
                        {
                           "--color": row.screen ? desktopColor : (looks.color(row.name) ?? otherColor),
                           "--fill": row.captureSeconds / longest,
                           "--index": index,
                        } as CSSProperties
                     }
                  >
                     <span className="stats-playing-name">
                        {row.screen ? (
                           <span className="application-icon" aria-hidden="true">
                              <Monitor size={20} />
                           </span>
                        ) : (
                           <ApplicationIcon src={icons[looks.iconKey(row.name, row.key)]} size={20} />
                        )}
                        <span data-tooltip={name} data-tooltip-overflow="">
                           {name}
                        </span>
                     </span>
                     <span className="stats-playing-bar" aria-hidden="true" />
                     <span className="stats-playing-figures">
                        <strong>{row.captureSeconds ? formatDuration(row.captureSeconds) : clipCount(row.moments)}</strong>
                        {row.captureSeconds > 0 && <small>{clipCount(row.moments)}</small>}
                     </span>
                  </GameLink>
               );
            })}
         </ol>
         {rows.length > 5 && <p className="stats-sentence stats-after">Plus {rows.length - 5} more.</p>}
      </section>
   );
}

/** One bar split into shares. Its legend sits beside it, so the segments need no tips of their own. */
function ShareBar({
   segments,
   format,
   className = "",
}: {
   segments: Array<{ key: string; name: string; value: number; color: string }>;
   format: (value: number) => string;
   className?: string;
}) {
   return (
      <div className={`stats-share ${className}`} role="img" aria-label={segments.map((segment) => `${segment.name}: ${format(segment.value)}`).join(", ")}>
         {segments.map((segment) => (
            <span key={segment.key} style={{ flexGrow: segment.value, background: segment.color }} />
         ))}
      </div>
   );
}

/* Highlights */

const clipTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
/** A name the app stamped with a date reads as the game and when; a name the user chose stays as it is. */
const clipTitle = (clip: Clip) => (/\d{4}-\d{2}-\d{2}/.test(clip.name) ? `${clip.source || "Clip"}, ${clipTime.format(clip.createdAt)}` : clip.name);

/** A clip's thumbnail as the library shows it, with its length, and a play mark on hover. */
function ClipThumb({ clip }: { clip: Clip }) {
   return (
      <span className="stats-thumb">
         {clip.thumbnail ? <img src={clip.thumbnail} alt="" draggable={false} /> : <Clapperboard size={22} aria-hidden="true" />}
         {clip.duration > 0 && <span className="duration">{formatTime(clip.duration)}</span>}
         <Play size={22} className="stats-clip-play" aria-hidden="true" />
      </span>
   );
}

function Highlights({
   summary,
   clips,
   icons,
   looks,
   openClip,
}: {
   summary: StatsSummary;
   clips: Clip[];
   icons: Record<string, string>;
   looks: GameLooks;
   openClip: OpenClip;
}) {
   const records = useMemo(() => statsInsights(summary).sort((a, b) => recordOrder.indexOf(a.id) - recordOrder.indexOf(b.id)), [summary]);
   const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clipById.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   const runners = top.slice(1, 5).filter(({ entry }) => entry.views >= 2);
   const traits = useMemo(() => clipperTraits(summary).slice(0, 4), [summary]);
   const showRecords = summary.saves.newClips >= minimums.records && records.length > 0;
   if (!traits.length && !top.length && !showRecords)
      return (
         <div className="stats-blank stats-quiet">
            <ChartNoAxesColumn size={30} aria-hidden="true" />
            <strong>Nothing to highlight yet</strong>
            <span>Your clipping style, most watched clips and records show up here as you save and watch more.</span>
         </div>
      );
   return (
      <>
         <Style traits={traits} />
         {top.length > 0 && (
            <section className="stats-section">
               <SectionHeading title="Most watched" />
               <>
                  <TopClip clip={top[0]!.clip} entry={top[0]!.entry} openClip={openClip} />
                  {/* A short or thin list of runners-up reads as noise, so it shows only when it's full. */}
                  {runners.length === 4 && (
                     <ol className="stats-clips stats-runners">
                        {runners.map(({ entry, clip }, index) => (
                           <li key={clip.id} style={{ "--index": index } as CSSProperties}>
                              <button className="stats-clip" onClick={() => openClip(clip, undefined, playFrom(entry))}>
                                 <ClipThumb clip={clip} />
                                 <strong data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
                                    {clipTitle(clip)}
                                 </strong>
                                 <small>
                                    #{index + 2} · {plural(entry.views, "view")}
                                 </small>
                              </button>
                           </li>
                        ))}
                     </ol>
                  )}
               </>
            </section>
         )}
         {showRecords && (
            <section className="stats-section">
               <SectionHeading title="Records" />
               <div className="stats-spotlight">
                  {records.map((insight, index) => {
                     const [columns, rows] = recordSpans[records.length]?.[index] ?? [1, 1];
                     const week = insight.id === "best-day" && rows > 1 ? bestWeek(summary.days, summary.records.bestDay!.date) : null;
                     const gameColor = insight.game ? looks.color(insight.value) : undefined;
                     return (
                        <div
                           key={insight.id}
                           className="stats-spot"
                           data-tone={recordTones[insight.id]}
                           data-game={insight.game ? "" : undefined}
                           data-big={rows > 1 || undefined}
                           style={
                              {
                                 gridColumn: `span ${columns}`,
                                 gridRow: `span ${rows}`,
                                 "--index": index,
                                 ...(gameColor ? { "--accent": gameColor } : {}),
                              } as CSSProperties
                           }
                        >
                           <span className="stats-spot-label">{insight.label}</span>
                           <strong data-tooltip={insight.value} data-tooltip-overflow="">
                              {insight.game && <ApplicationIcon src={icons[looks.iconKey(insight.value, insight.game)]} size={24} />}
                              <span>{insight.value}</span>
                           </strong>
                           {insight.detail && <small>{insight.detail}</small>}
                           {insight.usual && (
                              <span className="stats-spot-usual">
                                 {week ? (
                                    <span className="stats-spot-week" aria-hidden="true">
                                       {week.map((entry, day) => (
                                          <span
                                             key={entry.date}
                                             data-best={entry.best || undefined}
                                             style={{ "--fill": entry.fill, "--index": day } as CSSProperties}
                                          >
                                             <span />
                                             <small>{entry.label}</small>
                                          </span>
                                       ))}
                                    </span>
                                 ) : insight.id === "streak" ? (
                                    <span className="stats-streak" aria-hidden="true">
                                       {Array.from({ length: Math.min(14, summary.streaks.longest) }, (_, day) => (
                                          <span
                                             key={day}
                                             data-on={day < Math.round(insight.usual!.fraction * Math.min(14, summary.streaks.longest)) || undefined}
                                             style={{ "--index": day } as CSSProperties}
                                          />
                                       ))}
                                    </span>
                                 ) : (
                                    <span className="stats-versus" style={{ "--fill": insight.usual.fraction } as CSSProperties} aria-hidden="true" />
                                 )}
                                 <small>{insight.usual.text}</small>
                              </span>
                           )}
                        </div>
                     );
                  })}
               </div>
            </section>
         )}
      </>
   );
}

/** The week around the best day, so the record stands next to the days beside it. */
function bestWeek(days: StatsSummary["days"], best: string) {
   const counts = new Map(days.map((entry) => [entry.date, entry.moments]));
   const [year, month, date] = best.split("-").map(Number) as [number, number, number];
   const week = Array.from({ length: 7 }, (_, index) => {
      const day = new Date(year, month - 1, date + index - 3);
      return { date: dayKey(day), label: weekdayNames[day.getDay()]!.slice(0, 2), count: counts.get(dayKey(day)) ?? 0 };
   });
   const max = Math.max(1, ...week.map((entry) => entry.count));
   return week.map((entry) => ({ ...entry, fill: entry.count / max, best: entry.date === best }));
}

/** The strongest trait leads; the runners-up sit beside it. */
function Style({ traits }: { traits: Trait[] }) {
   const [main, ...rest] = traits;
   if (!main) return null;
   // Each trait keeps its own color unless one shown before it already took that color.
   const tones = traits.reduce<Tone[]>((taken, trait) => {
      const wanted = traitLook(trait.id).tone;
      return [...taken, taken.includes(wanted) ? toneOrder.find((tone) => !taken.includes(tone))! : wanted];
   }, []);
   const look = { ...traitLook(main.id), tone: tones[0]! };
   return (
      <section className="stats-style">
         <div className="stats-style-main" data-tone={look.tone}>
            <look.icon className="stats-style-mark" size={88} strokeWidth={1.25} aria-hidden="true" />
            <span className="stats-style-label">Your clipping style</span>
            <strong>{main.title}</strong>
            <p>{main.detail}</p>
         </div>
         {rest.length > 0 && (
            <ul className="stats-style-more" style={{ "--count": rest.length } as CSSProperties}>
               {rest.map((trait, index) => {
                  const { icon: Icon } = traitLook(trait.id);
                  const tone = tones[index + 1];
                  return (
                     <li key={trait.id} data-tone={tone} style={{ "--index": index } as CSSProperties}>
                        <Icon size={18} aria-hidden="true" />
                        <strong>{trait.title}</strong>
                        <span>{trait.detail}</span>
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
         <button className="stats-clip" onClick={play} aria-label={`Play ${clipTitle(clip)}`}>
            <ClipThumb clip={clip} />
         </button>
         <div className="stats-feature-text">
            <div>
               <strong className="stats-feature-name" data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
                  {clipTitle(clip)}
               </strong>
               <span className="stats-feature-meta">
                  {plural(entry.views, "view")} · {formatDuration(entry.watchSeconds)} watched
               </span>
            </div>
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
      <figure className="stats-replay" data-tone="pink">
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
      if (!isGameLabel(clip.source)) continue;
      const key = clip.applicationId || `source:${clip.source}`;
      const shelf = shelves.get(key) ?? { key, name: clip.source, clips: [], seconds: 0, cover: undefined };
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
   openGame,
   backlog,
}: {
   summary: StatsSummary;
   clips: Clip[];
   categories: Category[];
   icons: Record<string, string>;
   looks: GameLooks;
   openClip: (clip: Clip) => void;
   openGame: OpenGame;
   backlog: Backlog;
}) {
   const { library } = summary;
   const months = useMemo(() => libraryMonths(library.months), [library.months]);
   const growth = useMemo(() => {
      let total = library.clips - months.reduce((sum, entry) => sum + entry.clips, 0);
      return months.map((entry) => (total += entry.clips));
   }, [months, library.clips]);
   const installed = useMemo(() => installMarker(months, summary.installedAt), [months, summary.installedAt]);
   const shelves = useMemo(() => gameShelves(clips), [clips]);
   const unwatched = useMemo(() => clips.filter((clip) => !clip.watched).length, [clips]);
   const waiting = useMemo(() => backlogClips(clips, backlog), [clips, backlog]);
   return (
      <>
         <section className="stats-banner" data-single={months.length > 2 ? undefined : ""}>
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
                  </div>
                  {library.clips > 0 && (
                     <div>
                        <dt>Average clip</dt>
                        <dd>{formatDuration(library.seconds / library.clips)}</dd>
                     </div>
                  )}
               </dl>
            </div>
            {months.length > 2 && (
               <div className="stats-banner-chart">
                  <AreaChart
                     label="How it grew"
                     values={growth}
                     names={months.map((entry) => entry.name)}
                     ticks={monthTicks(months.map((entry) => entry.date))}
                     format={(value) => `${clipCount(value)} total`}
                     {...(installed ? { marker: installed } : {})}
                     {...(months.at(-1)!.clips ? { note: `${plural(months.at(-1)!.clips, "clip")} added this month` } : {})}
                  />
               </div>
            )}
         </section>
         <GameShelves shelves={shelves} total={clips.length} icons={icons} looks={looks} openGame={openGame} />
         <TopTags clips={clips} categories={categories} icons={icons} looks={looks} />
         {waiting.length >= backlogSize && (
            <section className="stats-section">
               <SectionHeading title="Not watched yet">
                  {unwatched > 0 && (
                     <span>
                        {clipCount(unwatched)} · {percent(unwatched / clips.length)} of your library
                     </span>
                  )}
               </SectionHeading>
               <div className="stats-clips stats-backlog">
                  {waiting.map((clip, index) => {
                     const just = clip.id === backlog.justWatched;
                     return (
                        <button
                           key={clip.id}
                           className="stats-clip"
                           data-watched={clip.watched || undefined}
                           style={{ "--index": index } as CSSProperties}
                           onClick={() => openClip(clip)}
                        >
                           <ClipThumb clip={clip} />
                           <strong data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
                              {clipTitle(clip)}
                           </strong>
                           {clip.watched ? (
                              <small className="stats-clip-status">
                                 {just ? <Eye size={13} /> : <Check size={13} />}
                                 {just ? "Just watched" : "Viewed"}
                              </small>
                           ) : (
                              <small>Saved {age(clip.createdAt)}</small>
                           )}
                        </button>
                     );
                  })}
               </div>
            </section>
         )}
      </>
   );
}

/** Clips opened from the backlog this session: the one just watched, and every one watched before it, newest first. */
interface Backlog {
   justWatched: string | null;
   viewed: string[];
}

const backlogSize = 5;

/**
 * The oldest unwatched clips. The clip just watched keeps its place, and when too few unwatched clips
 * are left, clips watched from here earlier fill the gaps, so watching through the list never empties it.
 */
function backlogClips(clips: Clip[], { justWatched, viewed }: Backlog): Clip[] {
   const byId = new Map(clips.map((clip) => [clip.id, clip]));
   const oldest = (a: Clip, b: Clip) => a.createdAt - b.createdAt;
   const shown = clips.filter((clip) => !clip.watched || clip.id === justWatched).sort(oldest);
   if (justWatched && byId.get(justWatched)?.watched) {
      const at = shown.findIndex((clip) => clip.id === justWatched);
      if (at >= backlogSize) shown.splice(at, 1);
   }
   const picked = shown.slice(0, backlogSize);
   for (const id of viewed) {
      if (picked.length >= backlogSize) break;
      const clip = byId.get(id);
      if (clip?.watched && !picked.includes(clip)) picked.push(clip);
   }
   return picked.sort(oldest);
}

interface Tile {
   shelf: Shelf | null;
   columns: number;
   rows: number;
}

/**
 * Games on a five by two grid. A game that dominates, or a small library, gets a bigger cover, and a
 * close second gets a wide one, so someone who mostly plays one game sees that at a glance. Rows
 * that aren't full stretch their covers, and the last cell counts the games that don't fit.
 */
function shelfTiles(shelves: Shelf[], total: number): { tiles: Tile[]; hidden: Shelf[] } {
   const [first, second] = shelves;
   if (!first) return { tiles: [], hidden: [] };
   if (!second) return { tiles: [{ shelf: first, columns: 5, rows: 1 }], hidden: [] };
   const lead = first.clips.length / total;
   const dominant = lead >= 0.5 || total < 20;
   const width = dominant ? 3 : 2;
   const tall = dominant || lead >= 0.3 || first.clips.length >= second.clips.length * 2;
   const closeSecond = second.clips.length >= first.clips.length * 0.6 || second.clips.length / total >= 0.2;
   const capacities = tall ? [5 - width, 5 - width] : [3, 5];
   const rows: Tile[][] = [[], []];
   const others = shelves.slice(1);
   let next = 0;
   for (const [row, capacity] of capacities.entries()) {
      let used = 0;
      while (next < others.length) {
         const wide = next === 0 && closeSecond && capacity - used >= 2 ? 2 : 1;
         if (used + wide > capacity) break;
         rows[row]!.push({ shelf: others[next]!, columns: wide, rows: 1 });
         used += wide;
         next++;
      }
   }
   let hidden = others.slice(next);
   if (hidden.length) {
      const last = rows[1]!;
      const free = () => capacities[1]! - last.reduce((sum, tile) => sum + tile.columns, 0);
      while (free() < 1) {
         const dropped = last.pop()!;
         if (dropped.columns > 1 && free() + dropped.columns > 1) {
            last.push({ ...dropped, columns: dropped.columns - 1 });
         } else hidden = [dropped.shelf!, ...hidden];
      }
      last.push({ shelf: null, columns: free(), rows: 1 });
   }
   const filled = rows.filter((row) => row.length);
   for (const [index, row] of filled.entries()) {
      const capacity = capacities[index]!;
      for (let spare = capacity - row.reduce((sum, tile) => sum + tile.columns, 0), at = 0; spare > 0; spare--, at = (at + 1) % row.length) row[at]!.columns++;
      if (tall && filled.length === 1) for (const tile of row) tile.rows = 2;
   }
   return { tiles: [{ shelf: first, columns: width, rows: tall ? 2 : 1 }, ...filled.flat()], hidden };
}

function GameShelves({
   shelves,
   total,
   icons,
   looks,
   openGame,
}: {
   shelves: Shelf[];
   total: number;
   icons: Record<string, string>;
   looks: GameLooks;
   openGame: OpenGame;
}) {
   const { tiles, hidden } = useMemo(() => shelfTiles(shelves, total), [shelves, total]);
   if (!tiles.length) return null;
   const largest = shelves[0]!.clips.length;
   return (
      <section className="stats-section">
         <SectionHeading title="Games">
            <span>{plural(shelves.length, "game")}</span>
         </SectionHeading>
         <div className="stats-shelves">
            {tiles.map(({ shelf, columns, rows }, index) => {
               const area = { gridColumn: `span ${columns}`, gridRow: `span ${rows}`, "--index": index } as CSSProperties;
               if (!shelf)
                  return (
                     <div key="more" className="stats-shelf stats-shelf-more" style={area}>
                        <span className="stats-shelf-text">
                           <strong>{hidden.length} more</strong>
                           <small>{clipCount(hidden.reduce((sum, entry) => sum + entry.clips.length, 0))}</small>
                        </span>
                     </div>
                  );
               const big = columns * rows >= 4;
               return (
                  <GameLink
                     as="div"
                     key={shelf.key}
                     open={openGame(shelf.name)}
                     label={`Show ${shelf.name} in the library`}
                     className="stats-shelf"
                     big={big}
                     style={{ ...area, "--color": looks.color(shelf.name) ?? otherColor } as CSSProperties}
                  >
                     {shelf.cover && <img src={shelf.cover.thumbnail} alt="" draggable={false} />}
                     <span className="stats-shelf-text">
                        <span className="stats-shelf-name">
                           <ApplicationIcon src={icons[shelf.key]} size={big ? 22 : 18} />
                           <span data-tooltip={shelf.name} data-tooltip-overflow="">
                              {shelf.name}
                           </span>
                        </span>
                        <strong>{clipCount(shelf.clips.length)}</strong>
                        {big && <small>{percent(shelf.clips.length / total)} of your library</small>}
                     </span>
                     <span className="stats-shelf-bar" style={{ "--fill": shelf.clips.length / largest } as CSSProperties} aria-hidden="true" />
                  </GameLink>
               );
            })}
         </div>
      </section>
   );
}

/** Tags by size, each with the game most of its clips come from: what you tag, and where it happens. */
function TopTags({ clips, categories, icons, looks }: { clips: Clip[]; categories: Category[]; icons: Record<string, string>; looks: GameLooks }) {
   const tags = useMemo(
      () =>
         categories
            .map((category) => {
               const tagged = clips.filter((clip) => clip.categories.includes(category.id));
               const games = new Map<string, { name: string; key: string; count: number }>();
               for (const clip of tagged) {
                  if (!isGameLabel(clip.source)) continue;
                  const key = clip.applicationId || `source:${clip.source}`;
                  const game = games.get(key) ?? { name: clip.source, key, count: 0 };
                  game.count++;
                  games.set(key, game);
               }
               const byCount = [...games.values()].sort((a, b) => b.count - a.count);
               return { category, count: tagged.length, games: byCount };
            })
            .filter((tag) => tag.count > 0)
            .sort((a, b) => b.count - a.count),
      [clips, categories]
   );
   const largest = tags[0]?.count ?? 1;
   // A ranking of one or two tags says nothing the library doesn't.
   if (tags.length < 3) return null;
   // Three always show; past that a tag earns a row by being at least a quarter the size of the top one.
   const shown = tags.filter((tag, index) => index < 3 || tag.count >= largest * 0.25).slice(0, 6);
   return (
      <section className="stats-section">
         <SectionHeading title="Top tags" />
         <ol className="stats-top-tags">
            {shown.map(({ category, count, games }, index) => {
               const colors = categoryColors(category.color);
               return (
                  <li key={category.id} style={{ "--color": colors.ink, "--tint": colors.tint, "--fill": count / largest, "--index": index } as CSSProperties}>
                     <span className="stats-top-tag-name">
                        <CategoryMark category={category} size={16} />
                        <strong data-tooltip={category.name} data-tooltip-overflow="">
                           {category.name}
                        </strong>
                     </span>
                     <span className="stats-top-tag-bar" data-tip={`${percent(count / clips.length)} of your library`} aria-hidden="true">
                        <span data-tip-anchor="" />
                     </span>
                     <strong className="stats-top-tag-count">{count.toLocaleString()}</strong>
                     <TagGames games={games} total={count} icons={icons} looks={looks} />
                  </li>
               );
            })}
         </ol>
         {tags.length > shown.length && <p className="stats-sentence stats-after">Plus {plural(tags.length - shown.length, "more tag")}.</p>}
      </section>
   );
}

type TagGame = { name: string; key: string; count: number };

/** Where a tag's clips come from in a few words: "Valorant", "Mostly Valorant", "Minecraft & Roblox", "TABS, Osu! & 3 more". */
function tagGamesText(games: TagGame[], total: number) {
   const [first, second, third] = games;
   if (!first) return "";
   if (first.count === total) return first.name;
   if (!second || first.count / total >= 0.6) return `Mostly ${first.name}`;
   if (!third) return `${first.name} & ${second.name}`;
   if (games.length === 3 && first.name.length + second.name.length + third.name.length <= 24) return `${first.name}, ${second.name} & ${third.name}`;
   const named = second.count / total >= 0.25 && first.name.length + second.name.length <= 17 ? [first, second] : [first];
   return `${named.map((game) => game.name).join(", ")} & ${games.length - named.length} more`;
}

function TagGames({ games, total, icons, looks }: { games: TagGame[]; total: number; icons: Record<string, string>; looks: GameLooks }) {
   const text = tagGamesText(games, total);
   const mostly = games.length > 1 && games[0]!.count / total >= 0.6;
   return (
      <span className="stats-top-tag-game">
         <span className="stats-icon-stack">
            {games.slice(0, mostly ? 1 : 3).map((game) => (
               <ApplicationIcon key={game.key} src={icons[looks.iconKey(game.name, game.key)]} size={18} />
            ))}
         </span>
         <span data-tooltip={text} data-tooltip-overflow="">
            {text}
         </span>
      </span>
   );
}

/** The last two years of months, with empty months filled in so gaps read as gaps. */
/** Where AcroClip arrived on the growth chart, for a library that holds older clips. */
function installMarker(months: Array<{ date: Date }>, installedAt: number | null) {
   if (installedAt === null) return undefined;
   const installed = new Date(installedAt);
   const index = months.findIndex(({ date }) => date.getFullYear() === installed.getFullYear() && date.getMonth() === installed.getMonth());
   if (index <= 0) return undefined;
   const daysInMonth = new Date(installed.getFullYear(), installed.getMonth() + 1, 0).getDate();
   return { at: index + (installed.getDate() - 1) / daysInMonth, label: "Installed AcroClip" };
}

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

function SectionHeading({ title, children }: { title: string; children?: ReactNode }) {
   return (
      <div className="stats-section-heading">
         <h2>{title}</h2>
         {children}
      </div>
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

function BarChart({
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
