import { useMemo } from "react";
import type { CSSProperties } from "react";
import { Eye, Check } from "lucide-react";
import type { Category, Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { applicationKeys } from "../../shared/application-label";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { categoryColors } from "./category-color";
import { formatDuration, formatSize } from "./format";
import { AreaChart, ClipThumb, CountUp, GameLink, SectionHeading } from "./StatsParts";
import { clipCount, clipTitle, day, monthKey, monthTicks, monthYear, otherColor, percent, plural } from "./stats-model";
import type { GameLooks, OpenGame } from "./stats-model";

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
   const keys = applicationKeys(clips);
   for (const clip of clips) {
      const key = keys.get(clip.id);
      if (!key) continue;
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
export function StatsLibrary({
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
            <section>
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
                           <strong className="truncate" data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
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
export interface Backlog {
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
interface ShelfTile {
   shelf: Shelf | null;
   columns: number;
   rows: number;
}
/**
 * Games on a five by two grid. A game that dominates, or a small library, gets a bigger cover, and a
 * close second gets a wide one, so someone who mostly plays one game sees that at a glance. Rows
 * that aren't full stretch their covers, and the last cell counts the games that don't fit.
 */
function shelfTiles(shelves: Shelf[], total: number): { tiles: ShelfTile[]; hidden: Shelf[] } {
   const [first, second] = shelves;
   if (!first) return { tiles: [], hidden: [] };
   if (!second) return { tiles: [{ shelf: first, columns: 5, rows: 1 }], hidden: [] };
   const lead = first.clips.length / total;
   const dominant = lead >= 0.5 || total < 20;
   const width = dominant ? 3 : 2;
   const tall = dominant || lead >= 0.3 || first.clips.length >= second.clips.length * 2;
   const closeSecond = second.clips.length >= first.clips.length * 0.6 || second.clips.length / total >= 0.2;
   const capacities = tall ? [5 - width, 5 - width] : [3, 5];
   const rows: ShelfTile[][] = [[], []];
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
      <section>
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
                           <span className="truncate" data-tooltip={shelf.name} data-tooltip-overflow="">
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
   const keys = useMemo(() => applicationKeys(clips), [clips]);
   const tags = useMemo(
      () =>
         categories
            .map((category) => {
               const tagged = clips.filter((clip) => clip.categories.includes(category.id));
               const games = new Map<string, { name: string; key: string; count: number }>();
               for (const clip of tagged) {
                  const key = keys.get(clip.id);
                  if (!key) continue;
                  const game = games.get(key) ?? { name: clip.source, key, count: 0 };
                  game.count++;
                  games.set(key, game);
               }
               const byCount = [...games.values()].sort((a, b) => b.count - a.count);
               return { category, count: tagged.length, games: byCount };
            })
            .filter((tag) => tag.count > 0)
            .sort((a, b) => b.count - a.count),
      [clips, categories, keys]
   );
   const largest = tags[0]?.count ?? 1;
   // A ranking of one or two tags says nothing the library doesn't.
   if (tags.length < 3) return null;
   // Three always show; past that a tag earns a row by being at least a quarter the size of the top one.
   const shown = tags.filter((tag, index) => index < 3 || tag.count >= largest * 0.25).slice(0, 6);
   return (
      <section>
         <SectionHeading title="Top tags" />
         <ol className="stats-top-tags">
            {shown.map(({ category, count, games }, index) => {
               const colors = categoryColors(category.color);
               return (
                  <li key={category.id} style={{ "--color": colors.ink, "--tint": colors.tint, "--fill": count / largest, "--index": index } as CSSProperties}>
                     <span className="stats-top-tag-name">
                        <CategoryMark category={category} size={16} />
                        <strong className="truncate" data-tooltip={category.name} data-tooltip-overflow="">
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
         <span className="truncate" data-tooltip={text} data-tooltip-overflow="">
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
