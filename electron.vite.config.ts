import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
   main: { build: { rolldownOptions: { input: "src/main/index.ts", external: ["original-fs"] } } },
   preload: { build: { rolldownOptions: { input: "src/preload/index.ts", output: { format: "cjs", entryFileNames: "index.cjs" } } } },
   renderer: {
      plugins: [react()],
      build: { minify: "oxc", rolldownOptions: { input: ["index.html", "overlay.html"].map((page) => resolve("src/renderer", page)) } },
      server: { host: "127.0.0.1", port: 5273 },
   },
});
