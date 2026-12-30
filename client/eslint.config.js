import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      'no-alert': 'error',
      'no-restricted-properties': ['error',
        { object: 'window', property: 'alert', message: 'Show errors inline instead of calling window.alert().' },
        { object: 'window', property: 'confirm', message: 'Use ConfirmDialog instead of calling window.confirm().' },
        { object: 'window', property: 'prompt', message: 'Use a Gate dialog instead of calling window.prompt().' },
        { object: 'globalThis', property: 'alert', message: 'Show errors inline instead of calling globalThis.alert().' },
        { object: 'globalThis', property: 'confirm', message: 'Use ConfirmDialog instead of calling globalThis.confirm().' },
        { object: 'globalThis', property: 'prompt', message: 'Use a Gate dialog instead of calling globalThis.prompt().' },
      ],
      'no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['**/server/src/**', '**/server/dist/**'],
            message: 'Import shared modules via @shared/* (types, file-language, images, schedule-timing, team-visibility) instead of relative server paths.',
          },
          {
            group: ['@shared/*', '!@shared/types', '!@shared/file-language', '!@shared/images', '!@shared/schedule-timing', '!@shared/team-visibility'],
            message: 'Only pure shared modules (types, file-language, images, schedule-timing, team-visibility) may be imported from @shared/*.',
          },
        ],
      }],
    },
  },
])
