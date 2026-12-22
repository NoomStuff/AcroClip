/**
 * Demo profiles and collections: real clips with the collection metadata and usage history a player
 * would build up. Each scenario stresses the stats and library in its own way. Used by
 * `bun run dev:demo [scenario]` and `agent-app start --demo [scenario]`. The randomness is seeded,
 * so a scenario always has the same shape.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileIdentity } from "../src/main/file-ops";
import { defaultPreferences } from "../src/shared/defaults";
import type { ClipTag } from "../src/shared/clip-tag";
import { statsFileName, statsVersion, watchedBuckets } from "../src/shared/stats";
import type { StatsEventInput } from "../src/shared/stats-log";

const day = 86_400_000;
const allGames = [
   { id: "valorant", name: "Valorant", weight: 5, folder: "Valorant" },
   { id: "rocketleague", name: "Rocket League", weight: 3, folder: "Rocket League" },
   { id: "minecraft", name: "Minecraft", weight: 2 },
   { id: "eldenring", name: "Elden Ring", weight: 0 },
   { id: "apexlegends", name: "Apex Legends", weight: 1 },
   { id: "celeste", name: "Celeste", weight: 1 },
   { id: "overwatch", name: "Overwatch 2", weight: 2 },
   { id: "cs2", name: "Counter-Strike 2", weight: 2 },
   { id: "hades", name: "Hades II", weight: 1 },
   { id: "stardew", name: "Stardew Valley", weight: 1 },
   // Whole monitors, which have no application and are told apart by their screen.
   { id: "", name: "Desktop", weight: 4, screen: "Screen 1" },
   { id: "", name: "Desktop", weight: 2, screen: "Screen 2" },
] as Array<{ id: string; name: string; weight: number; folder?: string; screen?: string }>;
const owner = (game: (typeof allGames)[number]) => (game.screen ? { screen: game.screen } : { application: game.name });
const allTags = [
   { name: "Clutch", color: "#b197fc", icon: "trophy" },
   { name: "Funny", color: "#ffd43b", icon: "laugh" },
   { name: "With friends", color: "#63e6be", icon: "users" },
   { name: "Fails", color: "#ff8787", icon: "skull" },
   { name: "Montage", color: "#74c0fc", icon: "film" },
   { name: "Speedrun", color: "#ffa94d", icon: "timer" },
   { name: "Lucky", color: "#8ce99a", icon: "sparkles" },
   { name: "A tag with a rather long name to see how it fits", color: "#e599f7", icon: "star" },
];

/** Saves on one day as [days ago, game, hours]. Hours past 24 fall in the night after. */
type PlannedSession = readonly [ago: number, game: number, hours: readonly number[]];
export const mixedSessions: readonly PlannedSession[] = [
   [0, 0, [9.4, 10.1]],
   [0, 1, [15.2, 16.4]],
   [0, 0, [20.1, 21.3, 22.6]],
   [1, 2, [14.3]],
   [1, 0, [20.5, 22, 23.6, 24.4]],
   [2, 3, [10.1, 11.5, 13.2, 15, 16.8, 18.9, 20.7, 22.4, 24.2]],
   [3, 5, [7.2, 7.8]],
   [3, 1, [19, 19.6, 20.2]],
   [4, 0, [25.3, 26.9]],
   [6, 2, [18, 18.4]],
   [6, 0, [22, 23.1]],
   [8, 1, [20.2, 21.1]],
   [9, 3, [23.5, 26, 28.4]],
   [12, 4, [9.2, 10]],
   [12, 0, [14.5, 15.6, 16]],
   [12, 1, [20.3, 21.8, 23]],
   [16, 0, [21, 22.2]],
   [17, 0, [21.5]],
   [24, 2, [13.1, 14]],
   [24, 1, [20.4]],
   [33, 0, [19.4, 20.8, 22]],
   [36, 3, [24.7]],
   [40, 0, [25.5, 26.1]],
   [41, 1, [17.6]],
   [62, 0, [19, 20.2, 21.4]],
   [63, 5, [6.4]],
   [90, 2, [15, 21.5]],
   [118, 0, [22.8, 24.6]],
   [190, 3, [11, 13.4, 15.9]],
   [191, 3, [20]],
   [370, 0, [20.3, 21]],
   [372, 1, [23.2]],
   [401, 2, [12.5]],
];

