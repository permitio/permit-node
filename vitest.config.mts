import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  defineConfig,
  type TestProjectInlineConfiguration,
  type TestUserConfig,
} from 'vitest/config';

type ProjectOptions = NonNullable<TestProjectInlineConfiguration['test']>;

// The SDK version src/version.ts reports, as scripts/build.mjs injects it.
const { version } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));

// The integration and e2e suites share one Permit environment; e2e-cloud has its own in CI. A
// project with `isolate: true`, `maxWorkers: 1` and the default `sequence.groupOrder` has its files
// placed in Vitest's single sequential group, which runs one file at a time, so the backend files
// never overlap, even when these projects run in the same `vitest run`. `bail: 1` stops the run at
// the first failing test, so later files don't wait out their propagation budgets against an
// environment left in an unknown state. A failing beforeAll hook fails the run but does not stop
// it: the later files still run. afterAll hooks still run after a bail or a test timeout.
const serialBackend: ProjectOptions = {
  globals: true,
  pool: 'forks',
  isolate: true,
  maxWorkers: 1,
  fileParallelism: false,
  bail: 1,
  testTimeout: 300_000,
  hookTimeout: 300_000,
};

const projects: TestProjectInlineConfiguration[] = [
  {
    test: {
      name: 'codegen',
      include: ['scripts/check-codegen.spec.mjs', 'scripts/*.test.mjs'],
      // Many of these tests start child processes, which a slow CI runner can hold past 5 seconds.
      testTimeout: 30_000,
    },
  },
  {
    test: {
      name: 'unit',
      globals: true,
      include: ['src/tests/unit/**/*.spec.ts', 'src/**/*.test.ts'],
    },
  },
  {
    test: {
      name: 'module-imports',
      globals: true,
      include: ['src/tests/module-imports/**/*.spec.ts'],
    },
  },
  {
    test: { name: 'integration', include: ['src/tests/endpoints/**/*.spec.ts'], ...serialBackend },
  },
  { test: { name: 'e2e', include: ['src/tests/e2e/**/*.spec.ts'], ...serialBackend } },
  // Apart from e2e, which needs a container PDP: these tests need the cloud PDP.
  {
    test: {
      name: 'e2e-cloud',
      include: ['src/tests/e2e-cloud/**/*.spec.ts'],
      ...serialBackend,
    },
  },
];

// Inline projects don't inherit root test options, so only run-wide settings belong here.
const test: TestUserConfig = {
  projects: projects.map((project) => ({
    ...project,
    define: { __PERMIT_SDK_VERSION__: JSON.stringify(version) },
    resolve: {
      alias: {
        '#src': fileURLToPath(new URL('src', import.meta.url)),
        '#scripts': fileURLToPath(new URL('scripts', import.meta.url)),
      },
    },
  })),
  coverage: {
    provider: 'v8',
    include: ['src/**/*.ts'],
    exclude: ['src/openapi/**', 'src/tests/**', 'src/**/*.test.ts'],
    reporter: ['text', 'html', 'lcov', 'json-summary'],
  },
};

export default defineConfig({ test });
