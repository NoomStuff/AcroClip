import { useCallback, useEffect, useState } from "react";

// Remembers thumbnails shown in this window, so a card scrolled back into view skips the fade.
const shown = new Set<string>();
// Must match the opacity transition on `.clip-thumbnail img`.
const fadeMs = 420;

export interface ThumbnailImage {
   src: string;
   ready: boolean;
   fallback: boolean;
   onLoad: () => void;
}

export function useThumbnailImage(url: string): ThumbnailImage {
   const [src, setSrc] = useState(url);
   const [ready, setReady] = useState(() => shown.has(url));
   const [covering, setCovering] = useState(!url);
   // Gaining a first thumbnail or losing one needs no preload, so it changes during render.
   if (url !== src && (!src || !url)) {
      setSrc(url);
      setReady(shown.has(url));
      if (!url) setCovering(true);
   }
   useEffect(() => {
      if (!src || !url || url === src) return;
      let live = true;
      const image = new Image();
      image.src = url;
      void image
         .decode()
         .catch(() => undefined)
         .then(() => {
            if (!live) return;
            shown.add(url);
            setSrc(url);
            setReady(true);
         });
      return () => {
         live = false;
      };
   }, [url, src]);
   useEffect(() => {
      if (!covering || !ready || !src) return;
      const timer = window.setTimeout(() => setCovering(false), fadeMs);
      return () => window.clearTimeout(timer);
   }, [covering, ready, src]);
   const onLoad = useCallback(() => {
      shown.add(src);
      setReady(true);
   }, [src]);
   return { src, ready, fallback: !src || covering, onLoad };
}
