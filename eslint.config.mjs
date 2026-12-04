import tseslint from 'typescript-eslint';

export default [
  { ignores: ['**/dist/**', '**/coverage/**', '.local/**'] },
  ...tseslint.configs.recommended,
];
