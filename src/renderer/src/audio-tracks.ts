interface ToggleableTrack {
   enabled: boolean;
}
export interface AudioTrackToggles {
   readonly length: number;
   readonly [index: number]: ToggleableTrack | undefined;
}

// Needs the main process to enable Chromium's AudioVideoTracks feature.
export const nativeAudioTracks = typeof HTMLMediaElement !== "undefined" && "audioTracks" in HTMLMediaElement.prototype;

export function mediaAudioTracks(media: HTMLMediaElement): AudioTrackToggles | undefined {
   return (media as HTMLMediaElement & { audioTracks?: AudioTrackToggles }).audioTracks;
}

export function selectAudioTracks(list: AudioTrackToggles | undefined, tracks: readonly { index: number }[], selected: readonly number[]): boolean {
   if (!list || list.length !== tracks.length) return false;
   const wanted = tracks.map((track) => selected.includes(track.index));
   // Enable before disabling, so playback never passes through a moment without audio.
   for (const enable of [true, false])
      for (const [ordinal, item] of Array.from({ length: list.length }, (_, index) => list[index]).entries())
         if (item && wanted[ordinal] === enable && item.enabled !== enable) item.enabled = enable;
   return true;
}
