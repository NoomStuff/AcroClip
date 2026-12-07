import { describe, expect, test, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameCatalog, selectGame, type DetectedGame } from "./games";
import type { GameCandidate } from "../shared/types";

const candidate = (id: string, patch: Partial<GameCandidate> = {}): GameCandidate => ({
   id,
   name: "Game window",
   executable: "C:/Games/demo/game.exe",
   pid: 123,
   foreground: false,
   fullscreen: false,
   ...patch,
});
const detected = (id: string, patch: Partial<GameCandidate> = {}): DetectedGame => ({ ...candidate(id, patch), gameId: id, gameName: id });
describe("automatic game selection", () => {
   test("follows another game only after it stays in front, so an alt-tab keeps the buffer", () => {
      const games = [detected("one"), detected("two", { foreground: true })];
      expect(selectGame(games, "one", new Map(), { id: "two", at: 10_000 }, 12_999)?.id).toBe("one");
      expect(selectGame(games, "one", new Map(), { id: "two", at: 10_000 }, 13_000)?.id).toBe("two");
      // Nothing to keep, so the game in front starts capture at once.
      expect(selectGame(games, null, new Map(), { id: "two", at: 10_000 }, 10_000)?.id).toBe("two");
      expect(selectGame([games[1]!], "one", new Map(), { id: "two", at: 10_000 }, 10_000)?.id).toBe("two");
   });
});

test("catalogue views use saved platform entries without downloading and share an in-flight local load", async () => {
   const folder = await mkdtemp(join(tmpdir(), "acroclip-game-list-"));
   const file = join(folder, "games.json");
   await writeFile(
      file,
      JSON.stringify({
         format: 2,
         updated: Date.now(),
         entries: [
            {
               id: "game",
               name: "Local game",
               executables: [
                  { name: ">demo/game.exe", os: "win32" },
                  { name: "game-helper.exe", os: "win32", is_launcher: true },
                  { name: "game-linux", os: "linux" },
               ],
            },
            { id: "game", name: "Local game", executables: [{ name: "game-alt.exe", os: "win32" }] },
            { id: "other", name: "Other OS", executables: [{ name: "other", os: "darwin" }] },
         ],
      })
   );
   const fetch = vi.spyOn(globalThis, "fetch");
   try {
      const catalog = new GameCatalog(file, undefined, "win32");
      const [first, second] = await Promise.all([catalog.list(), catalog.list()]);
      expect(first).toEqual({ source: "saved", entries: [{ id: "game", name: "Local game", executables: ["demo/game.exe", "game-alt.exe"] }] });
      expect(second).toEqual(first);
      expect(fetch).not.toHaveBeenCalled();
      const fallback = await new GameCatalog(join(folder, "absent.json"), undefined, "win32").list();
      expect(fallback.source).toBe("built-in");
      expect(fallback.entries.find((entry) => entry.name === "Baldur's Gate 3")?.executables).toHaveLength(2);
   } finally {
      fetch.mockRestore();
   }
});
