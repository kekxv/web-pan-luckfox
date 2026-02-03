import { defineConfig } from 'vite';

export default defineConfig({
  // 设置为相对路径，以便部署到 GitHub Pages 子目录
  base: './',
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    // 确保构建产物包含必要的图标和资源
    emptyOutDir: true,
  },
  server: {
    // 方便本地调试 WebUSB
    host: true
  }
});
