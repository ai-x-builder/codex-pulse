import { join } from 'node:path'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { appRoot, pluginRoot } from './scripts/paths.mjs'

export default defineConfig({
  root: join(appRoot, 'src/panel'),
  plugins: [viteSingleFile()],
  esbuild: { drop: ['console'] },
  build: {
    outDir: join(pluginRoot, 'dist'),
    emptyOutDir: false,
    license: { fileName: 'licenses/panel.md' },
    target: 'es2022',
    modulePreload: false,
    rollupOptions: {
      onwarn(warning, warn) {
        // Harmless directives in third-party browser bundles.
        if (warning.id?.includes('/node_modules/lucide-react/') && warning.code === 'MODULE_LEVEL_DIRECTIVE') return
        if (warning.id?.includes('/node_modules/zod/') && warning.code === 'INVALID_ANNOTATION') return
        warn(warning)
      }
    }
  }
})
