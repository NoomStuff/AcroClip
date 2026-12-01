import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, link, copyFile, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder, RECORDER_EXIT_TIMEOUT_MS, type RecorderErrorContext } from "./recorder";
import { defaultPreferences } from "../shared/defaults";
import { applicationId } from "./application-identity";
import type { ApplicationArtwork, RecorderState } from "../shared/types";

const roots: string[] = [];
const children: Array<Pick<Recorder, "close">> = [];
afterEach(async () => {
   for (const child of children.splice(0)) await child.close({ cancel: true });
   // Windows can hold the copied helper executable briefly after it exits.
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
async function fixture(
   mode:
      | "crash"
      | "pending"
      | "normal"
      | "fatal"
      | "reject-save"
      | "unacknowledged-save"
      | "devices-exit"
      | "candidates-timeout"
      | "candidates-retry"
      | "saved-source-mismatch"
      | "hang-exit"
      | "save-failure"
      | "slow-save"
      | "app-opens"
      | "audio-refused"
      | "screen-lost",
   invalidExecutable = false,
   rejectRegistration = false
) {
   const root = await mkdtemp(join(tmpdir(), "acroclip-protocol-exit-"));
   roots.push(root);
   const executable = join(root, process.platform === "win32" ? "node.exe" : "node");
   if (invalidExecutable) await mkdir(executable);
   else await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
   await writeFile(
      join(root, "index.js"),
      `
const readline = require('node:readline');
const fs = require('node:fs');
const emit = x => process.stdout.write(JSON.stringify(x)+'\\n');
const mode = ${JSON.stringify(mode)};
if(process.argv.includes('--candidates')) {
 const counter = require('node:path').join(process.argv[1], 'discovery-attempts');
 fs.appendFileSync(counter, 'attempt\\n');
 const count=fs.readFileSync(counter,'utf8').trim().split('\\n').length;
 if(mode==='candidates-timeout'||mode==='candidates-retry'&&count<3)process.exit(12);
 console.log(JSON.stringify({event:'candidates',windows:[]}));process.exit(0);
}
let active = false;
emit({event:'ready',encoders:[]});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const v = JSON.parse(line);
 fs.appendFileSync('commands.jsonl',JSON.stringify(v)+'\\n');
 if(v.action==='windows') emit({event:'windows',windows:[]});
 if(v.action==='candidates'&&mode==='app-opens'){
  // The app opens on the third look.
  const looks=require('node:path').join(process.argv[1],'app-looks');
  fs.appendFileSync(looks,'look\\n');
  const opened=fs.readFileSync(looks,'utf8').trim().split('\\n').length>=3;
  emit({event:'candidates',windows:opened?[{id:'window:4242:0',name:'Fixture game',executable:'C:/Games/fixture/game.exe',pid:4242,foreground:true,fullscreen:false,pixelSize:{width:1280,height:720}}]:[]});
 } else if(v.action==='candidates'&&mode==='audio-refused') {
  // Nothing is open when capture starts.
  emit({event:'candidates',windows:active?[{id:'window:77:0',name:'Discord',executable:'C:/Discord/app-1.0.2/Discord.exe',pid:77,foreground:true,fullscreen:false}]:[]});
 } else if(v.action==='candidates'&&!mode.startsWith('candidates-')) emit({event:'candidates',windows:[]});
 if(v.action==='attach-audio'&&mode==='audio-refused'&&!globalThis.refused){globalThis.refused=true;emit({event:'error',id:v.id,message:'The window is still opening'});return;}
 if(v.action==='status'&&mode==='screen-lost'&&active){emit({event:'status',active,waiting:true,sourceKind:'screen',source:'Desktop',desktopCovered:true,message:'Waiting for the Windows security screen to close',availableSeconds:10});return;}
 if(v.action==='save'&&mode==='slow-save') {setTimeout(()=>emit({event:'response',id:v.id}),400);return;}
 if(v.action==='start') {
  active=true; emit({event:'recording'});
  if(mode==='crash') setTimeout(()=>process.exit(17),80);
  if(mode==='fatal') setTimeout(()=>{emit({event:'fatal',message:'Video driver stopped responding'});emit({event:'status',active:true,availableSeconds:10});setTimeout(()=>process.exit(17),30)},30);
 }
 if(v.action==='status'&&mode==='audio-refused') {emit({event:'status',active,availableSeconds:active?10:0,audioIssues:active?{}:{'monitor-capture':'No audio output is connected'}});if(v.id)emit({event:'response',id:v.id});return;}
 if(v.action==='status') emit({event:'status',active,availableSeconds:active?10:0});
 if(v.action==='stop') {active=false;emit({event:'stopped'});}
 if(v.action==='save' && mode==='pending') setTimeout(()=>process.exit(19),80);
 if(v.action==='save' && mode==='reject-save') {emit({event:'error',id:v.id,message:'Save was not accepted'});return;}
 if(v.action==='save' && mode==='unacknowledged-save') return;
 if(v.action==='save' && mode==='save-failure') setTimeout(()=>emit({event:'error',requestId:v.requestId,message:'Clip write failed'}),10);
 if(v.action==='save' && mode==='saved-source-mismatch') emit({event:'saved',requestId:v.requestId,path:v.path,source:'Previous game',sourceId:'window:previous:0'});
 if(v.action==='audio-devices' && mode==='devices-exit') process.exit(0);
 if(v.action==='exit' && mode==='hang-exit') return;
 if(v.action==='exit') process.exit(0);
 if(v.id) emit({event:'response',id:v.id});
});`
   );
   const states: RecorderState[] = [];
   const errors: string[] = [];
   const failures: Array<{ message: string; context: RecorderErrorContext }> = [];
   const saved: Array<{ source: string; application?: ApplicationArtwork }> = [];
   const Constructor = Recorder;
   const child = new Constructor({
      nativePath: executable,
      gameCatalogPath: join(root, "catalog.json"),
      onState: (state) => states.push(state),
      onError: (message, context) => {
         errors.push(message);
         failures.push({ message, context });
      },
      onSaved: (_path, source, _requestId, capture) => {
         saved.push({ source, ...(capture.application ? { application: capture.application } : {}) });
         if (rejectRegistration) throw new Error("Saved clip could not be indexed");
      },
   });
   // The fixture speaks only the helper protocol. It never simulates a valid media file.
   children.push(child);
   const start = () =>
      child.start({ ...defaultPreferences, collection: root, captureAudio: false }, [
         { id: "screen:0:0", kind: "screen", name: "Isolated fixture", thumbnail: "" },
      ]);
   if (!invalidExecutable) await start();
   return { child, states, errors, failures, saved, root, executable, start };
}

// Real process startup can exceed five seconds on Windows, especially with two fixtures.
const helperTestTimeout = process.platform === "win32" ? 15000 : 5000;
describe("recorder helper termination", () => {
   it(
      "ends a helper that does not exit after every save has finished",
      async () => {
         const { child, errors } = await fixture("hang-exit");
         const started = Date.now();
         await child.close();
         const elapsed = Date.now() - started;
         expect(elapsed).toBeGreaterThanOrEqual(RECORDER_EXIT_TIMEOUT_MS - 100);
         expect(elapsed).toBeLessThan(RECORDER_EXIT_TIMEOUT_MS + 5000);
         expect(errors).toEqual([]);
      },
      RECORDER_EXIT_TIMEOUT_MS + 15000
   );
   it(
      "exits an already stopped helper without restarting native stop work",
      async () => {
         const { child, root, errors } = await fixture("normal");
         await child.stop();
         await child.close();
         const commands = (await readFile(join(root, "commands.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { action: string });
         expect(commands.filter((command) => command.action === "stop")).toHaveLength(1);
         expect(commands.at(-1)?.action).toBe("exit");
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "exits a recording helper at once when no save is waiting for footage",
      async () => {
         const { child, root, errors } = await fixture("normal");
         await child.close();
         const commands = (await readFile(join(root, "commands.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { action: string });
         expect(commands.filter((command) => command.action === "stop")).toHaveLength(0);
         expect(commands.at(-1)?.action).toBe("exit");
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "does not label earlier footage with a newly selected application's artwork",
      async () => {
         const { child, root, saved } = await fixture("saved-source-mismatch");
         await child.save(join(root, "earlier.mkv"), Date.now(), { id: "new-application", icon: "new-icon" });
         await expect.poll(() => saved).toEqual([{ source: "Previous game" }]);
      },
      helperTestTimeout
   );
   it(
      "distinguishes an application detection timeout from an empty list without interrupting capture",
      async () => {
         const { child, errors, root } = await fixture("candidates-timeout");
         if (process.platform === "win32") {
            await expect(child.applicationCandidates()).rejects.toThrow("Couldn't list open apps");
            expect((await readFile(join(root, "discovery-attempts"), "utf8")).trim().split("\n")).toHaveLength(3);
            expect(child.status.state).toBe("recording");
            expect(errors).toEqual([]);
            return;
         }
         vi.useFakeTimers();
         try {
            const query = expect(child.applicationCandidates()).rejects.toThrow("Finding open apps took too long");
            await vi.advanceTimersByTimeAsync(10_001);
            await query;
            expect(child.status.state).toBe("recording");
            expect(errors).toEqual([]);
         } finally {
            vi.useRealTimers();
         }
      },
      helperTestTimeout
   );
   it.skipIf(process.platform !== "win32")(
      "retries two failed discoveries silently without waiting for the running recorder",
      async () => {
         const { child, errors, root } = await fixture("candidates-retry");
         await expect(Promise.all([child.applicationCandidates(), child.capturableApplications()])).resolves.toEqual([[], []]);
         expect((await readFile(join(root, "discovery-attempts"), "utf8")).trim().split("\n")).toHaveLength(3);
         expect(child.status.state).toBe("recording");
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "waits for an app source's app instead of failing, and captures it once it opens",
      async () => {
         const { child, root } = await fixture("app-opens");
         await child.stop();
         const preferences = {
            ...defaultPreferences,
            collection: root,
            captureAudio: false,
            sourceKind: "app" as const,
            // A window from before the app restarted.
            sourceId: "window:1111:0",
            sourceApplicationId: applicationId("C:/Games/fixture/game.exe"),
            sourceApplicationName: "Fixture game",
         };
         await child.start(preferences, []);
         const commands = async () =>
            (await readFile(join(root, "commands.jsonl"), "utf8"))
               .trim()
               .split("\n")
               .map((line) => JSON.parse(line) as { action: string; resolvedKind?: string; sourceName?: string; pixelSize?: unknown });
         const started = (await commands()).filter((command) => command.action === "start").at(-1);
         expect(started).toMatchObject({ resolvedKind: "waiting", sourceName: "Waiting for Fixture game" });
         await vi.waitFor(
            async () =>
               expect((await commands()).find((command) => command.action === "source")).toMatchObject({
                  sourceName: "Fixture game",
                  pixelSize: { width: 1280, height: 720 },
               }),
            { timeout: 8000, interval: 100 }
         );
      },
      helperTestTimeout
   );
   it.runIf(process.platform === "win32")(
      "tries an app's audio again after its window refused once, across an app update",
      async () => {
         const { child, root } = await fixture("audio-refused");
         await child.stop();
         await child.start(
            {
               ...defaultPreferences,
               collection: root,
               captureAudio: false,
               audioSources: [
                  {
                     id: "discord",
                     name: "Discord",
                     kind: "application",
                     deviceId: "",
                     sourceId: "window:1:0",
                     executable: "C:/Discord/app-1.0.1/Discord.exe",
                     enabled: true,
                     volume: 1,
                     muted: false,
                     includeInMaster: false,
                     filters: [],
                  },
               ],
            },
            [{ id: "screen:0:0", kind: "screen", name: "Isolated fixture", thumbnail: "" }]
         );
         expect(child.status.audioIssues?.["discord"] ?? "Discord isn't open").toContain("Discord isn't open");
         const attached = async () =>
            (await readFile(join(root, "commands.jsonl"), "utf8"))
               .trim()
               .split("\n")
               .map((line) => JSON.parse(line) as { action: string; settings?: { sourceId: string } })
               .filter((command) => command.action === "attach-audio")
               .map((command) => command.settings?.sourceId);
         await vi.waitFor(async () => expect(await attached()).toEqual(["window:77:0", "window:77:0"]), { timeout: 10_000, interval: 100 });
         await vi.waitFor(() => expect(child.status.audioIssues).toEqual({}), { timeout: 5000 });
      },
      helperTestTimeout
   );
   it.runIf(process.platform === "win32")(
      "drops an unopened app's issue when capture stops, and shows the idle meter's issue on its track",
      async () => {
         const { child, root } = await fixture("audio-refused");
         await child.stop();
         const game = { id: "game", name: "Game", kind: "application" as const, deviceId: "", sourceId: "window:1:0", executable: "C:/Games/unopened.exe" };
         await child.start(
            {
               ...defaultPreferences,
               collection: root,
               captureAudio: false,
               audioSources: [{ ...game, enabled: true, volume: 1, muted: false, includeInMaster: false, filters: [] }],
            },
            [{ id: "screen:0:0", kind: "screen", name: "Isolated fixture", thumbnail: "" }]
         );
         await vi.waitFor(() => expect(child.status.audioIssues?.["game"]).toContain("isn't open"), { timeout: 5000 });
         await child.stop();
         await vi.waitFor(() => expect(child.status.audioIssues).toEqual({ capture: "No audio output is connected" }), { timeout: 5000 });
      },
      helperTestTimeout
   );
   it(
      "reports a screen Windows covered, and asks about it often until it's back",
      async () => {
         const { child, root } = await fixture("screen-lost");
         child.setBackground(true);
         await vi.waitFor(() => expect(child.status).toMatchObject({ state: "waiting", desktopCovered: true, sourceName: "Desktop" }), { timeout: 5000 });
         // Past the quick reports that follow every start, a background poll alone would be every 2 s.
         const statuses = async () => (await readFile(join(root, "commands.jsonl"), "utf8")).split("\n").filter((line) => line.includes('"status"')).length;
         await new Promise((resolve) => setTimeout(resolve, 8500));
         const before = await statuses();
         await new Promise((resolve) => setTimeout(resolve, 2000));
         expect((await statuses()) - before).toBeGreaterThanOrEqual(4);
      },
      helperTestTimeout + 10_000
   );
   it(
      "sends the resolved screen id when the saved choice is empty",
      async () => {
         const { child, root, errors } = await fixture("normal");
         await child.stop();
         await child.start({ ...defaultPreferences, collection: root, captureAudio: false, sourceKind: "screen", sourceId: "" }, [
            { id: "portal:screen", kind: "screen", name: "Screen from the system picker", thumbnail: "" },
         ]);
         const started = (await readFile(join(root, "commands.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { action: string; sourceId?: string })
            .filter((command) => command.action === "start")
            .at(-1);
         expect(started).toMatchObject({ sourceId: "portal:screen" });
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "waits instead of failing when an app source saved without its app is closed",
      async () => {
         const { child, root, errors } = await fixture("normal");
         await child.stop();
         await child.start({ ...defaultPreferences, collection: root, captureAudio: false, sourceKind: "app", sourceId: "window:1111:0" }, []);
         const started = (await readFile(join(root, "commands.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { action: string; resolvedKind?: string; sourceName?: string })
            .filter((command) => command.action === "start")
            .at(-1);
         expect(started).toMatchObject({ resolvedKind: "waiting", sourceName: "Waiting for the app" });
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "tells the recorder to send level messages only while meters are shown",
      async () => {
         const { child, root } = await fixture("normal");
         child.setMeters(true);
         child.setMeters(true);
         child.setMeters(false);
         await child.applicationCandidates().catch(() => []);
         const meters = (await readFile(join(root, "commands.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { action: string; shown?: boolean })
            .filter((command) => command.action === "meters")
            .map((command) => command.shown);
         // Hidden from the start, then each change once.
         expect(meters).toEqual([false, true, false]);
      },
      helperTestTimeout
   );
   it.skipIf(process.platform !== "win32")(
      "lists apps through the idle running recorder without starting another process",
      async () => {
         const { child, root } = await fixture("normal");
         await expect(child.applicationCandidates()).resolves.toEqual([]);
         expect((await readFile(join(root, "commands.jsonl"), "utf8")).includes('"action":"candidates"')).toBe(true);
         await expect(readFile(join(root, "discovery-attempts"), "utf8")).rejects.toThrow();
      },
      helperTestTimeout
   );
   it.skipIf(process.platform !== "win32")(
      "lists apps with its own process while the running recorder is busy with a command",
      async () => {
         const { child, root } = await fixture("slow-save");
         const saving = child.save(join(root, "busy.mkv")).catch(() => undefined);
         await expect(child.applicationCandidates()).resolves.toEqual([]);
         expect((await readFile(join(root, "discovery-attempts"), "utf8")).trim().split("\n")).toHaveLength(1);
         expect((await readFile(join(root, "commands.jsonl"), "utf8")).includes('"action":"candidates"')).toBe(false);
         await saving;
      },
      helperTestTimeout
   );
   it(
      "keeps a save pending when its acknowledgement times out because acceptance is uncertain",
      async () => {
         const { child, root } = await fixture("unacknowledged-save");
         vi.useFakeTimers();
         try {
            const saving = expect(child.save(join(root, "uncertain.mkv"))).rejects.toThrow("didn't respond in time");
            await vi.advanceTimersByTimeAsync(20_001);
            await saving;
            expect(child.status.pendingSaves).toBe(1);
         } finally {
            vi.useRealTimers();
         }
         await child.close({ cancel: true });
      },
      helperTestTimeout
   );

   it(
      "releases a rejected save so shutdown does not wait for footage the helper never accepted",
      async () => {
         const { child, root, errors } = await fixture("reject-save");
         await expect(child.save(join(root, "rejected.mkv"))).rejects.toThrow("Save was not accepted");
         expect(child.status.pendingSaves).toBe(0);
         expect(child.status.state).toBe("recording");
         expect(errors).toEqual([]);
         await child.close();
         expect(child.status.state).toBe("stopped");
      },
      helperTestTimeout
   );

   it(
      "classifies asynchronous save failures without stopping healthy capture",
      async () => {
         const { child, root, failures } = await fixture("save-failure");
         await child.save(join(root, "failed.mkv"));
         await expect.poll(() => failures).toEqual([{ message: "Clip write failed", context: "save" }]);
         expect(child.status).toMatchObject({ state: "recording", pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "distinguishes saved-file registration failures from failed writes",
      async () => {
         const { child, root, failures } = await fixture("saved-source-mismatch", false, true);
         await child.save(join(root, "saved.mkv"));
         await expect.poll(() => failures).toEqual([{ message: "Saved clip could not be indexed", context: "saved-clip" }]);
         await expect.poll(() => child.status.pendingSaves).toBe(0);
         expect(child.status.state).toBe("recording");
      },
      helperTestTimeout
   );
   it(
      "settles an outstanding device query when the helper exits",
      async () => {
         const { child } = await fixture("devices-exit");
         let devices: Array<{ id: string; name: string }> | undefined;
         const querying = child.audioDevices().then((result) => {
            devices = result;
         });
         await expect.poll(() => devices, { timeout: 1500 }).toEqual([]);
         await querying;
      },
      helperTestTimeout
   );

   it.each([false, true])(
      "releases an actual failed launch, allows close with cancel=%s, and retries after repair",
      async (cancel) => {
         const { child, errors, executable, start } = await fixture("normal", true);
         await expect(start()).rejects.toThrow(/spawn/);
         expect(child.status).toMatchObject({ state: "error", pendingSaves: 0 });
         expect(errors).toHaveLength(1);
         await child.close({ cancel });
         await rm(executable, { recursive: true });
         await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
         await start();
         expect(child.status.state).toBe("recording");
         await child.close();
         expect(child.status.state).toBe("stopped");
         expect(errors).toHaveLength(1);
      },
      helperTestTimeout
   );
   it(
      "keeps unexpected termination visible after its notification",
      async () => {
         const { child, errors } = await fixture("crash");
         await expect.poll(() => child.status.state).toBe("error");
         expect(errors).toEqual(["Capture stopped unexpectedly. The recorder exited with code 17."]);
         expect(child.status).toMatchObject({ message: errors[0], availableSeconds: 0, startedAt: null, pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "reports lost pending footage even if capture was deliberately stopped first",
      async () => {
         const { child, errors, root } = await fixture("pending");
         await child.save(join(root, "unsaved.mkv"));
         await child.stop();
         await child.close();
         expect(errors).toEqual(["Capture stopped unexpectedly. The recorder exited with code 19."]);
         expect(child.status).toMatchObject({ state: "error", pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "retains a more useful native fatal reason after the helper exits",
      async () => {
         const { child, errors, states } = await fixture("fatal");
         await expect.poll(() => child.status.availableSeconds === 0 && child.status.startedAt === null).toBe(true);
         expect(child.status).toMatchObject({ state: "error", message: "Video driver stopped responding" });
         expect(errors).toEqual(["Video driver stopped responding"]);
         const failed = states.findIndex((state) => state.state === "error");
         expect(states.slice(failed).every((state) => state.state === "error")).toBe(true);
      },
      helperTestTimeout
   );
   it(
      "does not warn for a clean exit or informed cancellation",
      async () => {
         const clean = await fixture("normal");
         await clean.child.close();
         expect(clean.child.status.state).toBe("stopped");
         expect(clean.errors).toEqual([]);
         const cancelled = await fixture("normal");
         await cancelled.child.save(join(cancelled.root, "discarded.mkv"));
         await cancelled.child.close({ cancel: true });
         expect(cancelled.child.status).toMatchObject({ state: "stopped", pendingSaves: 0, message: "" });
         expect(cancelled.errors).toEqual([]);
      },
      helperTestTimeout
   );
});
