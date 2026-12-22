import { capturedApplicationName } from "../../shared/application-label";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CSSProperties } from "react";
import {
   AlertCircle,
   AppWindow,
   ChevronRight,
   Clapperboard,
   FolderOpen,
   FolderX,
   Grid2X2,
   List,
   LoaderCircle,
   RefreshCw,
   SearchX,
   Tag,
   ZoomIn,
   ZoomOut,
} from "lucide-react";
import type { AppState, Category, Clip, SavingClip } from "../../shared/types";
import type { Ask } from "./Dialog";
import { useThumbnailSize } from "./useThumbnailSize";
import { gridZoomRange, gridZoomTarget } from "./thumbnail-scale";
import { Slider } from "./Slider";
import { SelectionIndicator } from "./SelectionIndicator";
import { Button, Empty, IconButton } from "./ui";
import { api, reportFeedback } from "./desktop";
import { copiedMessage, defaultClipFile } from "./clip-files";
import { loadOpenWith } from "./open-with";
import { initialLocation, reportLocation } from "./navigation-history";
import type { NavigationLocation } from "./navigation-history";

function readThumbnailSize(view: "grid" | "list"): number {
   const fallback = view === "grid" ? 300 : 128;
   const value = readStored(`acroclip.library.scale.${view}`, (raw) => (raw === null ? fallback : Number(raw)));
   return Number.isFinite(value) ? Math.max(view === "grid" ? 220 : 80, Math.min(view === "grid" ? 440 : 192, value)) : fallback;
}
const parseView = (raw: string | null): "grid" | "list" => (raw === "list" ? "list" : "grid");
const parseSectionOrder = parseStrings([]);
const parseCollapsedSections = parseStrings(["folders"]);
const identity = (value: string) => value;
import { age, countClips, folderName, formatSize } from "./format";
import { bindingFor, formatBinding } from "../../shared/shortcuts";
import { emptyTitles, noMatchTitle } from "./empty-flavor";
import type { Run } from "./desktop";
import { ClipCard, ClipPlaceholder, SavingCard } from "./ClipCard";
import { pendingSaves, useArrivals } from "./saving-clips";
import { useDirectionalContent } from "./useDirectionalContent";
import { FolderCard } from "./FolderCard";
import { categoryColors } from "./category-color";
import { CategoryEditor } from "./CategoryEditor";
import { useGridMotion } from "./useGridMotion";
import { PageHeader, PaneDivider, usePaneSize } from "./layout";
import { useApplicationColors } from "./useApplicationColors";
import type { ContextMenuRequest } from "./Menu";
import { LibrarySidebar } from "./LibrarySidebar";
import { BackToTop } from "./BackToTop";
import { copySelection, deleteSelection, SelectionMenu, SelectionTools } from "./SelectionActions";
import { useClipSelection } from "./useClipSelection";
import { useFolderActions } from "./useFolderActions";
import { parseStrings, readStored, useStoredState, writeStored } from "./stored-state";
import {
   groupFolders,
   storedSize,
   applicationKeys,
   summarizeClips,
   orderLibrarySections,
   summarizeFolders,
   selectChildFolders,
   selectLibraryClips,
   searchHits,
   sortClips,
} from "./library-index";
import type { LibrarySort } from "./library-index";
import { groupClips } from "./library-groups";
import { parseSearch, SearchIndex, searchText } from "./clip-search";
import { LibrarySearch } from "./LibrarySearch";
import type { ClipGroup, LibraryGrouping } from "./library-groups";
import { LibraryGrid } from "./LibraryGrid";
import type { GridItemKind } from "./grid-window";
import { readFoldedGroups, readLibraryView, storeFoldedGroups, storeLibraryView } from "./library-view";
import { LibraryViewMenu } from "./LibraryViewMenu";
import type { PlayQueue } from "./play-queue";

type LibraryItem =
   | { type: "folder"; key: string; path: string }
   | { type: "group"; key: string; group: ClipGroup; open: boolean }
   | { type: "clip"; key: string; clip: Clip }
   | { type: "pending"; key: string; index: number }
   | { type: "saving"; key: string; saving: SavingClip };
const emptySearch = { active: false, terms: [], words: [], matches: () => true };
const itemKey = (item: LibraryItem) => item.key;
const itemKind = (item: LibraryItem): GridItemKind => (item.type === "group" ? "header" : item.type === "pending" ? "placeholder" : "card");

function spokenLength(seconds: number): string {
   if (seconds === 60) return "minute";
   return seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;
}

// 'Up to' because replay memory or a capture that just started can hold less than the full length.
function saveHint(binding: string, clipSeconds: number, mac: boolean): string {
   const length = spokenLength(clipSeconds);
   return binding
      ? `Press ${formatBinding(binding, mac)} while capturing to save up to the last ${length}.`
      : `Use Save clip on the Capture page to keep up to the last ${length}.`;
}

export interface JustWatched {
   clipId: string;
   position: number;
}

export interface LibraryTarget {
   filter: string;
   request: number;
}