interface Scenario {
   description: string;
   /** How far back the history goes. */
   days: number;
   /** Chance of playing on a weekday and on a weekend day. */
   activity: [number, number];
   /** Scales the saves in a session. */
   saves: number;
   games: number;
   tags: number;
   /** Clips still in the library. */
   clips: number;
   /** Without it, the clips predate any usage history, like a folder from another tool. */
   history: boolean;
   /** Days ago, from and to, without any play. */
   pause?: [number, number];
   /** Saves in every session, instead of a random number. */
   sessionSaves?: number;
   /** Exact sessions, instead of random ones. */
   planned?: readonly PlannedSession[];
}

export const demoScenarios = {
   year: {
      description: "a year of regular play with a summer break",
      days: 365,
      activity: [0.45, 0.8],
      saves: 1,
      games: 6,
      tags: 3,
      clips: 42,
      history: true,
      pause: [150, 172],
   },
   first: { description: "a first session with two clips", days: 1, activity: [1, 1], saves: 1, games: 1, tags: 0, clips: 2, history: true, sessionSaves: 2 },
   new: { description: "set up this week", days: 5, activity: [0.8, 1], saves: 1, games: 1, tags: 0, clips: 6, history: true },
   casual: { description: "a few sessions a month", days: 160, activity: [0.06, 0.2], saves: 0.6, games: 2, tags: 1, clips: 9, history: true },
   returning: {
      description: "back this week after four months away",
      days: 300,
      activity: [0.5, 0.85],
      saves: 1,
      games: 4,
      tags: 2,
      clips: 30,
      history: true,
      pause: [4, 125],
   },
   heavy: {
      description: "two busy years, more games and tags than colors",
      days: 730,
      activity: [0.75, 0.95],
      saves: 3,
      games: 12,
      tags: 8,
      clips: 90,
      history: true,
   },
   imported: { description: "clips from before tracking, no history", days: 400, activity: [0.3, 0.6], saves: 1, games: 3, tags: 2, clips: 24, history: false },
   sessions: {
      description: "early, late, all-day and past-midnight sessions, for grouping",
      days: 405,
      activity: [0, 0],
      saves: 1,
      games: 6,
      tags: 3,
      clips: Number.POSITIVE_INFINITY,
      history: true,
      planned: mixedSessions,
   },
} satisfies Record<string, Scenario>;
export type DemoScenario = keyof typeof demoScenarios;
export const isDemoScenario = (name: string | undefined): name is DemoScenario => !!name && Object.hasOwn(demoScenarios, name);

export interface DemoPaths {
   profile: string;
   collection: string;
}

