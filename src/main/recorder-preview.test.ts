import { afterEach, describe, expect, it } from "vitest";
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "./recorder";
import type { PreviewFrame } from "../shared/types";

const roots: string[] = [];
const children: Recorder[] = [];
afterEach(async () => {
   for (const child of children.splice(0)) await child.close({ cancel: true });
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A stand-in recorder that streams 2x1 frames on its preview descriptor while the app asks for them. */
async function fixture(preview: boolean) {
   const root = await mkdtemp(join(tmpdir(), "acroclip-preview-protocol-"));
   roots.push(root);
   const executable = join(root, "node");
   await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
   await writeFile(
      join(root, "index.js"),
      `
const fs = require('node:fs');
const emit = x => process.stdout.write(JSON.stringify(x)+'\\n');
const fd = Number(process.env.ACROCLIP_PREVIEW_FD);
let shade = 0, timer;
const frame = () => {
 const data = Buffer.alloc(24);
 data.writeUInt32LE(0x56504341,0); data.writeUInt32LE(2,4); data.writeUInt32LE(1,8); data.writeUInt32LE(8,12);
 data.fill(++shade % 256, 16);
 fs.writeSync(fd, data);
};
emit({event:'ready',encoders:[],preview:${preview}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const v = JSON.parse(line);
 fs.appendFileSync('commands.jsonl',JSON.stringify(v)+'\\n');
 if(v.action==='windows') emit({event:'windows',windows:[]});
 if(v.action==='preview'&&v.shown&&!timer) timer=setInterval(frame,10);
 // A frame already on its way when the app stopped asking.
 if(v.action==='preview'&&!v.shown){clearInterval(timer);timer=undefined;frame();}
 if(v.action==='exit') process.exit(0);
 if(v.id) emit({event:'response',id:v.id});
});`
   );
   const frames: PreviewFrame[] = [];
   const child = new Recorder({
      nativePath: executable,
      gameCatalogPath: join(root, "catalog.json"),
      onState: () => undefined,
      onError: () => undefined,
      onSaved: () => undefined,
      onPreviewFrame: (frame) => frames.push(frame),
   });
   children.push(child);
   const capabilities = await child.capabilities();
   const commands = async () =>
      (await readFile(join(root, "commands.jsonl"), "utf8").catch(() => ""))
         .trim()
         .split("\n")
         .filter(Boolean)
         .map((line) => JSON.parse(line) as { action: string; shown?: boolean })
         .filter((command) => command.action === "preview");
   return { child, frames, capabilities, commands };
}

describe.skipIf(process.platform !== "linux")("recorder preview frames", () => {
   it("forwards frames only between asking for the preview and stopping it", async () => {
      const { child, frames, capabilities, commands } = await fixture(true);
      expect(capabilities.nativePreview).toBe(true);
      child.setPreview(true);
      child.setPreview(true);
      await expect.poll(() => frames.length).toBeGreaterThan(3);
      expect(frames[0]).toMatchObject({ width: 2, height: 1 });
      child.setPreview(false);
      await expect.poll(commands).toEqual([
         { action: "preview", shown: true },
         { action: "preview", shown: false },
      ]);
      const stopped = frames.length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(frames.length).toBe(stopped);
   });

   it("never asks a recorder without its own preview for frames", async () => {
      const { child, capabilities, commands } = await fixture(false);
      expect(capabilities.nativePreview).toBeUndefined();
      child.setPreview(true);
      await child.stop();
      expect(await commands()).toEqual([]);
   });
});
