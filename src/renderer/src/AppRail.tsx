import { memo } from "react";
import { ChartNoAxesColumn, LibraryBig, Play, Settings as Gear, Video } from "lucide-react";
import type { AppPage } from "./navigation-history";
import { SelectionIndicator } from "./SelectionIndicator";

const mainPages = [
   { id: "recording", title: "Capture", icon: Video },
   { id: "library", title: "Library", icon: LibraryBig },
   { id: "viewer", title: "Player", icon: Play },
] as const;
const statsPage = { id: "stats", title: "Stats", icon: ChartNoAxesColumn } as const;
const settingsPage = { id: "settings", title: "Settings", icon: Gear } as const;
type RailPage = (typeof mainPages)[number] | typeof statsPage | typeof settingsPage;

export const pageTitle = (page: AppPage) => [...mainPages, statsPage, settingsPage].find((item) => item.id === page)?.title;

export const AppRail = memo(function AppRail({
   page,
   hasStats,
   inert,
   select,
}: {
   page: AppPage;
   hasStats: boolean;
   inert: boolean;
   select: (page: AppPage) => void;
}) {
   const group = (pages: readonly RailPage[]) => (
      <div className="rail-main">
         {pages.map((item) => (
            <button
               key={item.id}
               data-tooltip={item.title}
               data-tooltip-side="right"
               aria-label={item.title}
               aria-current={page === item.id ? "page" : undefined}
               className={`rail-button ${page === item.id ? "selected" : ""}`}
               onClick={() => select(item.id)}
            >
               <span className="rail-marker" aria-hidden="true" />
               <item.icon size={23} strokeWidth={1.65} />
               <span>{item.title}</span>
            </button>
         ))}
      </div>
   );
   return (
      <nav className="moving-selection rail" aria-label="Main navigation" inert={inert}>
         <SelectionIndicator value={page} />
         {group(mainPages)}
         {group(hasStats ? [statsPage, settingsPage] : [settingsPage])}
      </nav>
   );
});
