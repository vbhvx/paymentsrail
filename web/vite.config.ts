import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const api = process.env.RAIL_API ?? "http://127.0.0.1:8601";

// The landing page (index.html, static, using the design kit in public/assets) and the operator console
// (console/index.html, React) build into ../dist/web, which the API serves.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, "../dist/web"),
    emptyOutDir: true,
    assetsDir: "_app", // public/assets holds the landing page's design kit
    rollupOptions: { input: { index: resolve(import.meta.dirname, "index.html"), console: resolve(import.meta.dirname, "console/index.html"), ...Object.fromEntries(["explore", "pricing", "about", "contact", "docs"].map((p) => [p, resolve(import.meta.dirname, `${p}/index.html`)])) } },
  },
  server: { proxy: { "/v1": api, "/admin": api, "/healthz": api } },
});
