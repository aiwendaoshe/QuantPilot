import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import electron from 'vite-plugin-electron/simple';
import { resolve } from 'node:path';

// QuantPilot 构建配置：vite 负责 renderer(Vue3)，vite-plugin-electron 负责 main/preload
// 注意：better-sqlite3（原生模块）在 dataService 中用 createRequire 运行时加载，
// 避免 vite 把 native .node 动态 require 内联进 bundle（任何构建器都无法打包 .node）。
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@strategy': resolve(__dirname, 'strategy'),
    },
  },
  plugins: [
    vue(),
    electron({
      main: {
        entry: 'src/main/main.ts',
        vite: {
          resolve: {
            alias: {
              '@shared': resolve(__dirname, 'src/shared'),
              '@renderer': resolve(__dirname, 'src/renderer/src'),
            },
          },
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // ★ v0.9.64 启动崩溃根因修复：electron-log v5 的 src/index.js 在**运行时**
              //   按 process.type 分支 require('./main'|'./renderer'|'./node')，Rollup 编译期
              //   判不出来，于是把三套实现全部内联，且会内联出多份副本；每份 src/main/index.js
              //   的模块顶层都会 onIpcInvoke('__ELECTRON_LOG__') 注册一次 IPC handler，
              //   第二份触发 Electron 的 "Attempted to register a second handler" 直接崩在主进程。
              //   改为运行时 require：Node 模块缓存保证全主进程只有一个实例、只注册一次。
              //   electron-log 已随 dependencies 打进 app.asar（实测 47 个文件），可正常解析。
              external: [
                /^electron-log(?:\/.*)?$/,
                /[\\/]node_modules[\\/]electron-log[\\/]/,
              ],
              output: { entryFileNames: 'main.js' },
            },
          },
        },
      },
      preload: {
        input: 'src/preload/preload.ts',
        vite: {
          resolve: {
            alias: {
              '@shared': resolve(__dirname, 'src/shared'),
              '@renderer': resolve(__dirname, 'src/renderer/src'),
            },
          },
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // 与 main 保持同一 external 口径，防止 preload 侧日后引入 electron-log 时重现重复注册
              external: [
                /^electron-log(?:\/.*)?$/,
                /[\\/]node_modules[\\/]electron-log[\\/]/,
              ],
              output: { entryFileNames: 'preload.js' },
            },
          },
        },
      },
      renderer: process.env.NODE_ENV === 'test' ? undefined : {},
    }),
  ],
  server: { port: 5173, strictPort: false },
  clearScreen: false,
});
