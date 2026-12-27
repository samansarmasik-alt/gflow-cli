import js from '@eslint/js';

const nodeGlobals = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  fetch: 'readonly',
  global: 'readonly',
  globalThis: 'readonly',
  process: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly'
};

const browserGlobals = {
  Blob: 'readonly',
  DataTransfer: 'readonly',
  Element: 'readonly',
  Event: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  HTMLElement: 'readonly',
  KeyboardEvent: 'readonly',
  MouseEvent: 'readonly',
  MutationObserver: 'readonly',
  Node: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  document: 'readonly',
  getComputedStyle: 'readonly',
  location: 'readonly',
  navigator: 'readonly',
  performance: 'readonly',
  window: 'readonly'
};

export default [
  {
    ignores: ['node_modules/**', 'outputs/**', 'chrome-profile/**']
  },
  js.configs.recommended,
  {
    files: ['bin/**/*.js', 'src/**/*.js', 'test/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: nodeGlobals
    },
    rules: {
      'no-control-regex': 'off',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-useless-assignment': 'off',
      'no-useless-escape': 'warn',
      'preserve-caught-error': 'off'
    }
  },
  {
    files: ['test/**/*.js'],
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }]
    }
  },
  {
    files: ['src/flow-driver.js', 'src/music-driver.js', 'src/browser.js', 'src/humanizer.js'],
    languageOptions: {
      globals: {
        ...nodeGlobals,
        ...browserGlobals
      }
    }
  }
];
