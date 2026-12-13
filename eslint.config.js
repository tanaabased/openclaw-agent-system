import { builtinModules } from 'node:module';

import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const restrictedBuiltinImports = builtinModules
  .filter((name) => !name.startsWith('_') && !name.startsWith('node:'))
  .map((name) => ({
    name,
    message: `Use node:${name} instead of bare builtin imports.`,
  }));

const moduleSyntaxRestrictions = [
  {
    selector: "CallExpression[callee.type='Identifier'][callee.name='require']",
    message: 'Use ESM imports instead of require() in module files.',
  },
  {
    selector:
      "AssignmentExpression[left.type='MemberExpression'][left.object.type='Identifier'][left.object.name='module'][left.property.type='Identifier'][left.property.name='exports']",
    message: 'Use ESM exports instead of module.exports in module files.',
  },
  {
    selector:
      "AssignmentExpression[left.type='MemberExpression'][left.object.type='Identifier'][left.object.name='exports']",
    message: 'Use ESM named exports instead of exports.* assignments in module files.',
  },
];

export default defineConfig([
  globalIgnores([
    '**/node_modules/**',
    '**/dist/**',
    '**/coverage/**',
    '**/tmp/**',
    '.tmp/**',
    '**/temp/**',
    '**/cache/**',
    '**/.cache/**',
  ]),
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
        URL: 'readonly',
      },
    },
    rules: {
      'no-console': 'warn',
      'no-debugger': 'error',
      'no-duplicate-imports': 'error',
      'no-restricted-imports': [
        'error',
        {
          paths: restrictedBuiltinImports,
        },
      ],
      'no-restricted-syntax': ['error', ...moduleSyntaxRestrictions],
    },
  },
  {
    files: [
      'index.ts',
      '{agent,api,channels,cli,core,credentials,environment,hooks,manifest,paths,tools,utils}/**/*.ts',
    ],
    ignores: [
      'agent/storage/{backend,sqlite-backend,sqlite-migrations,agent-database,sqlite-records,reply-publication,schema,installation-schema}.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...moduleSyntaxRestrictions,
        {
          selector: String.raw`:matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression)[source.value=/(?:^node:sqlite$|^bun:sqlite$|^drizzle-orm\/(?:node-sqlite|sqlite-core)(?:\/|$)|\/(?:agent-database|sqlite-backend)(?:\.ts)?$)/u]`,
          message:
            'Bind Agent System storage through its factory instead of opening SQLite directly.',
        },
      ],
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: {
      'no-console': 'warn',
      'no-debugger': 'error',
    },
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['**/*.{ts,tsx}'],
  })),
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    files: [
      'agent/tasks/delivery/delivery-base.ts',
      'agent/tasks/delivery/delivery-preparation.ts',
      'agent/tasks/delivery/delivery-state.ts',
      'agent/tasks/delivery/issue-delivery-state.ts',
      'agent/tasks/delivery/publish-issue-delivery.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: restrictedBuiltinImports,
          patterns: [
            {
              group: ['**/codex-*', '**/openclaw-*'],
              message: 'Shared delivery rules and publication must not depend on native adapters.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'agent/tasks/context/*.ts',
      'agent/tasks/delivery/codex-delivery.ts',
      'agent/tasks/dispatch/codex-dispatch-context.ts',
      'agent/tasks/feedback/codex-feedback*.ts',
      'agent/tasks/context/codex-entry-context.ts',
      'agent/tasks/feedback/codex-reply.ts',
      'agent/tasks/context/openclaw-entry-context.ts',
      'agent/tasks/feedback/openclaw-reply.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: restrictedBuiltinImports,
          patterns: [
            {
              group: ['**/codex-intake.ts', '**/openclaw-intake.ts'],
              message:
                'Task selection and task operations must not depend on assignment scan services.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'agent/models/model-routing.ts',
      'agent/models/model-configuration-plan.ts',
      'agent/models/model-catalog.ts',
      'agent/identity/plan-install.ts',
      'agent/lifecycle/setup-runtime.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: restrictedBuiltinImports,
          patterns: [
            {
              group: ['**/codex-*', '**/openclaw-*', '**/tasks/**'],
              message:
                'Lifecycle and model decisions must not depend on native adapters or task orchestration.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.{js,mjs,cjs,ts,tsx}', '**/*.{spec,test}.{js,mjs,cjs,ts,tsx}'],
    languageOptions: {
      globals: globals.mocha,
    },
  },
  prettierConfig,
]);
