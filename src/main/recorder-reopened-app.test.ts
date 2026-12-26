import { spawn } from "node:child_process";
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import { applicationId } from "./application-identity";
import { Recorder } from "./recorder";
import { fakeRecorderEmit } from "./recorder-fake";

const executable = process.platform === "win32" ? "C:\\Apps\\Painter\\painter.exe" : "/opt/painter/painter";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
   for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("captures a chosen app again after it closes and reopens with a new window", { timeout: 20_000 }, async () => {
   const root = await mkdtemp(join(tmpdir(), "acroclip-reopened-app-"));
   cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
   const node = join(root, process.platform === "win32" ? "node.exe" : "node");
   await link(process.execPath, node).catch(() => copyFile(process.execPath, node));
   await writeFile(
      join(root, "index.js"),
      `
const fs = require('node:fs');
${fakeRecorderEmit}
let active = false, source = '';
emit({event:'ready'});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const v = JSON.parse(line);
 if(v.action==='windows') emit({event:'windows',windows:[]});
 if(v.action==='candidates') emit({event:'candidates',windows:fs.existsSync('windows.json')?JSON.parse(fs.readFileSync('windows.json','utf8')):[]});
 if(v.action==='start'||v.action==='source'){ active = true; source = v.sourceId; fs.appendFileSync('sources.txt',v.action+' '+source+'\\n'); }
 if(v.action==='status') emit({event:'status',active,waiting:active&&source==='window:1:0'&&fs.existsSync('closed'),sourceId:source,sourceKind:'app'});
 if(v.action==='exit') process.exit(0);
 if(v.id) emit({event:'response',id:v.id});
});`
   );
   const app = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
   const closed = new Promise((done) => app.once("exit", done));
   cleanups.push(() => void app.kill());
   const recorder = new Recorder({
      nativePath: node,
      gameCatalogPath: join(root, "catalog.json"),
      onState: () => undefined,
      onError: () => undefined,
      onSaved: () => undefined,
   });
   cleanups.push(() => recorder.close({ cancel: true }));
   const id = applicationId(executable);
   await recorder.start(
      {
         ...defaultPreferences,
         collection: root,
         captureAudio: false,
         sourceKind: "app",
         sourceId: "window:1:0",
         sourceApplicationId: id,
         sourceApplicationName: "Painter",
      },
      [{ id: "window:1:0", kind: "app", name: "Painter", thumbnail: "", applicationId: id, applicationName: "Painter", processId: app.pid! }]
   );
   app.kill();
   await closed;
   await writeFile(join(root, "closed"), "");
   await writeFile(
      join(root, "windows.json"),
      JSON.stringify([{ id: "window:2:0", name: "Painter", executable, pid: process.ppid, foreground: false, fullscreen: false }])
   );
   await vi.waitFor(async () => expect(await readFile(join(root, "sources.txt"), "utf8")).toBe("start window:1:0\nsource window:2:0\n"), {
      timeout: 12_000,
      interval: 200,
   });
});
