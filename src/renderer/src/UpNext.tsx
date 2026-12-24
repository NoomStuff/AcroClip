import type { Clip } from "../../shared/types";
import { age, formatTime } from "./format";
import { ViewerFold } from "./ViewerFold";
import { useThumbnailImage } from "./useThumbnailImage";

/** The clips the player goes on to, in the order of the library view they were opened from. */
export function UpNext({ clips, count, open }: { clips: readonly Clip[]; count: number; open: (clip: Clip) => void }) {
   return (
      <ViewerFold id="up-next" label="Up next" count={count}>
         <ol className="up-next">
            {clips.map((clip) => (
               <li key={clip.id}>
                  <UpNextRow clip={clip} open={open} />
               </li>
            ))}
         </ol>
      </ViewerFold>
   );
}

function UpNextRow({ clip, open }: { clip: Clip; open: (clip: Clip) => void }) {
   const thumbnail = useThumbnailImage(clip.thumbnail);
   return (
      <button className="up-next-row" onClick={() => open(clip)}>
         <span className="up-next-thumbnail">
            {thumbnail.src && <img src={thumbnail.src} alt="" decoding="async" data-ready={thumbnail.ready || undefined} onLoad={thumbnail.onLoad} />}
            {clip.duration > 0 && <span className="tabular">{formatTime(clip.duration)}</span>}
         </span>
         <span className="up-next-copy">
            <span data-tooltip={clip.name} data-tooltip-overflow="">
               {clip.name}
            </span>
            <small>{age(clip.createdAt)}</small>
         </span>
      </button>
   );
}
