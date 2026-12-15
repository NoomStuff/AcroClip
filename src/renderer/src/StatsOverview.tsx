import { useMemo } from "react";
import type { CSSProperties, ReactNode } from "react";
import { ChartNoAxesColumn, Crown, Monitor } from "lucide-react";
import type { ClipFate, StatsSummary } from "../../shared/stats-summary";
import { isGameLabel } from "../../shared/application-label";
import { ApplicationIcon } from "./ApplicationIcon";
import { formatDuration } from "./format";
import { type Tone } from "../../shared/palette";
import { AreaChart, BarChart, CountUp, GameLink, Heatmap, SectionHeading } from "./StatsParts";
import {
   bucketSums,
   clipCount,
   day,
   dayKey,
   desktopColor,
   isDesktop,
   minimums,
   otherColor,
   pad,
   percent,
   plural,
   rangeDays,
   scopeText,
   shortDate,
   timeBuckets,
   today,
   weekdayLong,
   weekdayNames,
   weekdayOrder,
} from "./stats-model";
import type { Bucket, Data, GameLooks, OpenGame, Range } from "./stats-model";

/** A range with nothing in it at all says so once, instead of a page of zeros. */
export function Quiet({
   summary,
   range,
   setRange,
   openLibrary,
}: {
   summary: StatsSummary;
   range: Range;
   setRange: (range: Range) => void;
   openLibrary: () => void;
}) {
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
export function Overview({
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
