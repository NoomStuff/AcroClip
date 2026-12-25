import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import { publishedName } from "./release-downloads";

const yaml = createRequire(import.meta.url)("js-yaml") as {
   load(text: string, options: { schema: unknown }): unknown;
   dump(value: unknown): string;
   JSON_SCHEMA: unknown;
};
const feedSchema = z
   .object({
      version: z.string(),
      path: z.string(),
      sha512: z.string(),
      // Without blockMapSize, an AppImage update downloads the whole file instead of what changed.
      files: z
         .array(z.object({ url: z.string(), sha512: z.string(), size: z.number().int().positive(), blockMapSize: z.number().int().positive().optional() }))
         .length(1),
   })
   .passthrough();

export async function prepareUpdateFeed(directory: string, output: string, tag: string, channel: string): Promise<void> {
   if (!/^v\d+\.\d+\.\d+$/.test(tag) || !["latest.yml", "latest-linux.yml"].includes(channel)) throw new Error("Unexpected release tag or update channel.");
   const feed = feedSchema.parse(yaml.load(await readFile(path.join(directory, channel), "utf8"), { schema: yaml.JSON_SCHEMA }));
   const file = feed.files[0]!;
   const name = file.url;
   const expectedName = {
      "latest.yml": `AcroClip-${tag.slice(1)}-win-x64-Installer.exe`,
      "latest-linux.yml": `AcroClip-${tag.slice(1)}-linux-x86_64.AppImage`,
   }[channel];
   if (feed.version !== tag.slice(1) || path.basename(name) !== name || /[\\/:]/.test(name) || name !== expectedName || feed.path !== name)
      throw new Error("Update feed does not name the release's app package.");
   const packagePath = path.join(directory, name);
   if ((await stat(packagePath)).size !== file.size) throw new Error("Update package size differs.");
   const hash = createHash("sha512");
   for await (const bytes of createReadStream(packagePath)) hash.update(bytes);
   if (hash.digest("base64") !== file.sha512 || file.sha512 !== feed.sha512) throw new Error("Update package checksum differs.");
   // electron-updater swaps the version in this path to find the blockmap, so tag URLs stay absolute.
   const url = `https://github.com/NoomStuff/AcroClip/releases/download/${tag}/${encodeURIComponent(publishedName(tag.slice(1), name))}`;
   file.url = url;
   feed.path = url;
   await mkdir(output, { recursive: true });
   await writeFile(path.join(output, channel), yaml.dump(feed));
}
