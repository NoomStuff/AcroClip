import type { AudioTrack } from "./types";

/** A recorded source with its own track, next to the Master track that mixes them. */
export interface SourceTrack {
   index: number;
   title: string;
   /** A source that repeats another one, like the same speakers twice, keeps its own track outside Master. */
   inMaster: boolean;
}

/** The sources of a clip laid out like AcroClip records: Master first, then one track per source. Only the sound itself can prove it. */
export function sourceTracks([master, ...sources]: readonly AudioTrack[]): SourceTrack[] {
   if (master?.title !== "Master" || master.codec !== "aac" || !sources.length) return [];
   return sources.map(({ index, title }) => ({ index, title, inMaster: true }));
}

/** The tracks that make up Master once the sources in `off` are left out. None of them leaves a clip without audio. */
export function masterTracks(sources: readonly SourceTrack[], off: readonly number[]): number[] {
   const kept = sources.filter((source) => !off.includes(source.index));
   const mixed = kept.filter((source) => source.inMaster);
   return (mixed.length ? mixed : kept).map((source) => source.index);
}
