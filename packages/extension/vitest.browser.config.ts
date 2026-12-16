import vue from '@vitejs/plugin-vue'
import { playwright } from '@vitest/browser-playwright'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

import { workspaceSources } from './build/workspace-sources.ts'

const rootDir = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig(({ mode }) => ({
  plugins: [vue()],
  define: { 'import.meta.env.FIREFOX': mode === 'firefox' },
  optimizeDeps: {
    include: ['vue/compiler-sfc', 'prismjs']
  },
  resolve: {
    conditions: ['source', 'module', 'browser', 'development|production'],
    alias: {
      ...workspaceSources,
      '@': path.resolve(rootDir)
    }
  },
  test: {
    name: 'extension-browser',
    // Concurrent tabs in Firefox 128 interrupt drag gestures and lose window focus.
    maxWorkers: mode === 'firefox' ? 1 : undefined,
    include: ['tests/**/*.browser.test.ts'],
    setupFiles: ['./tests/setup.browser.ts'],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: mode === 'firefox' ? 'firefox' : 'chromium' }]
    }
  }
}))
