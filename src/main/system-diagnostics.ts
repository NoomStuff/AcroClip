import { app, screen } from "electron";
import { statfs, writeFile } from "node:fs/promises";
import { arch, cpus, freemem, homedir, release, totalmem, version as kernelVersion } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Preferences, RecorderState, RecordingCapabilities, UpdateState } from "../shared/types";
import { describeSystem } from "../shared/diagnostics";
import type { CollectionService } from "./collection";
import { homeRedactor, type Diagnostics } from "./diagnostics";
import { isPackagedApp } from "./identity";
import { isWaylandSession } from "./linux-session";
import { buildSystemReport } from "./system-report";
import { createZip } from "./zip";

export interface SystemDiagnosticsOptions {
   diagnostics: Diagnostics;
   collections: Pick<CollectionService, "root" | "phase" | "scanError" | "clips" | "folders" | "categories" | "pendingJobs">;
   recorder: () => { state: RecorderState; capabilities: RecordingCapabilities | null };
   preferences: () => Preferences;
   update: () => UpdateState;
   startedAt: number;
   exportsInProfile: boolean;
   log: (message: string) => void;
}

const gpuInfoSchema = z
   .object({
      gpuDevice: z
         .array(z.object({ vendorId: z.number().optional(), deviceId: z.number().optional(), driverVersion: z.string().optional() }).loose())
         .optional(),
   })
   .loose();

const gpuFeaturesSchema = z.record(z.string(), z.string());

const archiveReadme = `AcroClip diagnostics

logs/app.log            What AcroClip did and what went wrong, newest at the end.
logs/recorder.log       The capture helper's own log, from OBS.
logs/*.previous         The same logs from before they last rotated.
logs/sessions.jsonl     Recent runs, and whether each one closed cleanly.
system.json             Versions, hardware, displays, settings and library counts.

No clips, thumbnails or audio are included. Your user folder appears as ~.
The logs do name capture sources, so a captured window's title can appear in them.
`;

export function systemDescription(): string {
   return describeSystem({
      platform: process.platform,
      release: release(),
      arch: process.arch,
      ...(process.platform === "darwin" ? { macVersion: process.getSystemVersion() } : {}),
      wayland: process.platform === "linux" && isWaylandSession(),
      ...(process.env["XDG_CURRENT_DESKTOP"] ? { desktop: process.env["XDG_CURRENT_DESKTOP"] } : {}),
   });
}

/** The system report and log archive that bug reports carry. */
export class SystemDiagnostics {
   private readonly options: SystemDiagnosticsOptions;

   constructor(options: SystemDiagnosticsOptions) {
      this.options = options;
   }

   exportDirectory(): string {
      if (this.options.exportsInProfile) return join(app.getPath("userData"), "exports");
      try {
         return app.getPath("downloads");
      } catch {
         return app.getPath("home");
      }
   }

   async writeArchive(destination: string): Promise<void> {
      const redact = homeRedactor(homedir());
      const report = await this.report();
      this.options.log("diagnostics: exporting logs");
      const entries = [
         { name: "README.txt", data: archiveReadme },
         ...(await this.options.diagnostics.entries(redact)),
         { name: "system.json", data: redact(JSON.stringify(report, null, 3)) },
      ];
      await writeFile(destination, createZip(entries));
   }

   private async report() {
      const { collections } = this.options;
      const gpu = gpuInfoSchema.safeParse(await app.getGPUInfo("basic").catch(() => ({})));
      const features = gpuFeaturesSchema.safeParse(app.getGPUFeatureStatus());
      const primary = screen.getPrimaryDisplay().id;
      const free = collections.root
         ? await statfs(collections.root, { bigint: true })
              .then((space) => Number(space.bavail * space.bsize))
              .catch(() => undefined)
         : undefined;
      return buildSystemReport({
         generatedAt: Date.now(),
         app: {
            version: app.getVersion(),
            packaged: isPackagedApp(),
            portable: !!process.env["PORTABLE_EXECUTABLE_FILE"],
            appImage: !!process.env["APPIMAGE"],
            startedAt: this.options.startedAt,
            locale: app.getLocale(),
         },
         runtime: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, v8: process.versions.v8 },
         os: {
            platform: process.platform,
            release: release(),
            version: process.platform === "darwin" ? process.getSystemVersion() : kernelVersion(),
            arch: arch(),
            wayland: process.platform === "linux" && isWaylandSession(),
            ...(process.env["XDG_CURRENT_DESKTOP"] ? { desktop: process.env["XDG_CURRENT_DESKTOP"] } : {}),
         },
         hardware: { cpu: cpus()[0]?.model.trim() ?? "unknown", cores: cpus().length, memoryBytes: totalmem(), freeMemoryBytes: freemem() },
         gpu: {
            features: features.success ? features.data : {},
            devices: (gpu.success ? (gpu.data.gpuDevice ?? []) : []).map((device) => ({
               ...(device.vendorId !== undefined ? { vendorId: device.vendorId } : {}),
               ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
               ...(device.driverVersion ? { driver: device.driverVersion } : {}),
            })),
         },
         displays: screen.getAllDisplays().map((display) => ({
            width: display.size.width,
            height: display.size.height,
            scaleFactor: display.scaleFactor,
            refreshRate: display.displayFrequency,
            primary: display.id === primary,
         })),
         recorder: this.options.recorder(),
         collection: {
            phase: collections.phase,
            ...(collections.scanError ? { error: collections.scanError } : {}),
            clips: collections.clips,
            folders: collections.folders.length,
            categories: collections.categories.length,
            jobs: collections.pendingJobs.length,
            ...(free !== undefined ? { freeBytes: free } : {}),
         },
         preferences: this.options.preferences(),
         update: this.options.update(),
         sessions: await this.options.diagnostics.history(),
      });
   }
}
