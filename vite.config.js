import { defineConfig } from 'vite'

export default defineConfig({
  // keep Rust compiler output visible when running under `tauri dev`
  clearScreen: false,
  server: {
    port: 5391,
    // 專案自動存在 localStorage（依 origin 區分），port 不能自動換，否則讀不到舊資料；tauri dev 也固定連這個 port
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
})
