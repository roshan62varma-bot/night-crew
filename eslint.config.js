import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default [
  // Intentionally flawed sample project the crash test lets the crew "fix".
  { ignores: ['tests/fixtures/sample-target/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: [
      'coverage',
      'node_modules',
      '.work',
      'state',
      'runs',
      'reports',
    ],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { 'argsIgnorePattern': '^_' }
      ],
    },
  },
];
