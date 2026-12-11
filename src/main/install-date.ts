import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const installSchema = z.object({ installedAt: z.number().int().positive() });

/**
 * When AcroClip was installed, kept in the profile so it survives updates. The first run that lacks it
 * records when the profile folder was created, which `seedFrom` can point at a different profile.
 */
export async function installDate(profile: string, seedFrom = profile, now = Date.now()): Promise<number> {
   const file = join(profile, "install.json");
   const stored = await readFile(file, "utf8")
      .then((text) => installSchema.safeParse(JSON.parse(text)).data?.installedAt)
      .catch(() => undefined);
   if (stored !== undefined) return stored;
   const created = await stat(seedFrom).then(
      (info) => Math.round(info.birthtimeMs),
      () => 0
   );
   const installedAt = created > 0 ? Math.min(created, now) : now;
   await mkdir(profile, { recursive: true })
      .then(() => writeFile(file, JSON.stringify({ installedAt })))
      .catch(() => undefined);
   return installedAt;
}
