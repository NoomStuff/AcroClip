import { useEffect, useMemo, useState } from "react";
import { masterTracks, sourceTracks } from "../../shared/source-tracks";
import type { SourceTrack } from "../../shared/source-tracks";
import type { AudioTrack, Clip } from "../../shared/types";
import { api } from "./desktop";

const none: readonly never[] = [];

export interface TrimSourceChoice {
   /** The recording's tracks, which can be more than the clip has. */
   tracks: readonly AudioTrack[];
   /** The sources that can be left out. Empty hides the choice. */
   sources: readonly SourceTrack[];
   off: readonly number[];
   setOff: (off: readonly number[]) => void;
   /** Starts from the sources the clip leaves out now. */
   reset: () => void;
   changed: boolean;
   /** The tracks that sound like the trim will, or undefined for Master as it is. */
   heard: number[] | undefined;
}

/** Which sources a trim keeps, chosen on the clip's untrimmed recording. */
export function useTrimSources(clip: Clip | undefined, trimming: boolean): TrimSourceChoice {
   const sound = trimming ? clip?.untrimmed?.sound : undefined;
   const tracks = sound?.tracks ?? clip?.tracks ?? none;
   const [off, setOff] = useState<readonly number[]>(none);
   const [measured, setMeasured] = useState<{ clipId: string; sources: SourceTrack[] }>();
   const expected = useMemo(() => (trimming ? sourceTracks(tracks) : none), [trimming, tracks]);
   const measure = expected.length > 0 ? clip?.id : undefined;
   useEffect(() => {
      if (!measure) return;
      let current = true;
      const settle = (sources: SourceTrack[]) => current && setMeasured({ clipId: measure, sources });
      void api.trimSources(measure).then(settle, () => settle([]));
      return () => {
         current = false;
         setMeasured(undefined);
      };
   }, [measure]);
   // A clip that already leaves a source out has been measured before. Losing the choice now would quietly bring that source back.
   const known = measured && measured.clipId === measure && (measured.sources.length > 0 || !sound) ? measured.sources : undefined;
   const sources = known ?? expected;
   const chosen = sources.length ? off : none;
   const saved: readonly number[] = sound?.off ?? none;
   return {
      tracks,
      sources,
      off: chosen,
      setOff,
      reset: () => setOff(clip?.untrimmed?.sound?.off ?? none),
      changed: chosen.length !== saved.length || chosen.some((index) => !saved.includes(index)),
      heard: useMemo(() => (chosen.length ? masterTracks(sources, chosen) : undefined), [sources, chosen]),
   };
}
