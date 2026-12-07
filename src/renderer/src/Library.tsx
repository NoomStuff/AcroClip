import { normalizeApplicationLabel } from "../../shared/application-label";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, DragEvent } from "react";
import {
   AlertCircle,
   AppWindow,
   ArrowDown,
   ArrowUp,
   ChevronRight,
   ChevronsDownUp,
   ChevronsUpDown,
   Clapperboard,
   Folder,
   FolderInput,
   FolderOpen,
   FolderPlus,
   FolderX,
   Grid2X2,
   List,
   LoaderCircle,
   MoreHorizontal,
   Pencil,
   Plus,
   SearchX,
   Tag,
   Trash2,
   ZoomIn,
   ZoomOut,
} from "lucide-react";
import type { AppState, Category, Clip, SavingClip } from "../../shared/types";
import type { Ask } from "./Dialog";
import { clipDragType, readCollectionDrag } from "./clip-drag";
import { useThumbnailSize } from "./useThumbnailSize";
import { gridZoomRange, gridZoomTarget } from "./thumbnail-scale";
import { Slider } from "./Slider";
import { SelectionIndicator } from "./SelectionIndicator";
import { SidebarTab } from "./SidebarTab";
import { MotionList } from "./MotionList";
import { ContextHeader, Button, Empty, IconButton, Menu, MenuItem, SearchInput } from "./ui";
import { api, reportFeedback } from "./desktop";
import { copiedMessage, defaultClipFile } from "./clip-files";
import { MoveDialog } from "./MoveDialog";
import { loadOpenWith } from "./open-with";
import { initialLocation, reportLocation } from "./navigation-history";
import type { NavigationLocation } from "./navigation-history";

function readThumbnailSize(view: "grid" | "list"): number {
   const fallback = view === "grid" ? 300 : 128;
   try {
      const stored = localStorage.getItem(`acroclip.library.scale.${view}`);
      const value = stored === null ? fallback : Number(stored);
      return Number.isFinite(value) ? Math.max(view === "grid" ? 220 : 80, Math.min(view === "grid" ? 440 : 192, value)) : fallback;
   } catch {
      return fallback;
   }
}
import { age, folderName, formatSize } from "./format";
import { bindingFor, formatBinding } from "../../shared/shortcuts";
import { dailyLine, emptyTitles, noMatchTitle } from "./empty-flavor";
import type { Run } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { ClipCard, ClipPlaceholder, SavingCard } from "./ClipCard";
import { pendingSaves, useArrivals } from "./saving-clips";
import { useDirectionalContent } from "./useDirectionalContent";
import { FolderCard } from "./FolderCard";
import { FolderTree } from "./FolderTree";
import { categoryColors, categoryStyle } from "./category-color";
import { CategoryEditor, CategoryMark } from "./CategoryEditor";
import { useGridMotion } from "./useGridMotion";
import { PaneDivider, usePaneSize } from "./layout";
import { useApplicationColors } from "./useApplicationColors";
import type { ContextMenuRequest } from "./ui";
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
} from "./library-index";
import type { LibrarySectionId, LibrarySort } from "./library-index";
import { groupClips } from "./library-groups";
import type { ClipGroup, LibraryGrouping } from "./library-groups";
import { LibraryGrid } from "./LibraryGrid";
import type { GridItemKind } from "./grid-window";
import { readFoldedGroups, readLibraryView, storeFoldedGroups, storeLibraryView } from "./library-view";
import { LibraryViewMenu } from "./LibraryViewMenu";
import { LibrarySection } from "./LibrarySection";
import type { PlayQueue } from "./play-queue";

/** A child of the clip grid, in the order the grid lays them out. */
type LibraryItem =
   | { type: "folder"; key: string; path: string }
   | { type: "group"; key: string; group: ClipGroup; open: boolean }
   | { type: "clip"; key: string; clip: Clip }
   | { type: "pending"; key: string; index: number }
   | { type: "saving"; key: string; saving: SavingClip };
const itemKey = (item: LibraryItem) => item.key;
const itemKind = (item: LibraryItem): GridItemKind => (item.type === "group" ? "header" : item.type === "pending" ? "placeholder" : "card");

/** "minute", "2 minutes", "90 seconds": how a clip length reads in a sentence. */
function spokenLength(seconds: number): string {
   if (seconds === 60) return "minute";
   return seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;
}

