import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 仅用于在普通浏览器中预览渲染层（窗口 API 由 mock 提供）
export default defineConfig({
  root: 'src/renderer',
  plugins: [react()],
  server: { port: 5188, strictPort: true, host: '127.0.0.1' },
  build: { outDir: '../../.preview-dist', emptyOutDir: true }
})
