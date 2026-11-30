import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPreferences } from "../shared/defaults";
import { portalWindowId } from "../shared/capture-policy";
import { applicationId } from "./application-identity";
import { Recorder } from "./recorder";

const roots: string[] = [];
const children: Recorder[] = [];
afterEach(async () => {
   for (const child of children.splice(0)) await child.close({ cancel: true });
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
function token() {
   let value = "";
   return {
      read: () => value,
      write: (next: string) => {
         value = next;
      },
      clear: async () => {
         value = "";
      },
   };
}
type Command = Record<string, unknown> & { action: string };
/** A stand-in recorder. `answer` is what the desktop's picker does: share, decline, or stay open. */
async function fixture(ready: Record<string, unknown>, answer: "share" | "decline" | "open" = "share", remembered = "", screens = "two") {
   const root = await mkdtemp(join(tmpdir(), "acroclip-wayland-protocol-"));
   roots.push(root);
   const executable = join(root, "node");
   await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
   await writeFile(
      join(root, "index.js"),
      `
const fs = require('node:fs');
const emit = x => process.stdout.write(JSON.stringify(x)+'\\n');
let active = false, source = '', asked = null, closed = null;
process.on('SIGUSR2',()=>{ closed = source; });
emit(${JSON.stringify({ event: "ready", encoders: [], preview: true, ...ready })});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const v = JSON.parse(line);
 fs.appendFileSync('commands.jsonl',JSON.stringify(v)+'\\n');
 if(v.action==='windows') emit({event:'windows',windows:[]});
 if(v.action==='candidates') emit({event:'candidates',windows:fs.existsSync('windows.json')?JSON.parse(fs.readFileSync('windows.json','utf8')):[]});
 if(v.action==='screens') emit({event:'screens',screens:[{id:'DP-1',name:'LG',x:0,y:0,width:2560,height:1440},{id:''},null,{name:'no id'}]});
 if(v.action==='portal-choose') asked = v.window;
 if(v.action==='start'||v.action==='source'){ active = true; source = v.sourceId; }
 if(v.action==='stop'){ active = false; emit({event:'stopped'}); }
 if(v.action==='status'){
  const answer = ${JSON.stringify(answer)};
  if(asked!==null&&answer!=='open'){
   emit({event:'portal-choice',window:asked,chosen:answer==='share',width:2560,height:1440,...(answer==='share'?{portalRestoreToken:asked?'window-token':'screen-token'}:{})});
   asked = null;
  }
  emit({event:'status',active,waiting:active&&source===closed,sourceId:source,sourceKind:source==='portal:window'?'app':'screen',portalWindow:source==='portal:window',portalRestoreToken:active?source+'-live':''});
 }
 if(v.action==='exit') process.exit(0);
 if(v.id) emit({event:'response',id:v.id});
});`
   );
   const screen = token(),
      window = token(),
      picks = vi.fn();
   const layout = token();
   screen.write(remembered);
   layout.write("two");
   const child = new Recorder({
      nativePath: executable,
      gameCatalogPath: join(root, "catalog.json"),
      onState: () => undefined,
      onError: () => undefined,
      onSaved: () => undefined,
      portalToken: screen,
      portalWindowToken: window,
      onPortalPicks: picks,
      portalLayout: layout,
      screenLayout: () => screens,
   });
   children.push(child);
   const capabilities = await child.capabilities();
   const commands = async (action: string) =>
      (await readFile(join(root, "commands.jsonl"), "utf8"))
         .trim()
         .split("\n")
         .map((line) => JSON.parse(line) as Command)
         .filter((command) => command.action === action);
   return { root, child, capabilities, commands, screen, window, picks, preferences: { ...defaultPreferences, collection: root, captureAudio: false } };
}
const direct = { captureBackend: "wayland-direct", applicationBackend: "wayland", sourceKinds: ["screen", "app", "auto"], portalPicker: false };
const portal = {
   captureBackend: "wayland-portal",
   applicationBackend: "xwayland",
   sourceKinds: ["screen", "app", "auto"],
   portalPicker: true,
   portalWindows: true,
};

describe.skipIf(process.platform !== "linux")("direct Wayland capture", () => {
   it("lists the desktop's screens and previews one before capture starts", async () => {
      const { child, capabilities, commands } = await fixture(direct);
      expect(capabilities).toMatchObject({ captureBackend: "wayland-direct", applicationBackend: "wayland", portalPicker: false });
      expect(await child.waylandScreens()).toEqual([{ id: "DP-1", name: "LG", x: 0, y: 0, width: 2560, height: 1440 }]);
      const target = { sourceKind: "screen" as const, sourceId: "screen:DP-1" };
      child.setPreview(true, target);
      child.setPreview(true, target);
      child.setPreview(true, { ...target, sourceId: "screen:DP-2" });
      child.setPreview(false);
      await vi.waitFor(async () => expect(await commands("preview")).toHaveLength(3));
      expect((await commands("preview")).map(({ shown, target }) => ({ shown, target }))).toEqual([
         { shown: true, target },
         { shown: true, target: { ...target, sourceId: "screen:DP-2" } },
         { shown: false, target: undefined },
      ]);
   });
   it("starts one recorder for several requests at once", async () => {
      const { child, commands } = await fixture(direct);
      await Promise.all([child.capabilities(), child.waylandScreens(), child.applicationCandidates()]);
      expect(await commands("windows")).toHaveLength(1);
   });
});
describe.skipIf(process.platform !== "linux")("a chosen application", () => {
   it("is found again in its next process after it closed", async () => {
      const { child, commands, root, preferences } = await fixture(direct);
      const game = spawn("sleep", ["60"]);
      const id = applicationId("/games/starfall/starfall");
      const chosen = { ...preferences, sourceKind: "app" as const, sourceId: "window:7:0", sourceApplicationId: id, sourceApplicationName: "Starfall" };
      await child.start(chosen, [{ id: "window:7:0", kind: "app", name: "Starfall", thumbnail: "", applicationId: id, processId: game.pid! }]);
      const window = { id: "window:8:0", name: "Starfall", executable: "/games/starfall/starfall", pid: process.pid + 1, foreground: true, fullscreen: false };
      await writeFile(join(root, "windows.json"), JSON.stringify([window]));
      const recorder = (child as unknown as { process: { pid: number } }).process.pid;
      // A hidden window also stops delivering images. Its process is still there, so nothing else may take its place.
      process.kill(recorder, "SIGUSR2");
      await vi.waitFor(() => expect(child.status.state).toBe("waiting"), 4000);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(await commands("source")).toEqual([]);
      const ended = new Promise((resolve) => game.once("exit", resolve));
      game.kill();
      await ended;
      await vi.waitFor(async () => expect(await commands("source")).toMatchObject([{ sourceId: "window:8:0", sourceName: "Starfall" }]), 6000);
   }, 20_000);
});
describe.skipIf(process.platform !== "linux")("the desktop's picker", () => {
   it("shares a screen before capture and keeps its token apart from a window's", async () => {
      const { child, capabilities, commands, screen, window, picks, preferences } = await fixture(portal);
      expect(capabilities).toMatchObject({ portalWindows: true, applicationBackend: "xwayland" });
      expect(child.portalPicks()).toEqual({ screen: "choose", app: "choose" });
      expect(await child.choosePortal("screen", preferences, [])).toBe(true);
      expect([screen.read(), window.read()]).toEqual(["screen-token", ""]);
      expect(child.portalPicks()).toMatchObject({ screen: "shared", app: "choose" });
      expect(picks).toHaveBeenCalled();
      expect(await child.choosePortal("app", preferences, [])).toBe(true);
      expect([screen.read(), window.read()]).toEqual(["screen-token", "window-token"]);
      // Only the latest pick is shared. The other comes back from its token.
      expect(child.portalPicks()).toMatchObject({ screen: "remembered", app: "shared" });
      expect((await commands("portal-choose")).map((command) => command["window"])).toEqual([false, true]);
   });
   it("reports a declined picker as no choice", async () => {
      const { child, screen, preferences } = await fixture(portal, "decline");
      expect(await child.choosePortal("screen", preferences, [])).toBe(false);
      expect(screen.read()).toBe("");
      expect(child.portalPicks().screen).toBe("choose");
   });
   it("shares the last pick again for the preview without asking", async () => {
      const { child, commands, screen } = await fixture(portal, "share", "old-token");
      expect(child.portalPicks()).toEqual({ screen: "remembered", app: "choose" });
      expect(await child.restorePortal()).toBe(true);
      expect((await commands("portal-choose"))[0]).toMatchObject({ window: false, restoreToken: "old-token", silent: true });
      expect(child.portalPicks()).toEqual({ screen: "shared", app: "choose", size: { width: 2560, height: 1440 } });
      expect(screen.read()).toBe("screen-token");
      // It's shared already.
      expect(await child.restorePortal()).toBe(false);
      await child.forgetPortal("screen");
      expect(child.portalPicks().screen).toBe("choose");
      expect(screen.read()).toBe("");
      await vi.waitFor(async () => expect(await commands("portal-release")).toHaveLength(1));
   });
   it("tries a pick the desktop won't bring back only once", async () => {
      const { child, commands, screen, picks } = await fixture(portal, "decline", "old-token");
      expect(await child.restorePortal()).toBe(false);
      expect(child.portalPicks().screen).toBe("lost");
      expect(picks).toHaveBeenCalled();
      expect(await child.restorePortal()).toBe(false);
      expect(await commands("portal-choose")).toHaveLength(1);
      // Starting capture may still use it, since that's allowed to ask.
      expect(screen.read()).toBe("old-token");
   });
   it("leaves the picker closed after the screens changed", async () => {
      const { child, commands } = await fixture(portal, "share", "old-token", "one");
      expect(await child.restorePortal()).toBe(false);
      expect(child.portalPicks().screen).toBe("lost");
      expect(await commands("portal-choose").catch(() => [])).toEqual([]);
   });
   it("brings a window back when asked to, and lets the desktop ask if it can't", async () => {
      const { child, commands, window, preferences } = await fixture(portal);
      window.write("old-window");
      expect(await child.choosePortal("app", preferences, [], true)).toBe(true);
      expect((await commands("portal-choose"))[0]).toEqual(expect.objectContaining({ window: true, restoreToken: "old-window" }));
      expect((await commands("portal-choose"))[0]).not.toHaveProperty("silent");
   });
   it("lets the user choose while the last pick is coming back", async () => {
      const { child, preferences } = await fixture(portal, "open", "old-token");
      const restored = child.restorePortal();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const choice = child.choosePortal("screen", preferences, []);
      expect(await restored).toBe(false);
      expect(child.portalPicks().screen).toBe("remembered");
      await child.stop();
      expect(await choice).toBe(false);
   });
   it("lets a start take over an open picker", async () => {
      const { child, preferences } = await fixture(portal, "open");
      const sources = [{ id: "portal:screen", kind: "screen" as const, name: "Choose a screen", thumbnail: "", picker: "choose" as const }];
      const choice = child.choosePortal("screen", preferences, sources);
      await child.start({ ...preferences, sourceKind: "screen", sourceId: "portal:screen" }, sources);
      expect(await choice).toBe(false);
   });
   it("captures a shared window as one, with its own token", async () => {
      const { child, commands, screen, window, preferences } = await fixture(portal);
      const sources = [{ id: portalWindowId, kind: "app" as const, name: "Choose a window", thumbnail: "", picker: "remembered" as const }];
      window.write("remembered");
      await child.start({ ...preferences, sourceKind: "app", sourceId: portalWindowId }, sources);
      expect((await commands("start"))[0]).toMatchObject({
         sourceId: portalWindowId,
         sourceName: "Shared window",
         portalWindowToken: "remembered",
         portalRestoreToken: "",
      });
      await vi.waitFor(() => expect(child.portalPicks().app).toBe("shared"), 4000);
      await vi.waitFor(() => expect(window.read()).toBe("portal:window-live"), 4000);
      expect(screen.read()).toBe("");
      // Choosing another one while it captures asks again, without the old choice.
      expect(await child.choosePortal("app", { ...preferences, sourceKind: "app", sourceId: portalWindowId }, sources)).toBe(true);
      expect((await commands("source"))[0]).toMatchObject({ sourceId: portalWindowId, portalChoose: true, portalWindowToken: "" });
   });
});
