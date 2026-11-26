import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: { port: 5173 },
  build: {
    sourcemap: false,
    minify: "terser",
    terserOptions: {
      compress: {
        passes: 2,
        drop_debugger: true,
      },
      mangle: true,
      keep_classnames: true,
      keep_fnames: true,
      format: {
        comments: /^!/,
      },
    },
    rollupOptions: {
      output: {
        banner:
          "/*! CloudSweeper · 点云清道夫 | © 2026 CloudSweeper | 2026 Qoder 高校创造力大赛参赛作品 | Build mark: CS-2026-QODER-ORIGINAL-V1 | 未经作者书面授权，禁止复制、镜像或再分发 */",
      },
    },
  },
});