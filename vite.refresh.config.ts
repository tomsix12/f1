import { defineConfig } from "vite";

/**
 * Builds test/refresh-check.ts for Node so the whole season can be replayed
 * against the real freshness rules without a browser.
 *
 *   npm run check:refresh
 */
export default defineConfig({
  root: ".",
  publicDir: false,
  build: {
    ssr: "test/refresh-check.ts",
    outDir: ".refresh-test",
    emptyOutDir: true,
    target: "node20",
    minify: false,
  },
});
