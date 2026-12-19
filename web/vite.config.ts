import { defineConfig } from 'vite';

export default defineConfig({
  worker: {
    rolldownOptions: {
      output: {
        // Worker 也必须使用稳定、无中间点号的文件名：避免 MSBuild 记住旧 hash，
        // 也避免 PRI 把 `.worker-xxx` 误判为资源限定符。
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    codeSplitting: false,
    rollupOptions: {
      input: { editor: 'index.html', presentation: 'presentation.html', compare: 'compare.html', export: 'export.html' },
      output: {
        // Stable, non-hashed filenames so MSBuild's incremental copy cache
        // never references a stale hashed name (avoids MSB3030 on rebuild).
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
