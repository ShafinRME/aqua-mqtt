import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Separate files only: the security policy blocks fonts written into the CSS.
  build: { assetsInlineLimit: 0, emptyOutDir: true },
});
