/**
 * A demo profile and collection: real clips across a year, with the collection metadata and usage
 * history a regular player would build up. Used by `bun run dev:demo` and `agent-app start --demo`.
 * The randomness is seeded, so every library has the same shape.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileIdentity } from "../src/main/collection";
import { defaultPreferences } from "../src/shared/defaults";
import type { ClipTag } from "../src/shared/clip-tag";
import { statsFileName, statsVersion, watchedBuckets } from "../src/shared/stats";
import type { StatsEventInput } from "../src/shared/stats-log";

const day = 86_400_000;
const games = [
   { id: "valorant", name: "Valorant", weight: 5, folder: "Valorant" },
   { id: "rocketleague", name: "Rocket League", weight: 3, folder: "Rocket League" },
   { id: "minecraft", name: "Minecraft", weight: 2 },
   { id: "eldenring", name: "Elden Ring", weight: 0 },
   { id: "apexlegends", name: "Apex Legends", weight: 1 },
   { id: "celeste", name: "Celeste", weight: 1 },
];
const tags = [
   { id: randomUUID(), name: "Clutch", color: "#b197fc" },
   { id: randomUUID(), name: "Funny", color: "#ffd43b" },
   { id: randomUUID(), name: "With friends", color: "#63e6be" },
];
const libraryClips = 42;

export interface DemoPaths {
   profile: string;
   collection: string;
}

export async function seedDemo({ profile, collection }: DemoPaths, ffmpeg = findFfmpeg()): Promise<void> {
   let seed = 20_261_207;
   const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
   const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
   const now = Date.now();
   const events: Array<StatsEventInput & { at: number }> = [];
   const record = (at: number, event: StatsEventInput) => at <= now && events.push({ ...event, at: Math.round(at) });

   type Save = { id: string; at: number; seconds: number; game: (typeof games)[number] };
   const saves: Save[] = [];
   for (let ago = 364; ago >= 0; ago--) {
      const date = new Date(now - ago * day);
      const weekend = date.getDay() === 0 || date.getDay() === 6;
      // A three-week break in the summer, and an Elden Ring phase in spring.
      if ((ago > 150 && ago < 172) || random() > (weekend ? 0.8 : 0.45)) continue;
      const hour = weekend ? 12 + Math.floor(random() * 10) : random() < 0.15 ? 23 : 18 + Math.floor(random() * 5);
      const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, Math.floor(random() * 60)).getTime();
      const pool = games.flatMap((game) => Array<typeof game>(game.id === "eldenring" && ago > 200 && ago < 270 ? 8 : game.weight).fill(game));
      const game = pick(pool);
      const seconds = Math.round(1800 + random() * random() * 14_400);
      record(start - 30_000, { type: "launch", version: "0.36.2", unclean: random() < 0.02, command: false });
      record(start + seconds * 1000, {
         type: "capture",
         startedAt: start,
         seconds,
         sourceKind: "app",
         application: game.name,
         source: game.name,
         ended: "stopped",
      });
      const count = Math.floor(random() * random() * (weekend ? 9 : 5));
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
            application: game.name,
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
   while (kept.size < Math.min(libraryClips, saves.length)) kept.add(saves[Math.floor(Math.pow(random(), 0.6) * saves.length)]!);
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
         application: save.game.name,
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
      const tag: ClipTag = { version: 1, savedAt: Math.round(save.at), source: save.game.name, application: { id: save.game.id, name: save.game.name } };
      renders.push(renderArgs(path, index, random, tag));
      const viewed = random() < 0.7;
      const views = viewed ? 1 + Math.floor(random() * random() * 12) : 0;
      const peak = Math.floor(random() * watchedBuckets);
      const duration = clipLength(index);
      for (let view = 0; view < views; view++) {
         const watched = Array.from({ length: watchedBuckets }, (_, bucket) =>
            Math.abs(bucket - peak) <= 3 ? 2 + Math.floor(random() * 3) : random() < 0.7 ? 1 : 0
         );
         record(save.at + (view + random()) * day * 3, {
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
         application: { id: save.game.id, name: save.game.name },
         createdAt: Math.round(save.at),
         categories: clipTags,
         shareables: [],
         ...(viewed ? { viewedAt: Math.round(save.at + day) } : {}),
      });
   }
   for (const [ago, keys] of [
      [340, ["quality", "clip"]],
      [300, ["shareSize"]],
      [120, ["quality"]],
      [40, ["notifications", "quality"]],
   ] as const)
      record(now - ago * day, { type: "settings", keys: [...keys] });

   // In turn: x264 already uses every core.
   for (const args of renders) await run(ffmpeg, args);
   for (const clip of clips) clip.identity = await fileIdentity(clip.absolutePath);
   await writeFile(
      join(collection, ".acroclip", "collection.json"),
      JSON.stringify({ version: 1, collectionId: randomUUID(), categories: tags, clips, viewsTrackedSince: now - 366 * day })
   );
   const months = new Map<string, string[]>();
   for (const { at, ...event } of events.sort((a, b) => a.at - b.at)) {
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
