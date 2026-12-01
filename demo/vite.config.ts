// `pnpm --filter @tideline/demo dev`: the notes demo, its /api proxied to TIDELINE_URL (any
// adapter's base URL; the reference server by default), so the page needs no CORS.
import { defineConfig } from "vite";

const target = process.env.TIDELINE_URL ?? "http://127.0.0.1:4100";

export default defineConfig({
  root: import.meta.dirname,
  server: {
    proxy: {
      "/api": { target, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
    },
  },
});