/**
 * Reads the live save binding and clip length, so it stays true after either changes. "Up to",
 * because replay memory or a capture that only just started can hold less than the full length.
 */
function saveHint(binding: string, clipSeconds: number, mac: boolean): string {
   const length = spokenLength(clipSeconds);
   return binding
      ? `Press ${formatBinding(binding, mac)} while capturing to save up to the last ${length}.`
      : `Use Save clip on the Capture page to keep up to the last ${length}.`;
}

/** The clip just left in the player, and how far into it playback was, from 0 to 1. */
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
   /** Opens the player on a clip that is still saving. */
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
   const headingElement = useRef<HTMLElement>(null);
   const collectionHeaderElement = useRef<HTMLDivElement>(null);
   useLayoutEffect(() => {
      const heading = headingElement.current;
      if (!heading) return;
      const measure = () => {
         const height = heading.getBoundingClientRect().height;
         if (height) heading.parentElement?.style.setProperty("--library-heading-height", `${height}px`);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(heading);
      return () => observer.disconnect();
   }, []);
   useLayoutEffect(() => {
      const header = collectionHeaderElement.current;
      if (!header) return;
      const measure = () => {
         const height = header.getBoundingClientRect().height;
         if (height) header.parentElement?.style.setProperty("--collection-header-height", `${height}px`);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(header);
      return () => observer.disconnect();
   }, []);
   // How many placeholders fill the viewport.
   const [placeholderFit, setPlaceholderFit] = useState(8);
   const [view, setView] = useState<"grid" | "list">(() => {
      try {
         return localStorage.getItem("acroclip.library.view") === "list" ? "list" : "grid";
      } catch {
         return "grid";
      }
   });
   const [gridMetrics, setGridMetrics] = useState({ width: 0, gap: 18 });
   const [thumbnailSizes, setThumbnailSizes] = useState(() => ({ grid: readThumbnailSize("grid"), list: readThumbnailSize("list") }));
   const gridScale = gridZoomRange(gridMetrics.width, gridMetrics.gap, thumbnailSizes.grid);
   const listSizing = useThumbnailSize(layout, thumbnailSizes.list, visible && view === "list");
   const resizeThumbnails = (size: number) => {
      const next = Math.max(view === "grid" ? 220 : 80, Math.min(view === "grid" ? 440 : 192, size));
      setThumbnailSizes((current) => ({ ...current, [view]: next }));
      try {
         localStorage.setItem(`acroclip.library.scale.${view}`, String(next));
      } catch {
         /* Scaling still works without storage. */
      }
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
   useEffect(() => {
      try {
         localStorage.setItem("acroclip.library.view", view);
      } catch {
         /* The view still works when storage is unavailable. */
      }
   }, [view]);
   useLayoutEffect(() => {
      const node = scrollArea.current;
      if (!node || !visible) return;
      const observer = new ResizeObserver(([entry]) => {
         if (!entry || entry.contentRect.width < 1) return;
         const { width, height } = entry.contentRect;
         if (view === "list") {
            setGridMetrics((current) => (current.width === width ? current : { ...current, width }));
            // A row is its 16:9 thumbnail plus padding, its border and the gap below it.
            setPlaceholderFit(Math.max(1, Math.ceil(height / ((thumbnailSizes.list * 9) / 16 + 23))));
            return;
         }
         const gridElement = node.querySelector<HTMLElement>(".clip-grid");
         const gap = gridElement ? Number.parseFloat(getComputedStyle(gridElement).columnGap) || 0 : 18;
         setGridMetrics((current) => (current.width === width && current.gap === gap ? current : { width, gap }));
         const columns = Math.max(1, Math.floor((width + gap) / (thumbnailSizes.grid + gap)));
         // A card is its 16:9 thumbnail plus the title and details under it.
         const cardHeight = (((width - (columns - 1) * gap) / columns) * 9) / 16 + 56;
         setPlaceholderFit(columns * Math.max(1, Math.ceil(height / (cardHeight + gap))));
      });
      observer.observe(node);
      return () => observer.disconnect();
   }, [visible, view, thumbnailSizes]);
   const sidebar = usePaneSize(layout, { key: "library.sidebar", initial: 275, min: 200, max: 400, reserve: 440, axis: "x" });
   const pending = state.collectionStatus.phase === "loading" || state.collectionStatus.phase === "refreshing";
   const unavailable = state.collectionStatus.phase === "error";
   const initial = state.collectionStatus.phase === "loading" && !state.clips.length;
   const collectionRoot = state.collectionStatus.root || state.preferences.collection;
   // Asking for the Open with apps early has them ready by the time a clip's menu opens.
   const sampleClip = state.clips.find((clip) => !clip.originalMissing)?.path;
   useEffect(() => {
      if (visible && sampleClip) void loadOpenWith(sampleClip).catch(() => undefined);
   }, [visible, sampleClip]);
   // Main follows file changes while the window is shown. Opening the library checks once more.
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
   const search = query.toLowerCase();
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
   const [moveRequest, setMoveRequest] = useState<{ kind: "clip"; id: string } | { kind: "folder"; path: string } | null>(null);
   const [folderContext, setFolderContext] = useState<(ContextMenuRequest & { path: string; origin: "tree" | "tile" }) | null>(null);
   const moveClip = useCallback((id: string) => setMoveRequest({ kind: "clip", id }), []);
   const [libraryView] = useState(readLibraryView);
   const [sort, setSort] = useState<LibrarySort>(libraryView.sort);
   const [grouping, setGrouping] = useState<LibraryGrouping>(libraryView.grouping);
   useEffect(() => storeLibraryView(sort, grouping), [sort, grouping]);
   const [folded, setFolded] = useState(readFoldedGroups);
   useEffect(() => storeFoldedGroups(folded), [folded]);
   const applicationColors = useApplicationColors(state.applicationIcons, visible);
   const selectedApplicationColor = filter.startsWith("source:") ? applicationColors[filter.slice(7)] : undefined;
   const [contextMenu, setContextMenu] = useState<(ContextMenuRequest & { clipId: string }) | null>(null);
   const [categoryContextMenu, setCategoryContextMenu] = useState<(ContextMenuRequest & { categoryId: string }) | null>(null);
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
      for (const clip of state.clips)
         if (appKeys.has(clip.id) && clip.source.trim() && clip.source.trim().toLowerCase() !== "unknown") {
            const id = appKeys.get(clip.id)!;
            if (!apps.has(id)) apps.set(id, { id, name: normalizeApplicationLabel(clip.source), icon: state.applicationIcons[id] });
         }
      for (const game of addedApplications) apps.set(game.id, { ...game, icon: state.applicationIcons[game.id] });
      return [...apps.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
   }, [state.clips, state.applicationIcons, appKeys, addedApplications]);
   useEffect(() => {
      if (filter.startsWith("source:") && !sources.some((source) => `source:${source.id}` === filter)) setFilter("all");
      if (filter.startsWith("category:") && !state.categories.some((category) => `category:${category.id}` === filter)) setFilter("all");
   }, [filter, sources, state.categories]);
   const folderPath = filter.startsWith("folder:") ? filter.slice(7) : null;
   const collectionFolders = useMemo(() => summarizeFolders(state.clips, ""), [state.clips]);
   const folderSearch = folderPath === null ? "" : search;
   const folderStats = useMemo(
      () => (folderSearch ? summarizeFolders(state.clips, folderSearch) : collectionFolders),
      [state.clips, folderSearch, collectionFolders]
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
   const [sectionOrder, setSectionOrder] = useState<string[]>(() => {
      try {
         const stored: unknown = JSON.parse(localStorage.getItem("acroclip.library.sections") ?? "null");
         return Array.isArray(stored) && stored.every((id): id is string => typeof id === "string") ? stored : [];
      } catch {
         return [];
      }
   });
   const populatedSections = useMemo(
      () => ({ tags: state.categories.length > 0, applications: sources.length > 0, folders: folders.length > 0 }),
      [state.categories.length, sources.length, folders.length]
   );
   useEffect(() => {
      try {
         localStorage.setItem("acroclip.library.sections", JSON.stringify(sectionOrder));
      } catch {
         /* Ordering still works for this session. */
      }
   }, [sectionOrder]);
   const sections = useMemo(() => orderLibrarySections(populatedSections, sectionOrder), [populatedSections, sectionOrder]);
   // Pages in sidebar order, so moving to one further down slides the content up, like Settings. Folders follow the tree.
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
   const content = useRef<HTMLDivElement>(null);
   useDirectionalContent(content, filter, pageOrder.indexOf(filter), visible, collectionRoot, "y");
   const [collapsedSections, setCollapsedSections] = useState<string[]>(() => {
      try {
         // Folders start folded, since the folder tree is long and the filters above it are what most visits need.
         const saved = localStorage.getItem("acroclip.library.collapsed");
         if (saved === null) return ["folders"];
         const stored: unknown = JSON.parse(saved);
         return Array.isArray(stored) && stored.every((id): id is string => typeof id === "string") ? stored : ["folders"];
      } catch {
         return ["folders"];
      }
   });
   useEffect(() => {
      try {
         localStorage.setItem("acroclip.library.collapsed", JSON.stringify(collapsedSections));
      } catch {
         /* Folding still works for this session. */
      }
   }, [collapsedSections]);
   useEffect(() => {
      if (state.collectionStatus.phase !== "ready") return;
      setCollapsedSections((current) => {
         const next = current.filter((id) => sections.some((section) => section.id === id && !section.empty));
         return next.length === current.length ? current : next;
      });
   }, [sections, state.collectionStatus.phase]);
   const sectionOpen = (id: LibrarySectionId) => !populatedSections[id] || !collapsedSections.includes(id);
   const reorderSection = (id: string, beforeId: string | null) => {
      const section = sections.find((item) => item.id === id);
      if (!section) return;
      const next = sections.map((item) => item.id).filter((value) => value !== section.id);
      const at = beforeId === null ? next.length : next.findIndex((value) => value === beforeId);
      next.splice(at < 0 ? next.length : at, 0, section.id);
      setSectionOrder(next);
   };
   const folderDropProps = (destination: string) => ({
      onDragOver: (event: DragEvent<HTMLElement>) => {
         if (!event.dataTransfer.types.includes(clipDragType)) return;
         event.preventDefault();
         event.stopPropagation();
         event.dataTransfer.dropEffect = "move";
         event.currentTarget.classList.add("clip-drop-active");
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
         if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
            event.currentTarget.classList.remove("clip-drop-active");
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
         event.currentTarget.classList.remove("clip-drop-active");
         if (!event.dataTransfer.types.includes(clipDragType)) return;
         event.preventDefault();
         event.stopPropagation();
         const id = readCollectionDrag(event.dataTransfer.getData(clipDragType), collectionRoot);
         if (!id || !state.clips.some((clip) => clip.id === id && !clip.originalMissing)) return;
         void run(async () => {
            const moved = await api.moveClip(id, destination);
            reportFeedback({ kind: "notice", message: moved ? "Clip moved" : "Clip is already in this folder", error: false });
         });
      },
   });
   // While searching, filters with nothing to find fade back, so the sidebar shows where the matches are.
   const hits = useMemo(() => (search ? searchHits(state.clips, search, appKeys, folders) : null), [state.clips, search, appKeys, folders]);
   const missed = (key: string) => (hits && !hits.has(key)) || undefined;
   const childFolders = useMemo(
      () => (folderPath === null ? [] : selectChildFolders(children.get(folderPath) ?? [], search, folderStats, sort)),
      [children, folderPath, search, folderStats, sort]
   );
   const clips = useMemo(
      () => selectLibraryClips(state.clips, { search, filter, folderPath, sort, applications: appKeys }),
      [state.clips, search, filter, folderPath, sort, appKeys]
   );
   // Grouping by what the current view already narrows to would only repeat it.
   const activeGrouping =
      (grouping === "application" && filter.startsWith("source:")) ||
      (grouping === "folder" && folderPath !== null) ||
      (grouping === "tag" && filter.startsWith("category:"))
         ? "none"
         : grouping;
   const groupingDay = activeGrouping === "date" ? new Date().setHours(0, 0, 0, 0) : 0;
   const groups = useMemo(
      () =>
         groupClips(clips, activeGrouping, sort, {
            now: new Date(groupingDay),
            application: (clip) => {
               const label = normalizeApplicationLabel(clip.source);
               const known = label.trim() && label.trim().toLowerCase() !== "unknown";
               return { key: appKeys.get(clip.id) ?? `label:${label.toLowerCase()}`, label: known ? label : "Other videos" };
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
   // The clips on screen, in the order they appear. Groups can change both.
   const shownClips = useMemo(
      () => (groups.length ? groups.flatMap((group) => (foldedKeys.has(group.key) ? [] : group.clips)) : clips),
      [groups, clips, foldedKeys]
   );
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
           : (discovery?.byFolder[folderPath] ?? (discovery?.complete ? 0 : undefined));
   // The skeleton never scrolls, so it holds a screenful at most: the clips found so far, or a guess of 24.
   const slots = Math.min(placeholderFit, discovery && discoveredCount !== undefined && (discovery.complete || discoveredCount > 0) ? discoveredCount : 24);
   const remainingSlots = discovering && !query && discoveredCount !== undefined ? Math.max(0, discoveredCount - clips.length) : 0;
   const showPlaceholders = discovering && !clips.length && !childFolders.length && !query;
   const grid = useRef<HTMLDivElement>(null);
   const arrivals = useArrivals(state.savingClips, state.clips, state.platform);
   // A clip on its way shows where it will land among ungrouped clips sorted by time, so it never jumps when it arrives.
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
   // A search that finds nothing keeps the last results for one fade, so they leave under the message instead of vanishing.
   const [heldItems, setHeldItems] = useState(items);
   const nextHeld = items.length || !query ? items : heldItems;
   if (nextHeld !== heldItems) setHeldItems(nextHeld);
   const searchEmptied = !!query && !items.length;
   const itemKeys = useMemo(() => new Set(items.map((item) => item.key)), [items]);
   // A new object whenever the layout can have changed, which is when cards may need to move.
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
   // Opening a clip hands the player this view as its queue: the same filter, search, sort and folds.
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
            dropProps={folderDropProps(item.path)}
            actions={folderMenu(item.path, "tile")}
            onOpen={(path) => setFilter(`folder:${path}`)}
            requestMenu={(path, element, left, top) => requestFolderMenu(path, "tile", element, left, top)}
         />
      ) : item.type === "group" ? (
         <h2 key={item.key} className="clip-group-header" data-layout-key={item.key}>
            <button className="clip-group-control" aria-expanded={item.open} onClick={() => toggleGroup(item.group.key)}>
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
   // The player may have moved on through the queue, so bring the clip it ended on into view.
   useLayoutEffect(() => {
      if (!visible || !justWatched) return;
      scrollArea.current?.querySelector(`[data-clip-id="${CSS.escape(justWatched.clipId)}"]`)?.scrollIntoView({ block: "nearest" });
   }, [visible, justWatched]);
   // A new tag remembers the clip it was started from, if any, and lands on it.
   const [editingCategory, setEditingCategory] = useState<Category | { clipId: string | undefined } | null>(null);
   const createCategory = useCallback((clipId?: string) => {
      setCollapsedSections((current) => current.filter((id) => id !== "tags"));
      setEditingCategory({ clipId });
   }, []);
   const removeCategory = async (id: string, name: string) => {
      if (
         await ask({
            title: `Delete ${name}?`,
            detail: "Deletes the tag. Clips and shareables are kept.",
            confirm: "Delete tag",
            danger: true,
         })
      ) {
         if (await run(() => api.category("delete", { id }))) setFilter("all");
      }
   };
   const followFolder = (previous: string, next: string) => {
      if (folderPath === previous || folderPath?.startsWith(`${previous}/`)) setFilter(`folder:${next}${folderPath.slice(previous.length)}`);
   };
   const createFolder = useCallback(
      async (parent: string) => {
         const name = await ask({ title: "New folder", initial: "", confirm: "Create" });
         if (typeof name !== "string" || !name) return;
         await run(async () => {
            setFilter(`folder:${await api.createFolder(parent, name)}`);
         });
      },
      [ask, run]
   );
   useLayoutEffect(() => {
      const command = (event: Event) => {
         const id = (event as CustomEvent<string>).detail;
         if (id === "search") searchInput.current?.focus();
         else if (id === "newCategory") setEditingCategory({ clipId: undefined });
         else if (id === "newFolder") void createFolder(folderPath ?? "");
         else if (id === "openClip" && shownClips[0]) openFromView(shownClips[0]);
         else if (id === "copyClipFile") {
            // Selected text keeps its usual copy.
            if (window.getSelection()?.toString()) return;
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
   }, [clips, shownClips, openFromView, createFolder, folderPath, run]);
   const renameFolder = async (path: string) => {
      const name = await ask({ title: "Rename folder", initial: path.split("/").at(-1)!, confirm: "Rename" });
      if (typeof name !== "string" || !name) return;
      await run(async () => followFolder(path, await api.renameFolder(path, name)));
   };
   const deleteFolder = (path: string) =>
      run(async () => {
         if (await api.deleteFolder(path)) {
            if (folderPath === path || folderPath?.startsWith(`${path}/`)) setFilter(`folder:${path.split("/").slice(0, -1).join("/")}`);
         }
      });
   const requestFolderMenu = (path: string, origin: "tree" | "tile", element: HTMLElement, left: number, top: number) =>
      setFolderContext({ path, origin, left, top, restoreFocus: element });
   const folderMenu = (path: string, origin: "tree" | "tile" | "heading") => (
      <Menu
         label={origin === "heading" ? "Folder actions" : `Actions for folder ${path}`}
         trigger={<MoreHorizontal size={16} />}
         contextRequest={folderContext?.path === path && folderContext.origin === origin ? folderContext : undefined}
         onContextClose={() => setFolderContext((current) => (current?.path === path && current.origin === origin ? null : current))}
      >
         <MenuItem onClick={() => void createFolder(path)}>
            <FolderPlus size={15} />
            New folder
         </MenuItem>
         {path && (
            <>
               <MenuItem onClick={() => void renameFolder(path)}>
                  <Pencil size={15} />
                  Rename folder
               </MenuItem>
               <MenuItem onClick={() => setMoveRequest({ kind: "folder", path })}>
                  <FolderInput size={15} />
                  Move to folder
               </MenuItem>
               <MenuItem danger onClick={() => void deleteFolder(path)}>
                  <Trash2 size={15} />
                  Delete folder
               </MenuItem>
            </>
         )}
      </Menu>
   );
   return (
      <div className="library-page" ref={layout}>
         <aside
            className="library-sidebar"
            style={{
               width: sidebar.size,
               ...(selectedCategory
                  ? { "--selection-background": categoryColors(selectedCategory.color).tint }
                  : selectedApplicationColor
                    ? { "--selection-background": `color-mix(in srgb, ${selectedApplicationColor} 18%, transparent)` }
                    : {}),
            }}
         >
            <div className="collection-drop" ref={collectionHeaderElement} {...folderDropProps("")}>
               <ContextHeader
                  className="collection-home"
                  label="Collection"
                  title={folderName(collectionRoot)}
                  icon={<Folder size={17} />}
                  hint={collectionRoot}
                  onTitleClick={() => setFilter("folder:")}
                  actions={
                     <Menu label="Collection actions" trigger={<MoreHorizontal size={17} />}>
                        <MenuItem onClick={() => void run(() => api.reveal(collectionRoot))}>
                           <FolderOpen size={15} />
                           Show in file manager
                        </MenuItem>
                        <MenuItem onClick={openSettings}>
                           <Folder size={15} />
                           Change folder
                        </MenuItem>
                     </Menu>
                  }
               />
            </div>
            <div className="sidebar-scroll moving-selection">
               <SelectionIndicator value={filter} />
               <SidebarTab
                  icon={<Grid2X2 size={17} />}
                  label="All clips"
                  rowAttributes={{ "data-search-miss": missed("all") }}
                  selected={filter === "all"}
                  onSelect={() => setFilter("all")}
                  count={initial ? "" : state.clips.length}
               />
               <MotionList items={sections} identity={collectionRoot} onReorder={reorderSection} followContentSize>
                  {(section) => {
                     const addLabel = section.id === "tags" ? "New tag" : section.id === "applications" ? "Add game" : "New collection folder";
                     const add = () => {
                        setCollapsedSections((current) => current.filter((id) => id !== section.id));
                        if (section.id === "tags") createCategory();
                        else if (section.id === "applications") openGames();
                        else void createFolder("");
                     };
                     const toggle = () =>
                        setCollapsedSections((current) =>
                           current.includes(section.id) ? current.filter((id) => id !== section.id) : [...current, section.id]
                        );
                     const index = sections.findIndex((item) => item.id === section.id);
                     return (
                        <LibrarySection
                           label={section.label}
                           empty={section.empty}
                           open={sectionOpen(section.id)}
                           toggle={toggle}
                           action={
                              <IconButton label={addLabel} onClick={add}>
                                 <Plus size={16} />
                              </IconButton>
                           }
                           menu={
                              <>
                                 <MenuItem onClick={add}>
                                    <Plus size={15} />
                                    {addLabel}
                                 </MenuItem>
                                 {!section.empty && (
                                    <MenuItem onClick={toggle}>
                                       {sectionOpen(section.id) ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
                                       {sectionOpen(section.id) ? "Collapse" : "Expand"}
                                    </MenuItem>
                                 )}
                                 <div className="menu-separator" role="separator" />
                                 <MenuItem disabled={index <= 0} onClick={() => reorderSection(section.id, sections[index - 1]?.id ?? null)}>
                                    <ArrowUp size={15} />
                                    Move up
                                 </MenuItem>
                                 <MenuItem
                                    disabled={index < 0 || index >= sections.length - 1}
                                    onClick={() => reorderSection(section.id, sections[index + 2]?.id ?? null)}
                                 >
                                    <ArrowDown size={15} />
                                    Move down
                                 </MenuItem>
                              </>
                           }
                        >
                           {section.id === "tags" ? (
                              <>
                                 <MotionList
                                    items={state.categories}
                                    visible={sectionOpen("tags")}
                                    identity={collectionRoot}
                                    onReorder={(id, beforeId) => run(() => api.reorderCategory(id, beforeId))}
                                 >
                                    {(item) => (
                                       <SidebarTab
                                          key={item.id}
                                          className="category-item"
                                          rowAttributes={{
                                             "data-empty": !summary.categories.get(item.id) || undefined,
                                             "data-search-miss": missed(`category:${item.id}`),
                                             onContextMenu: (event) => {
                                                event.preventDefault();
                                                setCategoryContextMenu({
                                                   categoryId: item.id,
                                                   left: event.clientX,
                                                   top: event.clientY,
                                                   restoreFocus: event.currentTarget.querySelector("button") ?? event.currentTarget,
                                                });
                                             },
                                          }}
                                          icon={<CategoryMark category={item} />}
                                          label={item.name}
                                          selected={filter === `category:${item.id}`}
                                          tabStyle={categoryStyle(item.color)}
                                          onSelect={() => setFilter(`category:${item.id}`)}
                                          count={summary.categories.get(item.id) ?? 0}
                                          actions={
                                             <Menu
                                                label={`Actions for ${item.name}`}
                                                trigger={<MoreHorizontal size={14} />}
                                                contextRequest={categoryContextMenu?.categoryId === item.id ? categoryContextMenu : undefined}
                                                onContextClose={() => setCategoryContextMenu((current) => (current?.categoryId === item.id ? null : current))}
                                             >
                                                <MenuItem onClick={() => setEditingCategory(item)}>
                                                   <Pencil size={14} />
                                                   Edit tag
                                                </MenuItem>
                                                <div className="menu-separator" role="separator" />
                                                <MenuItem
                                                   disabled={state.categories.indexOf(item) <= 0}
                                                   onClick={() =>
                                                      void run(() =>
                                                         api.reorderCategory(item.id, state.categories[state.categories.indexOf(item) - 1]?.id ?? null)
                                                      )
                                                   }
                                                >
                                                   <ArrowUp size={14} />
                                                   Move up
                                                </MenuItem>
                                                <MenuItem
                                                   disabled={state.categories.indexOf(item) >= state.categories.length - 1}
                                                   onClick={() =>
                                                      void run(() =>
                                                         api.reorderCategory(item.id, state.categories[state.categories.indexOf(item) + 2]?.id ?? null)
                                                      )
                                                   }
                                                >
                                                   <ArrowDown size={14} />
                                                   Move down
                                                </MenuItem>
                                                <MenuItem danger onClick={() => void removeCategory(item.id, item.name)}>
                                                   <Trash2 size={14} />
                                                   Delete tag
                                                </MenuItem>
                                             </Menu>
                                          }
                                       />
                                    )}
                                 </MotionList>
                              </>
                           ) : section.id === "applications" ? (
                              <>
                                 <MotionList items={sources} identity={collectionRoot} visible={sectionOpen("applications")}>
                                    {(source) => (
                                       <SidebarTab
                                          key={source.id}
                                          className="application-row"
                                          rowAttributes={{
                                             "data-empty": !applicationCounts.get(source.id) || undefined,
                                             "data-search-miss": missed(`source:${source.id}`),
                                          }}
                                          tabClassName="application-filter"
                                          tabStyle={{ "--application-color": applicationColors[source.id] } as CSSProperties}
                                          icon={<ApplicationIcon src={source.icon} size={16} />}
                                          label={source.name}
                                          selected={filter === `source:${source.id}`}
                                          onSelect={() => setFilter(`source:${source.id}`)}
                                          count={applicationCounts.get(source.id) ?? 0}
                                       />
                                    )}
                                 </MotionList>
                              </>
                           ) : (
                              <>
                                 {folders.length > 0 && (
                                    <FolderTree
                                       visible={sectionOpen("folders")}
                                       dropProps={folderDropProps}
                                       childrenByParent={children}
                                       counts={collectionFolders}
                                       missed={(path) => !!missed(`folder:${path}`)}
                                       selected={folderPath}
                                       onSelect={(path) => setFilter(`folder:${path}`)}
                                       renderActions={(path) => folderMenu(path, "tree")}
                                       requestMenu={(path, element, left, top) => requestFolderMenu(path, "tree", element, left, top)}
                                    />
                                 )}
                              </>
                           )}
                        </LibrarySection>
                     );
                  }}
               </MotionList>
            </div>
         </aside>
         <PaneDivider label="Library sidebar width" pane={sidebar} />
         <div className="library-content" ref={content} style={{ "--grid-thumbnail-size": `${thumbnailSizes.grid}px` } as CSSProperties}>
            <header className="library-heading" ref={headingElement}>
               <div>
                  <div className="library-title-line">
                     <h1>{heading}</h1>
                     {folderPath !== null && folderMenu(folderPath, "heading")}
                  </div>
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
               </div>
               <div className="library-tools">
                  <span className="library-refresh-status">
                     {unavailable && (
                        <IconButton label={`Collection refresh failed: ${state.collectionStatus.error}. Retry`} onClick={() => void run(() => api.refresh())}>
                           <AlertCircle size={16} />
                        </IconButton>
                     )}
                  </span>
                  <LibraryViewMenu sort={sort} grouping={grouping} onSort={setSort} onGroup={setGrouping} />
                  <SearchInput label="Search clips" value={query} onChange={setQuery} inputRef={searchInput} />
               </div>
            </header>
            <div className="library-scroll" ref={scrollArea} aria-busy={pending}>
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
                        <Empty floating icon={<SearchX size={38} />} title={noMatchTitle(query)} detail="Search looks at clip, application and folder names." />
                     )}
                  </>
               ) : pending ? null : unavailable ? (
                  <Empty icon={<FolderX size={38} />} title="Can't open the collection folder" detail="It may have moved, or its drive is disconnected.">
                     <Button onClick={() => void run(() => api.refresh())}>Retry</Button>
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
                           ? dailyLine(emptyTitles.folder, "folder")
                           : selectedCategory
                             ? `Nothing tagged ${selectedCategory.name}`
                             : filter.startsWith("source:")
                               ? "No clips from this application"
                               : dailyLine(emptyTitles.library, "library")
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
         {moveRequest && (
            <MoveDialog
               title={moveRequest.kind === "folder" ? `Move ${moveRequest.path.split("/").at(-1)}` : "Move clip"}
               folders={folders}
               initial={moveRequest.kind === "folder" ? moveRequest.path.split("/").slice(0, -1).join("/") : (folderPath ?? "")}
               excluded={moveRequest.kind === "folder" ? moveRequest.path : undefined}
               close={() => setMoveRequest(null)}
               submit={async (destination) => {
                  if (moveRequest.kind === "folder") {
                     const next = await api.moveFolder(moveRequest.path, destination);
                     if (next === null) return;
                     followFolder(moveRequest.path, next);
                     reportFeedback({ kind: "notice", message: "Folder moved", error: false });
                  } else {
                     const moved = await api.moveClip(moveRequest.id, destination);
                     reportFeedback({ kind: "notice", message: moved ? "Clip moved" : "Clip is already in this folder", error: false });
                  }
               }}
            />
         )}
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
