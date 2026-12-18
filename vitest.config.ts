import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileViewerRenderers } from "@file-viewer/vite-plugin";

export default defineConfig({
  plugins: [react(), fileViewerRenderers({ copyAssets: false, scan: false, inject: false })],
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    exclude: ["workdsh/**", "node_modules/**", "dist/**"],
    environment: "jsdom",
    globals: true,
    setupFiles: ["src/test/setup.ts"],
  },
});