export function Library({
   state,
   visible = true,
   run,
   ask,
   openClip,
   openSaving,
   justWatched,
   openSettings,
   openGames,
   target = null,
}: {
   state: Pick<AppState, "clips" | "folders" | "applicationIcons" | "categories" | "collectionStatus" | "jobs" | "preferences" | "platform" | "savingClips">;
   visible?: boolean;
   run: Run;
   ask: Ask;
   openClip: (clip: Clip, queue?: PlayQueue, options?: { trim: true } | { play: number }) => void;
   openSaving: (saving: SavingClip) => void;
   justWatched: JustWatched | null;
   openSettings: () => void;
   openGames: () => void;
   /** A filter another page asked to show, such as a game picked on the stats page. */
   target?: LibraryTarget | null;
}) {
   const layout = useRef<HTMLDivElement>(null);
   const searchInput = useRef<HTMLInputElement>(null);
   const scrollArea = useRef<HTMLDivElement>(null);
   const [placeholderFit, setPlaceholderFit] = useState(8);
   const [view, setView] = useStoredState("acroclip.library.view", parseView, identity);
   const [gridMetrics, setGridMetrics] = useState({ width: 0, gap: 18 });
   const [thumbnailSizes, setThumbnailSizes] = useState(() => ({ grid: readThumbnailSize("grid"), list: readThumbnailSize("list") }));
   const gridScale = gridZoomRange(gridMetrics.width, gridMetrics.gap, thumbnailSizes.grid);
   const listSizing = useThumbnailSize(layout, thumbnailSizes.list, visible && view === "list");
   const resizeThumbnails = (size: number) => {
      const next = Math.max(view === "grid" ? 220 : 80, Math.min(view === "grid" ? 440 : 192, size));
      setThumbnailSizes((current) => ({ ...current, [view]: next }));
      writeStored(`acroclip.library.scale.${view}`, String(next));
   };
   const smallerGridSize = gridZoomTarget(gridMetrics.width, gridMetrics.gap, thumbnailSizes.grid, -1);
   const largerGridSize = gridZoomTarget(gridMetrics.width, gridMetrics.gap, thumbnailSizes.grid, 1);
   const stepThumbnails = (direction: -1 | 1) => {
      if (view === "grid") {
         const target = direction > 0 ? largerGridSize : smallerGridSize;
         if (target !== null) resizeThumbnails(target);
         return;
      }
      const position = (thumbnailSizes.list - 80) / 16;
      resizeThumbnails(80 + (direction > 0 ? Math.floor(position) + 1 : Math.ceil(position) - 1) * 16);
   };
   useLayoutEffect(() => {
      const node = scrollArea.current;
      if (!node || !visible) return;
      const observer = new ResizeObserver(([entry]) => {
         if (!entry || entry.contentRect.width < 1) return;
         const { width, height } = entry.contentRect;
         if (view === "list") {
            setGridMetrics((current) => (current.width === width ? current : { ...current, width }));
            setPlaceholderFit(Math.max(1, Math.ceil(height / ((thumbnailSizes.list * 9) / 16 + 23))));
            return;
         }
         const gridElement = node.querySelector<HTMLElement>(".clip-grid");
         const gap = gridElement ? Number.parseFloat(getComputedStyle(gridElement).columnGap) || 0 : 18;
         setGridMetrics((current) => (current.width === width && current.gap === gap ? current : { width, gap }));
         const columns = Math.max(1, Math.floor((width + gap) / (thumbnailSizes.grid + gap)));
         const cardHeight = (((width - (columns - 1) * gap) / columns) * 9) / 16 + 56;
         setPlaceholderFit(columns * Math.max(1, Math.ceil(height / (cardHeight + gap))));
      });
      observer.observe(node);
      return () => observer.disconnect();
   }, [visible, view, thumbnailSizes]);
   const sidebar = usePaneSize(layout, { key: "library.sidebar", initial: 272, min: 200, max: 400, reserve: 440, axis: "x" });
   const pending = state.collectionStatus.phase === "loading" || state.collectionStatus.phase === "refreshing";
   const unavailable = state.collectionStatus.phase === "error";
   const initial = state.collectionStatus.phase === "loading" && !state.clips.length;
   const collectionRoot = state.collectionStatus.root || state.preferences.collection;
   const sampleClip = state.clips.find((clip) => !clip.originalMissing)?.path;
   useEffect(() => {
      if (visible && sampleClip) void loadOpenWith(sampleClip).catch(() => undefined);
   }, [visible, sampleClip]);
   useEffect(() => {
      if (visible) void api.refresh().catch(() => undefined);
   }, [visible, collectionRoot]);
   const [query, setQuery] = useState("");
   const [, refreshAges] = useState(0);
   useEffect(() => {
      if (!visible) return;
      refreshAges((value) => value + 1);
      // Relative dates still advance when unchanged app state is suppressed.
      const timer = window.setInterval(() => refreshAges((value) => value + 1), 60000);
      return () => window.clearInterval(timer);
   }, [visible]);
   const [searchUsed, startSearching] = useReducer(() => true, false);
   const today = new Date().setHours(0, 0, 0, 0);
   const text = useMemo(() => searchText(state.categories), [state.categories]);
   const searchable = searchUsed || query !== "";
   const searchIndex = useMemo(
      () => (searchable ? new SearchIndex(state.clips, text, new Date(Math.max(today, Date.now()))) : null),
      [searchable, state.clips, text, today]
   );
   const typed = useMemo(() => (searchIndex ? parseSearch(query, searchIndex) : null), [query, searchIndex]);
   const search = typed?.active ? typed : null;
   const summary = useMemo(() => summarizeClips(state.clips), [state.clips]);
   const appKeys = useMemo(() => applicationKeys(state.clips), [state.clips]);
   const activeJobs = useMemo(() => {
      const result = new Map<string, AppState["jobs"][number]>();
      for (const job of state.jobs)
         if (job.kind !== "save" && ["running", "queued"].includes(job.state) && !result.has(job.clipId)) result.set(job.clipId, job);
      return result;
   }, [state.jobs]);
   const [filter, setFilter] = useState(() => initialLocation("library", "all"));
   useEffect(() => reportLocation("library", filter), [filter]);
   useEffect(() => {
      if (!target) return;
      setFilter(target.filter);
      setQuery("");
   }, [target]);
   useEffect(() => {
      const restore = (event: Event) => setFilter((event as CustomEvent<NavigationLocation>).detail.library);
      window.addEventListener("acroclip-restore-location", restore);
      return () => window.removeEventListener("acroclip-restore-location", restore);
   }, []);
   const [libraryView] = useState(readLibraryView);
   const [sort, setSort] = useState<LibrarySort>(libraryView.sort);
   const [grouping, setGrouping] = useState<LibraryGrouping>(libraryView.grouping);
   useEffect(() => storeLibraryView(sort, grouping), [sort, grouping]);
   const [folded, setFolded] = useState(readFoldedGroups);
   useEffect(() => storeFoldedGroups(folded), [folded]);
   const applicationColors = useApplicationColors(state.applicationIcons, visible);
   const selectedApplicationColor = filter.startsWith("source:") ? applicationColors[filter.slice(7)] : undefined;
   const [contextMenu, setContextMenu] = useState<(ContextMenuRequest & { clipId: string }) | null>(null);
   const requestMenu = useCallback((clipId: string, element: HTMLElement, left: number, top: number) => {
      setContextMenu({ clipId, left, top, restoreFocus: element.querySelector("button") ?? element });
   }, []);
   const closeMenu = useCallback((clipId: string) => setContextMenu((current) => (current?.clipId === clipId ? null : current)), []);
   const previousCollection = useRef(collectionRoot);
   useEffect(() => {
      if (previousCollection.current === collectionRoot) return;
      previousCollection.current = collectionRoot;
      setFilter("all");
      setQuery("");
   }, [collectionRoot]);
   const [addedApplications, setAddedApplications] = useState<Array<{ id: string; name: string }>>([]);
   useEffect(() => {
      let cancelled = false;
      void Promise.all(
         state.preferences.customGames.map(async (game) => {
            const executable = state.platform === "win32" ? game.executable.toLowerCase() : game.executable;
            const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(executable));
            return { id: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""), name: game.name };
         })
      ).then((items) => {
         if (!cancelled) setAddedApplications(items);
      });
      return () => {
         cancelled = true;
      };
   }, [state.preferences.customGames, state.platform]);
   const applicationCounts = useMemo(() => {
      const counts = new Map<string, number>();
      for (const id of appKeys.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
      return counts;
   }, [appKeys]);
   const sources = useMemo(() => {
      const apps = new Map<string, { id: string; name: string; icon?: string | undefined }>();
      for (const clip of state.clips) {
         const id = appKeys.get(clip.id);
         const name = capturedApplicationName(clip.source);
         if (id && name && !apps.has(id)) apps.set(id, { id, name, icon: state.applicationIcons[id] });
      }
      for (const game of addedApplications) apps.set(game.id, { ...game, icon: state.applicationIcons[game.id] });
      return [...apps.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
   }, [state.clips, state.applicationIcons, appKeys, addedApplications]);
   useEffect(() => {
      if (filter.startsWith("source:") && !sources.some((source) => `source:${source.id}` === filter)) setFilter("all");
      if (filter.startsWith("category:") && !state.categories.some((category) => `category:${category.id}` === filter)) setFilter("all");
   }, [filter, sources, state.categories]);
   const folderPath = filter.startsWith("folder:") ? filter.slice(7) : null;
   const sorted = useMemo(() => sortClips(state.clips, sort), [state.clips, sort]);
   const found = useMemo(() => (search ? sorted.filter(search.matches) : sorted), [sorted, search]);
   const collectionFolders = useMemo(() => summarizeFolders(state.clips), [state.clips]);
   const folderFound = search && folderPath !== null ? found : null;
   const folderStats = useMemo(
      () => (folderFound ? summarizeFolders(state.clips, folderFound) : collectionFolders),
      [state.clips, folderFound, collectionFolders]
   );
   const folders = useMemo(() => {
      const found = new Set(state.folders);
      for (const path of collectionFolders.keys()) if (path) found.add(path);
      return [...found].sort((a, b) => a.localeCompare(b));
   }, [state.folders, collectionFolders]);
   const children = useMemo(() => groupFolders(folders), [folders]);
   useEffect(() => {
      if (state.collectionStatus.phase !== "ready" || folderPath === null || !folderPath || folders.includes(folderPath)) return;
      let parent = folderPath;
      do {
         parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : "";
      } while (parent && !folders.includes(parent));
      reportLocation("library", `folder:${parent}`, true);
      setFilter(`folder:${parent}`);
   }, [folderPath, folders, state.collectionStatus.phase]);
   const [sectionOrder, setSectionOrder] = useStoredState("acroclip.library.sections", parseSectionOrder, JSON.stringify);
   const populatedSections = useMemo(
      () => ({ tags: state.categories.length > 0, applications: sources.length > 0, folders: folders.length > 0 }),
      [state.categories.length, sources.length, folders.length]
   );
   const sections = useMemo(() => orderLibrarySections(populatedSections, sectionOrder), [populatedSections, sectionOrder]);
   const pageOrder = useMemo(
      () => [
         "all",
         ...sections.flatMap((section) =>
            section.id === "tags"
               ? state.categories.map((category) => `category:${category.id}`)
               : section.id === "applications"
                 ? sources.map((source) => `source:${source.id}`)
                 : ["", ...folders].sort().map((path) => `folder:${path}`)
         ),
      ],
      [sections, state.categories, sources, folders]
   );
   const headingText = useRef<HTMLDivElement>(null);
   useDirectionalContent(headingText, filter, pageOrder.indexOf(filter), visible, collectionRoot, "y");
   useDirectionalContent(scrollArea, filter, pageOrder.indexOf(filter), visible, collectionRoot, "y");
   const [collapsedSections, setCollapsedSections] = useStoredState("acroclip.library.collapsed-sections", parseCollapsedSections, JSON.stringify);
   const reorderSection = useCallback(
      (id: string, beforeId: string | null) => {
         const section = sections.find((item) => item.id === id);
         if (!section) return;
         const next = sections.map((item) => item.id).filter((value) => value !== section.id);
         const at = beforeId === null ? next.length : next.findIndex((value) => value === beforeId);
         next.splice(at < 0 ? next.length : at, 0, section.id);
         setSectionOrder(next);
      },
      [sections, setSectionOrder]
   );
   const hits = useMemo(() => (search ? searchHits(found, search, appKeys, folders) : null), [found, search, appKeys, folders]);
   const childFolders = useMemo(
      () => (folderPath === null ? [] : selectChildFolders(children.get(folderPath) ?? [], search, folderStats, sort)),
      [children, folderPath, search, folderStats, sort]
   );
   const clips = useMemo(() => selectLibraryClips(found, filter, { folderPath, applications: appKeys }), [found, filter, folderPath, appKeys]);
   // Grouping by what the current view already narrows to would only repeat it.
   const activeGrouping =
      (grouping === "application" && filter.startsWith("source:")) ||
      (grouping === "folder" && folderPath !== null) ||
      (grouping === "tag" && filter.startsWith("category:"))
         ? "none"
         : grouping;
   const groupingDay = activeGrouping === "date" || activeGrouping === "session" ? new Date().setHours(0, 0, 0, 0) : 0;
   const groups = useMemo(
      () =>
         groupClips(clips, activeGrouping, sort, {
            now: new Date(groupingDay),
            application: (clip) => {
               const label = capturedApplicationName(clip.source);
               return { key: appKeys.get(clip.id) ?? "other", label: label ?? "Other videos" };
            },
            tags: state.categories,
         }),
      [clips, activeGrouping, sort, appKeys, state.categories, groupingDay]
   );
   const foldedKeys = useMemo(() => new Set(folded[activeGrouping] ?? []), [folded, activeGrouping]);
   const toggleGroup = (key: string) =>
      setFolded((current) => {
         const keys = new Set(current[activeGrouping] ?? []);
         if (keys.has(key)) keys.delete(key);
         else keys.add(key);
         return { ...current, [activeGrouping]: [...keys] };
      });
   const shownClips = useMemo(
      () => (groups.length ? groups.flatMap((group) => (foldedKeys.has(group.key) ? [] : group.clips)) : clips),
      [groups, clips, foldedKeys]
   );
   const selection = useClipSelection(shownClips);
   const selecting = selection.clips.length > 0;
   const { select, selectAll, clear: clearSelection } = selection;
   const headingTools = useRef<HTMLDivElement>(null);
   useDirectionalContent(headingText, String(selecting), Number(selecting), visible, "", "y");
   useDirectionalContent(headingTools, String(selecting), Number(selecting), visible, "", "y");
   useEffect(clearSelection, [filter, collectionRoot, clearSelection]);
   const {
      actions: folderActions,
      moveClips,
      dialog: moveDialog,
   } = useFolderActions({
      ask,
      run,
      clips: state.clips,
      folders,
      collectionRoot,
      folderPath,
      setFilter,
      draggedWith: selection.draggedWith,
   });
   const moveClip = useCallback((id: string) => moveClips([id]), [moveClips]);
   useEffect(() => {
      if (!visible) return;
      const key = (event: KeyboardEvent) => {
         const typing = event.target instanceof Element && event.target.closest("input,textarea");
         if (event.defaultPrevented || typing || document.querySelector('[role="dialog"],[role="menu"]')) return;
         const command = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
         if (command && event.key.toLowerCase() === "a") {
            event.preventDefault();
            selectAll();
         } else if (selecting && event.key === "Escape") clearSelection();
         else if (selecting && event.key === "Delete") void deleteSelection(selection, run);
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
   }, [visible, selecting, selection, selectAll, clearSelection, run]);
   useEffect(() => {
      if (contextMenu && !clips.some((clip) => clip.id === contextMenu.clipId)) setContextMenu(null);
   }, [clips, contextMenu]);
   const selectedCategory = state.categories.find((item) => `category:${item.id}` === filter);
   const folderSummary = folderPath === null ? undefined : folderStats.get(folderPath);
   const headingClipCount = folderPath === null ? clips.length : (folderSummary?.matchingCount ?? 0);
   const scopeCount =
      folderPath !== null
         ? (folderSummary?.count ?? 0)
         : filter.startsWith("category:")
           ? (summary.categories.get(filter.slice(9)) ?? 0)
           : filter.startsWith("source:")
             ? (applicationCounts.get(filter.slice(7)) ?? 0)
             : state.clips.length;
   const loadedSize = useMemo(() => clips.reduce((total, clip) => total + storedSize(clip), 0), [clips]);
   const matchSize = folderSummary?.matchingSize ?? loadedSize;
   const discovering = state.collectionStatus.phase === "loading";
   const discovery = state.collectionStatus.discovery;
   const discoveredCount =
      query || (filter !== "all" && folderPath === null)
         ? undefined
         : folderPath === null
           ? discovery?.videos
           : discovery && (discovery.byFolder[folderPath] ?? 0);
   const slots = Math.min(placeholderFit, discoveredCount ?? 24);
   const remainingSlots = discovering && !query && discoveredCount !== undefined ? Math.max(0, discoveredCount - clips.length) : 0;
   const showPlaceholders = discovering && !clips.length && !childFolders.length && !query;
   const grid = useRef<HTMLDivElement>(null);
   const arrivals = useArrivals(state.savingClips, state.clips, state.platform);
   const saving = useMemo(
      () =>
         filter === "all" && folderPath === null && !query && sort.field === "date" && !groups.length
            ? pendingSaves(state.savingClips, state.clips, state.platform).map((item): LibraryItem => ({
                 type: "saving",
                 key: `saving:${item.id}`,
                 saving: item,
              }))
            : [],
      [filter, folderPath, query, sort.field, groups.length, state.savingClips, state.clips, state.platform]
   );
   const items = useMemo(() => {
      const result: LibraryItem[] = childFolders.map((path) => ({ type: "folder", key: `folder:${path}`, path }));
      if (!sort.reversed) result.push(...[...saving].reverse());
      const card = (clip: Clip): LibraryItem => ({ type: "clip", key: clip.id, clip });
      if (groups.length)
         for (const group of groups) {
            const open = !foldedKeys.has(group.key);
            result.push({ type: "group", key: `group:${group.key}`, group, open });
            if (open) for (const clip of group.clips) result.push(card(clip));
         }
      else for (const clip of clips) result.push(card(clip));
      if (sort.reversed) result.push(...saving);
      for (let index = 0; index < remainingSlots; index++) result.push({ type: "pending", key: `pending:${index}`, index });
      return result;
   }, [childFolders, groups, foldedKeys, clips, remainingSlots, saving, sort.reversed]);
   const [heldItems, setHeldItems] = useState(items);
   const nextHeld = items.length || !query ? items : heldItems;
   if (nextHeld !== heldItems) setHeldItems(nextHeld);
   const searchEmptied = !!query && !items.length;
   const itemKeys = useMemo(() => new Set(items.map((item) => item.key)), [items]);
   const layoutSignature = useMemo(
      () => ({ view, width: gridMetrics.width, size: thumbnailSizes[view], items }),
      [view, gridMetrics.width, thumbnailSizes, items]
   );
   const { captureLayout, settle, natural } = useGridMotion(
      grid,
      layoutSignature,
      itemKeys,
      visible,
      JSON.stringify([collectionRoot, filter]),
      view,
      view === "list" && listSizing
   );
   const playQueue = useRef<PlayQueue>({ ids: [], label: "" });
   const openFromView = useCallback((clip: Clip) => openClip(clip, playQueue.current), [openClip]);
   const trimFromView = useCallback((clip: Clip) => openClip(clip, playQueue.current, { trim: true }), [openClip]);
   const playFromView = useCallback((clip: Clip, at: number) => openClip(clip, playQueue.current, { play: at }), [openClip]);
   const renderItem = (item: LibraryItem) =>
      item.type === "folder" ? (
         <FolderCard
            key={item.key}
            path={item.path}
            count={folderStats.get(item.path)?.count ?? 0}
            dropProps={folderActions.dropProps(item.path)}
            actions={folderActions.menu(item.path, "tile")}
            onOpen={(path) => setFilter(`folder:${path}`)}
            requestMenu={(path, element, left, top) => folderActions.requestMenu(path, "tile", element, left, top)}
         />
      ) : item.type === "group" ? (
         <h2 key={item.key} className="clip-group-header" data-layout-key={item.key}>
            <button className="fold-control clip-group-control" aria-expanded={item.open} onClick={() => toggleGroup(item.group.key)}>
               <ChevronRight size={12} aria-hidden="true" />
               {item.group.label}
               <span className="clip-group-count">{item.group.clips.length}</span>
            </button>
         </h2>
      ) : item.type === "pending" ? (
         <ClipPlaceholder key={item.key} index={item.index} />
      ) : item.type === "saving" ? (
         <SavingCard key={item.key} saving={item.saving} open={openSaving} />
      ) : (
         renderClip(item.clip)
      );
   const renderClip = (clip: Clip) => (
      <ClipCard
         createTag={createCategory}
         key={clip.id}
         clip={clip}
         collectionRoot={collectionRoot}
         ageText={age(clip.createdAt)}
         job={activeJobs.get(clip.id)}
         applicationColor={applicationColors[appKeys.get(clip.id) ?? ""]}
         appIcon={state.applicationIcons[appKeys.get(clip.id) ?? ""]}
         showSource={!filter.startsWith("source:")}
         shareSizeMB={state.preferences.shareSizeMB}
         contextRequest={contextMenu?.clipId === clip.id ? contextMenu : undefined}
         requestMenu={requestMenu}
         closeMenu={closeMenu}
         openClip={openFromView}
         playClip={playFromView}
         trimClip={trimFromView}
         categories={state.categories}
         watchedAt={justWatched?.clipId === clip.id ? justWatched.position : undefined}
         arriving={arrivals.get(clip.id)}
         moveClip={moveClip}
         selecting={selecting}
         selected={selecting && selection.has(clip.id)}
         select={select}
         selectionFiles={selection.files}
         selectionMenu={selection.has(clip.id) && <SelectionMenu selection={selection} categories={state.categories} move={moveClips} run={run} />}
         run={run}
         ask={ask}
      />
   );
   const heading =
      filter === "all"
         ? "All clips"
         : folderPath !== null
           ? folderPath.split("/").at(-1) || folderName(collectionRoot)
           : (selectedCategory?.name ?? sources.find((source) => `source:${source.id}` === filter)?.name ?? filter.slice(filter.indexOf(":") + 1));
   const viewLabel = query.trim() ? `"${query.trim()}" in ${heading}` : heading;
   useLayoutEffect(() => {
      playQueue.current = { ids: shownClips.map((clip) => clip.id), label: viewLabel };
   }, [shownClips, viewLabel]);
   useLayoutEffect(() => {
      if (!visible || !justWatched) return;
      scrollArea.current?.querySelector(`[data-clip-id="${CSS.escape(justWatched.clipId)}"]`)?.scrollIntoView({ block: "nearest" });
   }, [visible, justWatched]);
   const [editingCategory, setEditingCategory] = useState<Category | { clipId: string | undefined } | null>(null);
   const createCategory = useCallback(
      (clipId?: string) => {
         setCollapsedSections((current) => current.filter((id) => id !== "tags"));
         setEditingCategory({ clipId });
      },
      [setCollapsedSections]
   );
   useLayoutEffect(() => {
      const command = (event: Event) => {
         const id = (event as CustomEvent<string>).detail;
         if (id === "search") {
            flushSync(clearSelection);
            searchInput.current?.focus();
         } else if (id === "newCategory") setEditingCategory({ clipId: undefined });
         else if (id === "newFolder") void folderActions.create(folderPath ?? "");
         else if (id === "openClip" && shownClips[0]) openFromView(shownClips[0]);
         else if (id === "copyClipFile") {
            if (window.getSelection()?.toString()) return;
            if (selecting) {
               void copySelection(selection, run);
               return;
            }
            const focused = document.activeElement?.closest<HTMLElement>(".clip-card[data-clip-id]")?.dataset["clipId"];
            const clip = clips.find((item) => item.id === focused);
            const file = clip && defaultClipFile(clip);
            if (file)
               void run(async () => {
                  await api.copyFile(file.path);
                  reportFeedback({ kind: "notice", message: copiedMessage(file), error: false });
               });
         }
      };
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, [clips, shownClips, openFromView, folderActions, folderPath, run, selecting, selection, clearSelection]);
   const editCategory = useCallback((category: Category) => setEditingCategory(category), []);
   const newCategory = useCallback(() => createCategory(), [createCategory]);
   return (
      <div className="library-page" ref={layout}>
         <LibrarySidebar
            width={sidebar.size}
            selectionBackground={
               selectedCategory
                  ? categoryColors(selectedCategory.color).tint
                  : selectedApplicationColor
                    ? `color-mix(in srgb, ${selectedApplicationColor} 18%, transparent)`
                    : undefined
            }
            collectionRoot={collectionRoot}
            filter={filter}
            setFilter={setFilter}
            clipCount={state.clips.length}
            initial={initial}
            hits={hits}
            sections={sections}
            reorderSection={reorderSection}
            collapsed={collapsedSections}
            setCollapsed={setCollapsedSections}
            categories={state.categories}
            categoryCounts={summary.categories}
            sources={sources}
            applicationCounts={applicationCounts}
            applicationColors={applicationColors}
            folders={folders}
            childrenByParent={children}
            folderCounts={collectionFolders}
            folderPath={folderPath}
            folderActions={folderActions}
            createCategory={newCategory}
            editCategory={editCategory}
            openGames={openGames}
            openSettings={openSettings}
            ask={ask}
            run={run}
         />
         <PaneDivider label="Library sidebar width" pane={sidebar} />
         <div className="library-content page-main page-bleed" style={{ "--grid-thumbnail-size": `${thumbnailSizes.grid}px` } as CSSProperties}>
            <PageHeader
               className="library-heading"
               title={selecting ? `${selection.clips.length} selected` : heading}
               titleRef={headingText}
               titleActions={!selecting && folderPath !== null && folderActions.menu(folderPath, "heading")}
               detail={
                  selecting ? (
                     <p role="status">
                        / {countClips(shownClips.length)} · {formatSize(selection.clips.reduce((total, clip) => total + storedSize(clip), 0))} /{" "}
                        {formatSize(shownClips.reduce((total, clip) => total + storedSize(clip), 0))}
                     </p>
                  ) : (
                     <p className="library-count">
                        {pending && <LoaderCircle size={13} className="spin" aria-label="Loading clips" />}
                        {childFolders.length > 0 && `${childFolders.length} ${childFolders.length === 1 ? "folder" : "folders"} · `}
                        {discovering && discovery && discoveredCount !== undefined ? (
                           `Loaded ${clips.length} of ${discoveredCount} clips · ${formatSize(loadedSize)}`
                        ) : initial ? (
                           <span aria-hidden="true">&nbsp;</span>
                        ) : query && headingClipCount === 0 ? (
                           "No results"
                        ) : query || filter !== "all" ? (
                           <>
                              Showing {headingClipCount} of {scopeCount} {scopeCount === 1 ? "clip" : "clips"} · {formatSize(matchSize)}
                           </>
                        ) : (
                           <>
                              {headingClipCount} {headingClipCount === 1 ? "clip" : "clips"} · {formatSize(summary.size)}
                           </>
                        )}
                     </p>
                  )
               }
            >
               {selecting ? (
                  <SelectionTools ref={headingTools} selection={selection} categories={state.categories} move={moveClips} run={run} />
               ) : (
                  <div ref={headingTools} className="library-tools">
                     {unavailable && (
                        <IconButton
                           label={`Collection refresh failed: ${state.collectionStatus.error}. Retry`}
                           onClick={() => void run(() => api.refresh(), { key: "refresh" })}
                        >
                           <AlertCircle size={16} />
                        </IconButton>
                     )}
                     <LibraryViewMenu sort={sort} grouping={grouping} onSort={setSort} onGroup={setGrouping} />
                     <LibrarySearch
                        query={query}
                        search={typed ?? emptySearch}
                        index={searchIndex}
                        categories={state.categories}
                        onChange={setQuery}
                        onUse={startSearching}
                        inputRef={searchInput}
                     />
                  </div>
               )}
            </PageHeader>
            <div
               className="library-scroll page-scroll"
               ref={scrollArea}
               aria-busy={pending}
               onClick={(event) => {
                  if (event.target instanceof Element && !event.target.closest(".clip-card,button")) clearSelection();
               }}
            >
               {folderPath !== null && (
                  <nav className="folder-breadcrumb" aria-label="Folder path">
                     <button onClick={() => setFilter("folder:")}>Collection</button>
                     {folderPath
                        .split("/")
                        .filter(Boolean)
                        .map((part, index, parts) => (
                           <button
                              key={index}
                              aria-current={index === parts.length - 1 ? "page" : undefined}
                              onClick={() => setFilter(`folder:${parts.slice(0, index + 1).join("/")}`)}
                           >
                              <span aria-hidden="true">/</span>
                              {part}
                           </button>
                        ))}
                  </nav>
               )}
               {showPlaceholders ? (
                  <div className="clip-grid library-skeleton skeleton-reveal" data-view={view} role="status" aria-label="Opening collection">
                     {Array.from({ length: slots }, (_, index) => (
                        <ClipPlaceholder key={index} index={index} />
                     ))}
                  </div>
               ) : clips.length || childFolders.length || query ? (
                  <>
                     <div className="library-results" data-emptied={searchEmptied || undefined} inert={searchEmptied}>
                        {/* Headers and cards are siblings, so regrouping moves each card instead of remounting it. */}
                        <LibraryGrid
                           grid={grid}
                           scroller={scrollArea}
                           view={view}
                           visible={visible}
                           items={searchEmptied ? heldItems : items}
                           kind={itemKind}
                           itemKey={itemKey}
                           render={renderItem}
                           natural={natural}
                           onSettled={settle}
                        />
                     </div>
                     {searchEmptied && (
                        <Empty floating icon={<SearchX size={38} />} title={noMatchTitle(query)}>
                           {filter !== "all" && hits?.has("all") && <Button onClick={() => setFilter("all")}>Search all clips</Button>}
                        </Empty>
                     )}
                  </>
               ) : pending ? null : unavailable ? (
                  <Empty icon={<FolderX size={38} />} title="Can't open the collection folder" detail="It may have moved, or its drive is disconnected.">
                     <Button onClick={() => void run(() => api.refresh(), { key: "refresh" })}>
                        <RefreshCw size={16} />
                        Retry
                     </Button>
                  </Empty>
               ) : (
                  <Empty
                     icon={
                        folderPath !== null ? (
                           <FolderOpen size={38} />
                        ) : selectedCategory ? (
                           <Tag size={38} />
                        ) : filter.startsWith("source:") ? (
                           <AppWindow size={38} />
                        ) : (
                           <Clapperboard size={38} />
                        )
                     }
                     title={
                        folderPath !== null
                           ? emptyTitles.folder
                           : selectedCategory
                             ? `Nothing tagged ${selectedCategory.name}`
                             : filter.startsWith("source:")
                               ? "No clips from this application"
                               : emptyTitles.library
                     }
                     detail={
                        folderPath !== null
                           ? "Move clips here from the library, or add videos to the folder."
                           : selectedCategory
                             ? "Right-click a clip to tag it."
                             : filter.startsWith("source:")
                               ? ""
                               : saveHint(bindingFor(state.preferences, "saveClip"), state.preferences.clipSeconds, state.platform === "darwin")
                     }
                  />
               )}
            </div>
            <BackToTop key={`${collectionRoot}:${filter}:${view}`} scroller={scrollArea} />
            <div className="library-scale" role="group" aria-label="Thumbnail scale">
               <IconButton
                  label="Smaller thumbnails"
                  onClick={() => stepThumbnails(-1)}
                  disabled={view === "grid" ? smallerGridSize === null : thumbnailSizes.list <= 80}
               >
                  <ZoomOut size={15} />
               </IconButton>
               <Slider
                  variant="compact"
                  aria-label={`${view === "grid" ? "Grid" : "List"} thumbnail size`}
                  aria-valuetext={
                     view === "grid"
                        ? `${gridScale.columns} ${gridScale.columns === 1 ? "column" : "columns"}, ${Math.round(gridScale.pixels)}px thumbnails`
                        : `${thumbnailSizes.list}px thumbnails`
                  }
                  min={view === "grid" ? gridScale.min : 80}
                  max={view === "grid" ? gridScale.max : 192}
                  step={1}
                  value={view === "grid" ? gridScale.value : thumbnailSizes.list}
                  disabled={view === "grid" && gridScale.max === gridScale.min}
                  onValueChange={(value) => resizeThumbnails(view === "grid" ? (gridScale.sizes[value] ?? thumbnailSizes.grid) : value)}
               />
               <IconButton
                  label="Larger thumbnails"
                  onClick={() => stepThumbnails(1)}
                  disabled={view === "grid" ? largerGridSize === null : thumbnailSizes.list >= 192}
               >
                  <ZoomIn size={15} />
               </IconButton>
               <span className="library-scale-divider" aria-hidden="true" />
               <div className="library-view-switch moving-selection" role="group" aria-label="Library view">
                  <SelectionIndicator value={view} selector={'button[aria-pressed="true"]'} />
                  <IconButton
                     label="Grid view"
                     aria-pressed={view === "grid"}
                     onClick={() => {
                        if (view !== "grid") {
                           captureLayout();
                           setView("grid");
                        }
                     }}
                  >
                     <Grid2X2 size={16} />
                  </IconButton>
                  <IconButton
                     label="List view"
                     aria-pressed={view === "list"}
                     onClick={() => {
                        if (view !== "list") {
                           captureLayout();
                           setView("list");
                        }
                     }}
                  >
                     <List size={18} />
                  </IconButton>
               </div>
            </div>
         </div>
         {moveDialog}
         {editingCategory && (
            <CategoryEditor
               {...("id" in editingCategory ? { category: editingCategory } : { clipId: editingCategory.clipId })}
               close={() => setEditingCategory(null)}
               run={run}
            />
         )}
      </div>
   );
}
