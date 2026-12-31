import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const DEVELOPMENT_CONTROL_PLANE = "https://localhost:8443";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    // Everything ships as files: the CSP allows no inline script, style or data: script.
    assetsInlineLimit: 0,
    // Modules run in the order the source imports them, whichever file each lands in. Without it the shared schemas,
    // which pages share and so load first, were made before main.tsx told zod never to generate code: zod then tried,
    // and the CSP reported a refused eval on every page.
    rolldownOptions: { output: { strictExecutionOrder: true } },
  },
  server: {
    proxy: { "/api": { target: DEVELOPMENT_CONTROL_PLANE, secure: false } },
  },
});
