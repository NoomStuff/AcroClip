import { nativeImage, protocol } from "electron";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { withinRoot } from "./collection";
import { serveMedia } from "./serve";

export const mediaScheme = "acroclip-media";

export function registerMediaScheme(): void {
   protocol.registerSchemesAsPrivileged([
      { scheme: mediaScheme, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
   ]);
}

/** Gives the window opaque URLs for collection files, so it never handles their paths. */
export class MediaFiles {
   private readonly files = new Map<string, string>();
   private readonly keys = new Map<string, string>();

   readonly url = (path: string): string => {
      const full = resolve(path);
      let id = this.keys.get(full);
      if (!id) {
         id = randomUUID();
         this.keys.set(full, id);
         this.files.set(id, full);
      }
      return `${mediaScheme}://local/${id}`;
   };

   /** A small data URL of an image the window knows by its media URL, for native banners. */
   thumbnail(url: string): string {
      try {
         const path = this.files.get(new URL(url).pathname.slice(1));
         if (!path) return "";
         const image = nativeImage.createFromPath(path);
         return image.isEmpty() ? "" : image.resize({ height: 128 }).toDataURL();
      } catch {
         return "";
      }
   }

   /** Serves known files that are still inside the collection. */
   serve(root: () => string): void {
      protocol.handle(mediaScheme, async (request) => {
         const url = new URL(request.url);
         const path = this.files.get(url.pathname.slice(1));
         if (url.hostname !== "local" || !path) return new Response(null, { status: 403 });
         try {
            const actual = await realpath(path);
            if (!withinRoot(root(), actual)) return new Response(null, { status: 403 });
            const response = await serveMedia(actual, request);
            response.headers.set("Access-Control-Allow-Origin", "*");
            return response;
         } catch {
            return new Response(null, { status: 404 });
         }
      });
   }
}
