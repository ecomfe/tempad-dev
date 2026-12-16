import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

import {
  coverageThresholds,
  EXTENSION_COVERAGE_FILES,
  EXTENSION_CORE_COVERAGE_FILES,
  EXTENSION_SOURCE_FILES
} from '../../vitest.coverage.ts'
import { workspaceSources } from './build/workspace-sources.ts'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const conditions = ['source', 'module', 'node', 'development|production']

export default defineConfig({
  define: { __TEMPAD_RUNTIME_PROFILE__: JSON.stringify({ kind: 'release' }) },
  resolve: {
    conditions,
    alias: { ...workspaceSources, '@': path.resolve(rootDir) }
  },
  // Vitest resolves Node imports through Vite's SSR environment, including package subpaths.
  ssr: { resolve: { conditions } },
  test: {
    name: 'extension-node',
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/**/*.browser.test.ts', 'tests/**/*.integration.test.ts'],
    setupFiles: ['./tests/setup.node.ts'],
    coverage: {
      provider: 'istanbul',
      reporter: ['text', 'html'],
      include: [...EXTENSION_SOURCE_FILES],
      thresholds: coverageThresholds(EXTENSION_COVERAGE_FILES, EXTENSION_CORE_COVERAGE_FILES)
    }
  }
})
