import { memo, useRef, useState } from "react";
import type { CSSProperties, Dispatch, SetStateAction } from "react";
import { ArrowDown, ArrowUp, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, Grid2X2, HardDrive, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import type { Category } from "../../shared/types";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { categoryStyle } from "./category-color";
import type { Ask } from "./Dialog";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { FolderTree } from "./FolderTree";
import { folderName } from "./format";
import { useHeightVariable } from "./layout";
import type { LibrarySectionId, orderLibrarySections, summarizeFolders } from "./library-index";
import { LibrarySection } from "./LibrarySection";
import { MotionList } from "./MotionList";
import { SelectionIndicator } from "./SelectionIndicator";
import { SidebarTab } from "./SidebarTab";
import { ContextHeader, IconButton } from "./ui";
import { makeRoomEvent } from "./MakeRoom";
import { Menu, MenuItem } from "./Menu";
import type { ContextMenuRequest } from "./Menu";
import type { FolderActions } from "./useFolderActions";

interface LibrarySource {
   id: string;
   name: string;
   icon?: string | undefined;
}

export const LibrarySidebar = memo(function LibrarySidebar({
   width,
   selectionBackground,
   collectionRoot,
   filter,
   setFilter,
   clipCount,
   initial,
   hits,
   sections,
   reorderSection,
   collapsed,
   setCollapsed,
   categories,
   categoryCounts,
   sources,
   applicationCounts,
   applicationColors,
   folders,
   childrenByParent,
   folderCounts,
   folderPath,
   folderActions,
   createCategory,
   editCategory,
   openGames,
   openSettings,
   ask,
   run,
}: {
   width: number;
   selectionBackground: string | undefined;
   collectionRoot: string;
   filter: string;
   setFilter: (filter: string) => void;
   clipCount: number;
   initial: boolean;
   hits: ReadonlySet<string> | null;
   sections: ReturnType<typeof orderLibrarySections>;
   reorderSection: (id: string, beforeId: string | null) => void;
   collapsed: readonly string[];
   setCollapsed: Dispatch<SetStateAction<string[]>>;
   categories: Category[];
   categoryCounts: ReadonlyMap<string, number>;
   sources: LibrarySource[];
   applicationCounts: ReadonlyMap<string, number>;
   applicationColors: Record<string, string>;
   folders: readonly string[];
   childrenByParent: ReadonlyMap<string, readonly string[]>;
   folderCounts: ReturnType<typeof summarizeFolders>;
   folderPath: string | null;
   folderActions: FolderActions;
   createCategory: () => void;
   editCategory: (category: Category) => void;
   openGames: () => void;
   openSettings: () => void;
   ask: Ask;
   run: Run;
}) {
   const header = useRef<HTMLDivElement>(null);
   useHeightVariable(header, "--collection-header-height");
   const [categoryContextMenu, setCategoryContextMenu] = useState<(ContextMenuRequest & { categoryId: string }) | null>(null);
   const missed = (key: string) => (hits && !hits.has(key)) || undefined;
   const sectionOpen = (id: LibrarySectionId) => !!sections.find((section) => section.id === id)?.empty || !collapsed.includes(id);
   const removeCategory = async (id: string, name: string) => {
      if (
         !categoryCounts.get(id) ||
         (await ask({
            title: `Delete ${name}?`,
            detail: "Deletes the tag. Clips and shareables are kept.",
            confirm: "Delete tag",
            icon: Trash2,
            danger: true,
         }))
      ) {
         if (await run(() => api.category("delete", { id }))) setFilter("all");
      }
   };
   return (
      <aside className="library-sidebar" style={{ width, ...(selectionBackground ? { "--selection-background": selectionBackground } : {}) } as CSSProperties}>
         <div className="collection-drop fade-header" ref={header} {...folderActions.dropProps("")}>
            <ContextHeader
               className="collection-home"
               title={folderName(collectionRoot)}
               icon={<Folder size={18} />}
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
                     <MenuItem onClick={() => window.dispatchEvent(new CustomEvent(makeRoomEvent))}>
                        <HardDrive size={15} />
                        Free up space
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
               count={initial ? "" : clipCount}
            />
            <MotionList items={sections} identity={collectionRoot} onReorder={reorderSection} followContentSize>
               {(section) => {
                  const addLabel = section.id === "tags" ? "New tag" : section.id === "applications" ? "Add game" : "New collection folder";
                  const add = () => {
                     setCollapsed((current) => current.filter((id) => id !== section.id));
                     if (section.id === "tags") createCategory();
                     else if (section.id === "applications") openGames();
                     else void folderActions.create("");
                  };
                  const toggle = () =>
                     setCollapsed((current) => (current.includes(section.id) ? current.filter((id) => id !== section.id) : [...current, section.id]));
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
                           <MotionList
                              items={categories}
                              visible={sectionOpen("tags")}
                              identity={collectionRoot}
                              onReorder={(id, beforeId) => run(() => api.reorderCategory(id, beforeId))}
                           >
                              {(item) => {
                                 const position = categories.indexOf(item);
                                 return (
                                    <SidebarTab
                                       key={item.id}
                                       className="category-item"
                                       rowAttributes={{
                                          "data-empty": !categoryCounts.get(item.id) || undefined,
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
                                       count={categoryCounts.get(item.id) ?? 0}
                                       actions={
                                          <Menu
                                             label={`Actions for ${item.name}`}
                                             trigger={<MoreHorizontal size={14} />}
                                             contextRequest={categoryContextMenu?.categoryId === item.id ? categoryContextMenu : undefined}
                                             onContextClose={() => setCategoryContextMenu((current) => (current?.categoryId === item.id ? null : current))}
                                          >
                                             <MenuItem onClick={() => editCategory(item)}>
                                                <Pencil size={14} />
                                                Edit tag
                                             </MenuItem>
                                             <div className="menu-separator" role="separator" />
                                             <MenuItem
                                                disabled={position <= 0}
                                                onClick={() => void run(() => api.reorderCategory(item.id, categories[position - 1]?.id ?? null))}
                                             >
                                                <ArrowUp size={14} />
                                                Move up
                                             </MenuItem>
                                             <MenuItem
                                                disabled={position >= categories.length - 1}
                                                onClick={() => void run(() => api.reorderCategory(item.id, categories[position + 2]?.id ?? null))}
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
                                 );
                              }}
                           </MotionList>
                        ) : section.id === "applications" ? (
                           <MotionList items={sources} identity={collectionRoot} visible={sectionOpen("applications")}>
                              {(source) => (
                                 <SidebarTab
                                    key={source.id}
                                    rowAttributes={{
                                       "data-empty": !applicationCounts.get(source.id) || undefined,
                                       "data-search-miss": missed(`source:${source.id}`),
                                    }}
                                    tabClassName="application-filter"
                                    tabStyle={{ "--application-color": applicationColors[source.id] } as CSSProperties}
                                    icon={<ApplicationIcon src={source.icon} size={18} />}
                                    label={source.name}
                                    selected={filter === `source:${source.id}`}
                                    onSelect={() => setFilter(`source:${source.id}`)}
                                    count={applicationCounts.get(source.id) ?? 0}
                                 />
                              )}
                           </MotionList>
                        ) : (
                           folders.length > 0 && (
                              <FolderTree
                                 visible={sectionOpen("folders")}
                                 dropProps={folderActions.dropProps}
                                 childrenByParent={childrenByParent}
                                 counts={folderCounts}
                                 missed={(path) => !!missed(`folder:${path}`)}
                                 selected={folderPath}
                                 onSelect={(path) => setFilter(`folder:${path}`)}
                                 renderActions={(path) => folderActions.menu(path, "tree")}
                                 requestMenu={(path, element, left, top) => folderActions.requestMenu(path, "tree", element, left, top)}
                              />
                           )
                        )}
                     </LibrarySection>
                  );
               }}
            </MotionList>
         </div>
      </aside>
   );
});