export async function seedDemo({ profile, collection }: DemoPaths, name: DemoScenario = "year", ffmpeg = findFfmpeg()): Promise<void> {
   const scenario: Scenario = demoScenarios[name];
   const games = allGames.slice(0, scenario.games);
   const tags = allTags.slice(0, scenario.tags).map((tag) => ({ id: randomUUID(), ...tag }));
   let seed = 20_261_207 + Object.keys(demoScenarios).indexOf(name);
   const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
   const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
   const now = Date.now();
   const events: Array<StatsEventInput & { at: number }> = [];
   const record = (at: number, event: StatsEventInput) => at <= now && events.push({ ...event, at: Math.round(at) });

   type Save = { id: string; at: number; seconds: number; game: (typeof games)[number] };
   const saves: Save[] = [];
   for (const [ago, game, hours] of scenario.planned ?? []) {
      const today = new Date(now);
      for (const hour of hours) {
         const at = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ago, 0, Math.round(hour * 60)).getTime();
         if (at < now) saves.push({ id: randomUUID(), at, seconds: Math.round(12 + random() * 48), game: games[game]! });
      }
   }
   for (let ago = scenario.planned ? -1 : scenario.days - 1; ago >= 0; ago--) {
      const date = new Date(now - ago * day);
      const weekend = date.getDay() === 0 || date.getDay() === 6;
      if ((scenario.pause && ago > scenario.pause[0] && ago < scenario.pause[1]) || random() > scenario.activity[weekend ? 1 : 0]) continue;
      const hour = weekend ? 12 + Math.floor(random() * 10) : random() < 0.15 ? 23 : 18 + Math.floor(random() * 5);
      const planned = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, Math.floor(random() * 60)).getTime();
      const pool = games.flatMap((game) => Array<typeof game>(game.id === "eldenring" && ago > 200 && ago < 270 ? 8 : game.weight).fill(game));
      if (!pool.length) pool.push(games[0]!);
      const game = pick(pool);
      const seconds = Math.round(1800 + random() * random() * 14_400);
      // Today's session has to be over already, or its saves would land in the future.
      const start = Math.min(planned, now - seconds * 1000 - 120_000);
      record(start - 30_000, { type: "launch", version: "0.36.2", unclean: random() < 0.02, command: false });
      record(start + seconds * 1000, {
         type: "capture",
         startedAt: start,
         seconds,
         sourceKind: game.screen ? "screen" : "app",
         ...owner(game),
         source: game.name,
         ended: "stopped",
      });
      const count = scenario.sessionSaves ?? Math.floor(random() * random() * (weekend ? 9 : 5) * scenario.saves + (scenario.days < 10 ? 1 : 0));
      for (let index = 0; index < count; index++) {
         const at = start + random() * seconds * 1000;
         const clipSeconds = Math.round(12 + random() * 48);
         const extend = saves.length > 0 && random() < 0.06;
         const save = { id: randomUUID(), at, seconds: clipSeconds, game };
         record(at, {
            type: "save",
            clipId: save.id,
            latencyMs: Math.round(250 + random() * random() * 1500),
            seconds: clipSeconds,
            outcome: extend ? "extended" : "saved",
            ...(extend ? { into: saves.at(-1)!.id } : {}),
            ...owner(game),
            source: game.name,
            trigger: random() < 0.92 ? "shortcut" : "tray",
            bufferSeconds: 60,
         });
         if (!extend) saves.push(save);
      }
      record(start + seconds * 1000 + 60_000, { type: "window", seconds: Math.round(60 + random() * 900) });
   }

   // The library keeps a spread of the saves. Most others were deleted, the rest were moved away.
   const kept = new Set<Save>();
   while (kept.size < Math.min(scenario.clips, saves.length)) kept.add(saves[Math.floor(Math.pow(random(), 0.6) * saves.length)]!);
   for (const save of saves) {
      if (kept.has(save) || random() < 0.25) continue;
      const watched = random() < 0.5;
      record(save.at + random() * 20 * day, {
         type: "delete",
         clipId: save.id,
         scope: "clip",
         clipCreatedAt: Math.round(save.at),
         duration: save.seconds,
         watched,
         ...(save.game.screen ? {} : { application: save.game.name }),
      });
   }

   await mkdir(profile, { recursive: true });
   await mkdir(join(collection, ".acroclip", "stats"), { recursive: true });
   const clips = [];
   const renders: string[][] = [];
   for (const [index, save] of [...kept].sort((a, b) => a.at - b.at).entries()) {
      const name = `${save.game.name} ${new Date(save.at).toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "-")}`;
      const relativePath = save.game.folder ? join(save.game.folder, `${name}.mp4`) : `${name}.mp4`;
      const path = join(collection, relativePath);
      await mkdir(join(path, ".."), { recursive: true });
      const application = save.game.id ? { application: { id: save.game.id, name: save.game.name } } : {};
      const tag: ClipTag = { version: 1, savedAt: Math.round(save.at), source: save.game.name, ...application };
      renders.push(renderArgs(path, index, random, tag));
      const viewed = random() < 0.7;
      const views = viewed ? 1 + Math.floor(random() * random() * 12) : 0;
      const peak = Math.floor(random() * watchedBuckets);
      const duration = clipLength(index);
      for (let view = 0; view < views; view++) {
         const watched = Array.from({ length: watchedBuckets }, (_, bucket) =>
            Math.abs(bucket - peak) <= 3 ? 2 + Math.floor(random() * 3) : random() < 0.7 ? 1 : 0
         );
         // Spread over the time since the save, so a clip from today still gets its views.
         record(save.at + ((view + random()) / views) * Math.min(now - save.at, 30 * day), {
            type: "view",
            clipId: save.id,
            seconds: duration * (0.6 + random() * 1.5),
            duration,
            watched,
            completed: random() < 0.6,
         });
      }
      if (viewed && random() < 0.3) {
         const automatic = random() < 0.3;
         record(save.at + day, {
            type: "shareable",
            clipId: save.id,
            targetMB: 10,
            bytes: 9_400_000,
            sourceBytes: 48_000_000,
            encodeSeconds: 6 + random() * 10,
            automatic,
         });
         record(save.at + day + 60_000, { type: "copy", clipId: save.id, file: "shareable", method: random() < 0.6 ? "drag" : "clipboard" });
      }
      const clipTags = tags.filter(() => random() < 0.25).map((tag) => tag.id);
      if (clipTags.length) record(save.at + day, { type: "action", action: "tag", clipId: save.id });
      clips.push({
         id: save.id,
         relativePath,
         absolutePath: resolve(path),
         identity: "",
         name,
         source: save.game.name,
         ...application,
         createdAt: Math.round(save.at),
         categories: clipTags,
         shareables: [],
         ...(viewed ? { viewedAt: Math.round(Math.min(save.at + day, now)) } : {}),
      });
   }
   for (const [ago, keys] of [
      [340, ["quality", "clip"]],
      [300, ["shareSize"]],
      [120, ["quality"]],
      [40, ["notifications", "quality"]],
   ] as const)
      if (ago < scenario.days) record(now - ago * day, { type: "settings", keys: [...keys] });

   // In turn: x264 already uses every core.
   for (const args of renders) await run(ffmpeg, args);
   for (const clip of clips) clip.identity = await fileIdentity(clip.absolutePath);
   await writeFile(
      join(collection, ".acroclip", "collection.json"),
      JSON.stringify({
         version: 1,
         collectionId: randomUUID(),
         categories: tags,
         clips,
         viewsTrackedSince: scenario.history ? now - (scenario.days + 1) * day : now,
      })
   );
   const months = new Map<string, string[]>();
   for (const { at, ...event } of scenario.history ? events.sort((a, b) => a.at - b.at) : []) {
      const file = statsFileName(at);
      months.set(file, [...(months.get(file) ?? []), JSON.stringify({ v: statsVersion, at, ...event })]);
   }
   for (const [file, lines] of months) await writeFile(join(collection, ".acroclip", "stats", file), `${lines.join("\n")}\n`);
   const preferences = join(profile, "preferences.json");
   if (!existsSync(preferences))
      await writeFile(
         preferences,
         JSON.stringify({ ...defaultPreferences, collection, setupComplete: true, audioSources: [], audioSourcesVersion: undefined, captureAudio: false })
      );
}

