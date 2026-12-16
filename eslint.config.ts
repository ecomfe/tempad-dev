import { createConfig } from './eslint.shared'

export default [
  // Vue file discovery runs before ESLint applies ignores. Keep local runtime fixtures out of it.
  ...createConfig(import.meta.url, './packages/'),
  // Generated agent plugin targets are verbatim copies; lint agent-plugin/src/ instead.
  { ignores: ['agent-plugin/targets/**'] },
  {
    files: ['scripts/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        structuredClone: 'readonly',
        URL: 'readonly'
      }
    }
  }
]
