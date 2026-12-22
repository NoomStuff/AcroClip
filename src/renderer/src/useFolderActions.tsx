import { useCallback, useEffect, useMemo, useState } from "react";
import type { DragEvent, ReactNode } from "react";
import { FolderInput, FolderPlus, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type { Clip } from "../../shared/types";
import { clipDragType, readCollectionDrag } from "./clip-drag";
import type { Ask } from "./Dialog";
import { api, reportFeedback } from "./desktop";
import { countClips } from "./format";
import { parentFolder } from "./library-index";
import { reportLocation } from "./navigation-history";
import type { Run } from "./desktop";
import { MoveDialog } from "./MoveDialog";
import { Menu, MenuItem } from "./Menu";
import type { ContextMenuRequest } from "./Menu";

type MenuOrigin = "tree" | "tile" | "heading";
type MoveRequest = { kind: "clips"; ids: string[] } | { kind: "folder"; path: string };

export interface FolderActions {
   menu: (path: string, origin: MenuOrigin) => ReactNode;
   requestMenu: (path: string, origin: Exclude<MenuOrigin, "heading">, element: HTMLElement, left: number, top: number) => void;
   dropProps: (destination: string) => {
      onDragOver: (event: DragEvent<HTMLElement>) => void;
      onDragLeave: (event: DragEvent<HTMLElement>) => void;
      onDrop: (event: DragEvent<HTMLElement>) => void;
   };
   create: (parent: string) => Promise<void>;
}

async function moveInto(ids: readonly string[], destination: string): Promise<void> {
   const moved = await api.moveClips([...ids], destination);
   const message =
      ids.length === 1
         ? moved
            ? "Clip moved"
            : "Clip is already in this folder"
         : moved
           ? `${countClips(moved)} moved`
           : "These clips are already in this folder";
   reportFeedback({ kind: "notice", message, error: false });
}

/** Folder menus, drops and moves, shared by the sidebar tree, folder tiles and the folder heading. */
export function useFolderActions({
   ask,
   run,
   clips,
   folders,
   collectionRoot,
   ready,
   folderPath,
   setFilter,
   draggedWith,
}: {
   ask: Ask;
   run: Run;
   clips: readonly Clip[];
   folders: string[];
   collectionRoot: string;
   /** Whether `folders` is complete, so a folder that isn't in it is gone. */
   ready: boolean;
   folderPath: string | null;
   setFilter: (filter: string) => void;
   /** Every clip that moves when this one is dropped on a folder. */
   draggedWith: (id: string) => readonly string[];
}): { actions: FolderActions; moveClips: (ids: string[]) => void; dialog: ReactNode; relocating: boolean } {
   const [moveRequest, setMoveRequest] = useState<MoveRequest | null>(null);
   const [context, setContext] = useState<(ContextMenuRequest & { path: string; origin: MenuOrigin }) | null>(null);
   const [relocating, setRelocating] = useState(false);
   /** Renames or moves a folder and stays in it. The folder list can lose the old path before the new one is known. */
   const relocate = useCallback(
      async (path: string, change: () => Promise<string | null>): Promise<boolean> => {
         setRelocating(true);
         try {
            const next = await change();
            if (next === null) return false;
            if (folderPath === path || folderPath?.startsWith(`${path}/`)) setFilter(`folder:${next}${folderPath.slice(path.length)}`);
            return true;
         } finally {
            setRelocating(false);
         }
      },
      [folderPath, setFilter]
   );
   useEffect(() => {
      if (!ready || relocating || !folderPath || folders.includes(folderPath)) return;
      let parent = folderPath;
      do parent = parentFolder(parent);
      while (parent && !folders.includes(parent));
      reportLocation("library", `folder:${parent}`, true);
      setFilter(`folder:${parent}`);
   }, [ready, relocating, folderPath, folders, setFilter]);
   const create = useCallback(
      async (parent: string) => {
         const name = await ask({ title: "New folder", initial: "", confirm: "Create", icon: FolderPlus });
         if (typeof name !== "string" || !name) return;
         await run(async () => {
            setFilter(`folder:${await api.createFolder(parent, name)}`);
         });
      },
      [ask, run, setFilter]
   );
   const actions = useMemo((): FolderActions => {
      const rename = async (path: string) => {
         const name = await ask({ title: "Rename folder", initial: path.split("/").at(-1)!, confirm: "Rename", icon: Pencil });
         if (typeof name !== "string" || !name) return;
         await run(() => relocate(path, () => api.renameFolder(path, name)));
      };
      const remove = (path: string) =>
         run(async () => {
            if (await api.deleteFolder(path)) {
               if (folderPath === path || folderPath?.startsWith(`${path}/`)) setFilter(`folder:${path.split("/").slice(0, -1).join("/")}`);
            }
         });
      return {
         create,
         requestMenu: (path, origin, element, left, top) => setContext({ path, origin, left, top, restoreFocus: element }),
         menu: (path, origin) => (
            <Menu
               label={origin === "heading" ? "Folder actions" : `Actions for folder ${path}`}
               trigger={<MoreHorizontal size={16} />}
               contextRequest={context?.path === path && context.origin === origin ? context : undefined}
               onContextClose={() => setContext((current) => (current?.path === path && current.origin === origin ? null : current))}
            >
               <MenuItem onClick={() => void create(path)}>
                  <FolderPlus size={15} />
                  New folder
               </MenuItem>
               {path && (
                  <>
                     <MenuItem onClick={() => void rename(path)}>
                        <Pencil size={15} />
                        Rename folder
                     </MenuItem>
                     <MenuItem onClick={() => setMoveRequest({ kind: "folder", path })}>
                        <FolderInput size={15} />
                        Move to folder
                     </MenuItem>
                     <MenuItem danger onClick={() => void remove(path)}>
                        <Trash2 size={15} />
                        Delete folder
                     </MenuItem>
                  </>
               )}
            </Menu>
         ),
         dropProps: (destination) => ({
            onDragOver: (event) => {
               if (!event.dataTransfer.types.includes(clipDragType)) return;
               event.preventDefault();
               event.stopPropagation();
               event.dataTransfer.dropEffect = "move";
               event.currentTarget.classList.add("clip-drop-active");
            },
            onDragLeave: (event) => {
               if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
                  event.currentTarget.classList.remove("clip-drop-active");
            },
            onDrop: (event) => {
               event.currentTarget.classList.remove("clip-drop-active");
               if (!event.dataTransfer.types.includes(clipDragType)) return;
               event.preventDefault();
               event.stopPropagation();
               const id = readCollectionDrag(event.dataTransfer.getData(clipDragType), collectionRoot);
               if (!id || !clips.some((clip) => clip.id === id && !clip.originalMissing)) return;
               void run(() => moveInto(draggedWith(id), destination));
            },
         }),
      };
   }, [ask, run, clips, collectionRoot, folderPath, setFilter, relocate, create, context, draggedWith]);
   const moveClips = useCallback((ids: string[]) => setMoveRequest({ kind: "clips", ids }), []);
   const dialog = moveRequest && (
      <MoveDialog
         title={
            moveRequest.kind === "folder"
               ? `Move ${moveRequest.path.split("/").at(-1)}`
               : moveRequest.ids.length === 1
                 ? "Move clip"
                 : `Move ${countClips(moveRequest.ids.length)}`
         }
         folders={folders}
         initial={moveRequest.kind === "folder" ? moveRequest.path.split("/").slice(0, -1).join("/") : (folderPath ?? "")}
         excluded={moveRequest.kind === "folder" ? moveRequest.path : undefined}
         close={() => setMoveRequest(null)}
         submit={async (destination) => {
            if (moveRequest.kind === "folder") {
               if (await relocate(moveRequest.path, () => api.moveFolder(moveRequest.path, destination)))
                  reportFeedback({ kind: "notice", message: "Folder moved", error: false });
            } else await moveInto(moveRequest.ids, destination);
         }}
      />
   );
   return { actions, moveClips, dialog, relocating };
}
