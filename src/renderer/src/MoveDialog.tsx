import { useMemo, useState } from "react";
import { Folder, FolderInput } from "lucide-react";
import { DialogPanel } from "./Dialog";
import { groupFolders } from "./library-index";
import { FolderTree } from "./FolderTree";
import { SelectionIndicator } from "./SelectionIndicator";
import { SidebarTab } from "./SidebarTab";
import { Button } from "./ui";
import { describeError } from "./desktop";

export function MoveDialog({
   title,
   folders,
   initial,
   excluded,
   close,
   submit,
}: {
   title: string;
   folders: string[];
   initial: string;
   excluded?: string | undefined;
   close: () => void;
   submit: (destination: string) => Promise<void>;
}) {
   const [destination, setDestination] = useState(initial);
   const [busy, setBusy] = useState(false);
   const [error, setError] = useState("");
   const available = useMemo(
      () => groupFolders(excluded ? folders.filter((path) => path !== excluded && !path.startsWith(`${excluded}/`)) : folders),
      [folders, excluded]
   );
   const move = async () => {
      setBusy(true);
      setError("");
      try {
         await submit(destination);
         close();
      } catch (error) {
         setError(describeError(error));
      } finally {
         setBusy(false);
      }
   };
   return (
      <DialogPanel
         title={title}
         close={() => {
            if (!busy) close();
         }}
      >
         <div className="move-folders moving-selection" inert={busy}>
            <SelectionIndicator value={destination} />
            <SidebarTab icon={<Folder size={16} />} label="Collection" selected={destination === ""} onSelect={() => setDestination("")} />
            <FolderTree childrenByParent={available} selected={destination} onSelect={setDestination} />
         </div>
         <p className="move-destination">Moving to {destination || "Collection"}</p>
         {error && (
            <p className="danger" role="alert">
               {error}
            </p>
         )}
         <div className="dialog-actions">
            <Button disabled={busy} onClick={close}>
               Cancel
            </Button>
            <Button className="primary" disabled={busy || (!!excluded && initial === destination)} onClick={() => void move()}>
               <FolderInput size={16} />
               {busy ? "Moving…" : "Move here"}
            </Button>
         </div>
      </DialogPanel>
   );
}
