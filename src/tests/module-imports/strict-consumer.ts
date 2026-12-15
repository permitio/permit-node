import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, onTestFinished } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));

/** TypeScript 7, which builds the SDK, then the TypeScript 6 compiler API that TypeDoc uses. */
const compilers = [
  join(root, 'node_modules/typescript/bin/tsc'),
  join(root, 'tools/compiler/node_modules/typescript/bin/tsc'),
];

/** Test timeout for {@link compileStrictConsumer}: two 30-second compiler runs plus setup. */
export const STRICT_CONSUMER_TIMEOUT = 65_000;

/**
 * Compiles consumer source against the built `permitio` package with every strict option the SDK
 * recommends, as an ESM file (`import * as sdk`) and a CJS file (`import sdk = require`), using
 * each compiler in turn. Run `pnpm build` first.
 *
 * @param label - The feature under test, named in the failure message.
 * @param consumer - TypeScript that refers to the package as `sdk`.
 * @throws If a compiler reports a diagnostic; the error message holds its output.
 */
export async function compileStrictConsumer(label: string, consumer: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'permit-strict-consumer-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'node_modules'));
  await symlink(root, join(directory, 'node_modules/permitio'), 'dir');
  const esm = join(directory, 'consumer.mts');
  const cjs = join(directory, 'consumer.cts');
  await writeFile(esm, `import * as sdk from 'permitio';\n${consumer}`);
  await writeFile(cjs, `import sdk = require('permitio');\n${consumer}`);
  const config = join(directory, 'tsconfig.json');
  await writeFile(
    config,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        noPropertyAccessFromIndexSignature: true,
        verbatimModuleSyntax: true,
        isolatedModules: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
        typeRoots: [join(root, 'node_modules/@types')],
      },
      files: [esm, cjs],
    }),
  );
  for (const compiler of compilers) {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [compiler, '-p', config],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    ).catch((error: unknown) => {
      if (error instanceof Error && 'stdout' in error && 'stderr' in error) {
        throw new Error(`${label} consumer compilation failed:\n${error.stdout}\n${error.stderr}`, {
          cause: error,
        });
      }
      throw error;
    });
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  }
}
