import { defineConfig } from "vite";

// The backend has no CORS headers, so the dev server forwards /chat to it.
export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/chat": { target: process.env.API_URL || "http://127.0.0.1:8000", timeout: 0, proxyTimeout: 0 },
      "/models": { target: process.env.API_URL || "http://127.0.0.1:8000" },
      "/cases": { target: process.env.API_URL || "http://127.0.0.1:8000", timeout: 0, proxyTimeout: 0 },
      "/files": { target: process.env.API_URL || "http://127.0.0.1:8000" },
      "/auth": { target: process.env.API_URL || "http://127.0.0.1:8000" },
      "/upload": { target: process.env.API_URL || "http://127.0.0.1:8000", timeout: 0, proxyTimeout: 0 },
    },
  },
});
