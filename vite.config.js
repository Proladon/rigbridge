import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 5391,
    // 專案自動存在 localStorage（依 origin 區分），port 不能自動換，否則讀不到舊資料
    strictPort: true,
  },
})