const clipLength = (index: number) => 3 + (index % 5);

export function findFfmpeg(): string {
   const bundled = resolve("resources/media", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
   return existsSync(bundled) ? bundled : (process.env["FFMPEG_PATH"] ?? "ffmpeg");
}

function renderArgs(path: string, index: number, random: () => number, tag: ClipTag): string[] {
   const [width, height, rate] = index % 5 === 0 ? [1280, 720, 30] : [1920, 1080, 60];
   const hue = () =>
      `0x${Math.floor(random() * 0xffffff)
         .toString(16)
         .padStart(6, "0")}`;
   // Drawn at a quarter of the size and scaled up, which keeps a whole library to a few seconds.
   const small = `s=${width / 4}x${height / 4}:r=${rate}`;
   const sources = [
      `gradients=${small}:c0=${hue()}:c1=${hue()}:c2=${hue()}:speed=0.03:type=radial,scale=${width}:${height}`,
      `gradients=${small}:c0=${hue()}:c1=${hue()}:speed=0.02:type=spiral,scale=${width}:${height}`,
      `gradients=${small}:c0=${hue()}:c1=${hue()}:c2=${hue()}:c3=${hue()}:speed=0.04:type=circular,scale=${width}:${height}`,
   ];
   return [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", sources[index % sources.length]!, "-f", "lavfi", "-i", `sine=frequency=${220 + index * 30}`],
      ...["-t", String(clipLength(index)), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"],
      ...["-movflags", "+use_metadata_tags", "-metadata", `acroclip=${JSON.stringify(tag)}`],
      path,
   ];
}

function run(ffmpeg: string, args: string[]): Promise<void> {
   return new Promise((done, fail) => {
      const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
      let errors = "";
      child.stderr.on("data", (data: Buffer) => (errors += data.toString()));
      child.once("error", fail);
      child.once("exit", (code) => (code === 0 ? done() : fail(new Error(`ffmpeg couldn't make a demo clip: ${errors}`))));
   });
}
