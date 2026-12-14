import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores(['.next/**', 'coverage/**', 'next-env.d.ts', 'src/server/db/schema.ts']),
  ...nextVitals,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ['**/*.ts', '**/*.tsx'],
  })),
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: { parserOptions: { projectService: true } },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      // A default branch is how we handle unions that a third party can extend.
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      'no-console': 'error',
    },
  },
  {
    // The domain layer is pure: no framework, no I/O, no knowledge of the layers around it.
    files: ['src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['next', 'next/*', 'react', 'kysely', 'pg', 'ioredis', 'bullmq', 'pino'],
              message: 'src/domain must stay independent of frameworks and I/O.',
            },
            {
              group: ['@/server/*', '@/app/*', '@/worker/*', '@/config/*', '@/ui/*'],
              message: 'src/domain must not depend on outer layers.',
            },
          ],
        },
      ],
    },
  },
  {
    // Services and infrastructure must be callable from the worker, the seed script and tests.
    files: ['src/server/**/*.ts', 'src/worker/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['next', 'next/*', 'react', '@/app/*', '@/ui/*'],
              message: 'Keep Next.js and React at the edge (src/app and src/ui).',
            },
          ],
        },
      ],
    },
  },
  prettier,
]);
