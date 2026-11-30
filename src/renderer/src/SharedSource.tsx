import type { CSSProperties } from "react";
import { AppWindow, LoaderCircle, Monitor, ScreenShare } from "lucide-react";
import type { CaptureSource } from "../../shared/types";
import { Button } from "./ui";

/**
 * A screen or window on a desktop that only shares what its own picker was told to. It stands in for
 * the source list, so it's one big button until something is chosen, and shows that choice after.
 */
export function SharedSource({
   source,
   selected,
   choosing,
   capturing,
   compact,
   select,
   choose,
   forget,
}: {
   source: CaptureSource;
   selected: boolean;
   choosing: boolean;
   capturing: boolean;
   /** Sits above windows AcroClip can list itself. */
   compact: boolean;
   select: () => void;
   /** `reuse` brings back the last choice where the desktop still can. */
   choose: (reuse: boolean) => void;
   forget: () => void;
}) {
   const what = source.kind === "screen" ? "screen" : "window";
   // A remembered screen comes back by itself. For a window that isn't open the desktop would ask, so that takes a click.
   const reconnect = source.picker === "remembered" && what === "window" && !capturing;
   const restoring = source.picker === "remembered" && what === "screen" && !capturing;
   const empty = choosing || reconnect || source.picker === "choose" || source.picker === "lost";
   const Icon = choosing ? LoaderCircle : empty ? ScreenShare : what === "screen" ? Monitor : AppWindow;
   const pixels = source.pixelSize;
   const [title, detail] = choosing
      ? ["Waiting for your choice", `Pick a ${what} in your desktop's list`]
      : reconnect
        ? ["Reconnect window", "The one you chose last"]
        : source.picker === "lost"
          ? [`Choose a ${what}`, `The last ${what} isn't available`]
          : empty
            ? [`Choose a ${what}`, "Your desktop shows the list"]
            : [source.name, restoring ? "Reconnecting" : pixels ? `${pixels.width} × ${pixels.height}` : "Shared by your desktop"];
   const body = (
      <>
         {/* Takes the shape of what's shared. */}
         <span className="shared-source-frame" style={pixels && !empty ? ({ "--shape": `${pixels.width} / ${pixels.height}` } as CSSProperties) : undefined}>
            <Icon strokeWidth={1.7} className={choosing ? "spin" : undefined} />
         </span>
         <span className="shared-source-copy">
            <strong>{title}</strong>
            <span>{detail}</span>
         </span>
      </>
   );
   return (
      <div className="shared-source" data-compact={compact || undefined} data-restoring={restoring || undefined}>
         {empty ? (
            <button
               data-list-control=""
               className="shared-source-tile shared-source-choose"
               aria-busy={choosing || undefined}
               disabled={choosing}
               onClick={() => choose(reconnect)}
            >
               {body}
            </button>
         ) : (
            <div className="shared-source-tile shared-source-chosen">
               <button data-list-control="" className="shared-source-body" aria-pressed={selected} disabled={selected && !compact} onClick={select}>
                  {body}
               </button>
               <div className="shared-source-actions">
                  <Button aria-label={`Choose another ${what}`} onClick={() => choose(false)}>
                     Change
                  </Button>
                  {!capturing && <Button onClick={forget}>Stop sharing</Button>}
               </div>
            </div>
         )}
      </div>
   );
}
