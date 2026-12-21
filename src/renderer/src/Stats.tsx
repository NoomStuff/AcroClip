import { useEffect, useMemo, useState } from "react";
import { ChartNoAxesColumn } from "lucide-react";
import type { Clip } from "../../shared/types";
import { normalizeApplicationLabel } from "../../shared/application-label";
import { api, describeError } from "./desktop";
import { applicationKeys } from "./library-index";
import { useApplicationColors } from "./useApplicationColors";
import { Empty, Segmented } from "./ui";
import { Highlights } from "./StatsHighlights";
import { StatsLibrary } from "./StatsLibrary";
import type { Backlog } from "./StatsLibrary";
import { Overview, Quiet } from "./StatsOverview";
import { ChartTips } from "./StatsParts";
import { day, gameLooks, gameName, pages, rangeStart, ranges, today } from "./stats-model";
import type { Data, OpenClip, Page, Range, StatsState } from "./stats-model";
import "./Stats.css";
import { PageHeader } from "./layout";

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
         <div className="page-main page-bleed">
            <PageHeader title="Stats" className="stats-heading">
               <Segmented label="Page" value={page} values={pages} onChange={choosePage} />
               <div
                  className="stats-range"
                  data-hidden={page !== "overview" || offered.length < 2 || undefined}
                  inert={page !== "overview" || offered.length < 2}
               >
                  <Segmented label="Time range" value={active} values={offered} onChange={chooseRange} />
               </div>
            </PageHeader>
            <div className="page-scroll stats-body" data-loading={(page !== "library" && data?.range !== shown) || undefined}>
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
                        <StatsLibrary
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
