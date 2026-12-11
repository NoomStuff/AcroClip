import { normalizeApplicationLabel } from "../../shared/application-label";
import type { GameCandidate } from "../../shared/types";

export const applicationKey = (app: Pick<GameCandidate, "executable" | "id">): string => (app.executable || app.id).replaceAll("\\", "/").toLowerCase();

// Windows runs Store apps inside this host, so picking it captures the host instead of the app.
const hosts = new Set(["applicationframehost.exe"]);

export function applicationChoices(candidates: readonly GameCandidate[]): GameCandidate[] {
   const seen = new Set<string>();
   return candidates.filter((app) => {
      const key = applicationKey(app);
      if (seen.has(key) || hosts.has(key.split("/").at(-1)!)) return false;
      seen.add(key);
      return true;
   });
}

export function applicationChoiceName(app: GameCandidate): string {
   return app.applicationName ?? app.gameName ?? normalizeApplicationLabel(app.name);
}
