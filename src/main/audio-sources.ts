import type { AdditionalAudioSource, GameCandidate } from "../shared/types";

// Squirrel apps like Discord move to a new version folder on every update, so the path matches any version.
function unversioned(executable: string): string {
   return executable
      .replaceAll("\\", "/")
      .split("/")
      .map((part, index, parts) => (index < parts.length - 1 && /^(?:app-|v)?\d+(?:\.\d+)+$/i.test(part) ? "*" : part))
      .join("/")
      .toLowerCase();
}
// Window IDs change when an app restarts, so the executable is the saved binding.
// A closed app is never bound to another process or to desktop audio.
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
