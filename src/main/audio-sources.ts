import type { AdditionalAudioSource, GameCandidate } from "../shared/types";

/**
 * An executable with the version folders in its path left open. Squirrel apps like Discord run
 * from Discord\app-1.0.9270, and every update moves them to a new folder.
 */
function unversioned(executable: string): string {
   return executable
      .replaceAll("\\", "/")
      .split("/")
      .map((part, index, parts) => (index < parts.length - 1 && /^(?:app-|v)?\d+(?:\.\d+)+$/i.test(part) ? "*" : part))
      .join("/")
      .toLowerCase();
}
// A window ID can change after an application restarts. The executable remains
// the saved binding, and the current candidate supplies its verified PID.
// An application that isn't open keeps its track silent rather than holding up capture or the
// other meters. It is never bound to another process or to desktop audio instead.
export function resolveAudioSources(
   sources: AdditionalAudioSource[],
   candidates: GameCandidate[]
): { sources: Array<AdditionalAudioSource & { pid?: number }>; missing: AdditionalAudioSource[] } {
   const missing: AdditionalAudioSource[] = [];
   const resolved = sources.map((source) => {
      if (!source.enabled || source.kind !== "application") return { ...source };
      const running = candidates.filter((candidate) => candidate.pid > 0);
      const exact = running.filter((candidate) => candidate.executable === source.executable);
      const wanted = unversioned(source.executable);
      const matches = exact.length || !source.executable ? exact : running.filter((candidate) => unversioned(candidate.executable) === wanted);
      const target = matches.find((candidate) => candidate.id === source.sourceId) ?? matches.find((candidate) => candidate.foreground) ?? matches[0];
      if (!target) {
         missing.push(source);
         return { ...source, enabled: false };
      }
      return { ...source, sourceId: target.id, pid: target.pid };
   });
   return { sources: resolved, missing };
}

/**
 * Track issues, by source id, for application sources that weren't open when capture started. Where
 * capture attaches them once they open, the issue says so instead of asking for a restart.
 */
export function missingAudioIssues(missing: readonly Pick<AdditionalAudioSource, "id" | "name">[], attaches = false): Record<string, string> {
   return Object.fromEntries(
      missing.map((source) => [
         source.id,
         attaches
            ? `${source.name} isn't open. The track stays silent until it opens.`
            : `${source.name} isn't open, so the track stays silent. Restart capture after opening it.`,
      ])
   );
}
