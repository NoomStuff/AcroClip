import { describe, expect, it } from "vitest";
import { summarizeFolders, selectChildFolders, selectLibraryClips, sortClips } from "./library-index";
import { parseSearch, SearchIndex, searchText } from "./clip-search";
import { applicationKeys } from "../../shared/application-label";
import type { Clip } from "../../shared/types";

describe("library indexes", () => {
   it("groups legacy app captions with the same identified application", () => {
      const keys = applicationKeys([
         { id: "known", source: "Explorer", applicationId: "explorer" },
         { id: "legacy", source: "Downloads ─ File Explorer" },
         { id: "screen", source: "Screen 2" },
         { id: "desktop", source: "Desktop" },
         { id: "other", source: "Other" },
         { id: "constructor", source: "constructor" },
      ] as Clip[]);
      expect(keys.get("constructor")).toBe("label:constructor");
      expect(keys.has("screen")).toBe(false);
      expect(keys.has("desktop")).toBe(false);
      expect(keys.get("legacy")).toBe(keys.get("known"));
      expect(keys.get("other")).not.toBe(keys.get("known"));
   });
   it("lists a game once when its clips were saved under several ids", () => {
      const keys = applicationKeys([
         { id: "added", source: "Racer", applicationId: "by-executable" },
         { id: "first", source: "Racer", applicationId: "by-catalog" },
         { id: "second", source: "racer", applicationId: "by-catalog" },
      ] as Clip[]);
      expect(new Set(keys.values())).toEqual(new Set(["by-catalog"]));
   });
});

const sampleClip = (id: string, relativePath: string, createdAt: number): Clip => ({
   id,
   name: id,
   path: relativePath,
   relativePath,
   source: "Game",
   size: 1000,
   duration: 30,
   width: 640,
   height: 360,
   createdAt,
   thumbnail: "",
   playbackUrl: "",
   tracks: [],
   shareables: [],
   categories: [],
});

it("counts nested folders across path separators while filtering only direct clips", () => {
   const clips = [sampleClip("Root", "Root.mp4", 1), sampleClip("Warmup", "Games\\Warmup.mp4", 5), sampleClip("Winner", "Games/Finals/Winner.mp4", 10)];
   const winner = parseSearch("winner", new SearchIndex(clips, searchText([]), new Date(0)));
   const summaries = summarizeFolders(clips, clips.filter(winner.matches));
   expect(summaries.get("Games")).toEqual({ count: 2, matchingCount: 1, matchingSize: 1000, newest: 10, oldest: 5, size: 2000, duration: 60 });
   expect(summaries.get("")?.count).toBe(3);
   expect(selectChildFolders(["Games/Finals", "Games/Empty"], winner, summaries, { field: "date", reversed: false })).toEqual(["Games/Finals"]);
   expect(selectChildFolders([], null, summaries, { field: "name", reversed: false })).toEqual([]);
   const inGames = selectLibraryClips(clips, "folder:Games", { folderPath: "Games", applications: new Map() });
   expect(inGames.map(({ id }) => id)).toEqual(["Warmup"]);
   expect(sortClips(clips, { field: "date", reversed: false }).map(({ id }) => id)).toEqual(["Winner", "Warmup", "Root"]);
});
