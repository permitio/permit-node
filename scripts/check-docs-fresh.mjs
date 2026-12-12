import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { compareReference } from '#scripts/public-reference.mjs';

const built = '.test-results/reference';
const listed = 20;
const labels = { changed: 'changed', missing: 'missing from docs/', stale: 'no longer generated' };

try {
  if (process.argv.length > 2) throw new Error('Usage: node check-docs-fresh.mjs');
  execFileSync(process.execPath, [resolve('tools/compiler/docs.mjs'), '--out', built], {
    stdio: 'inherit',
  });
  const differences = compareReference(built, 'docs');
  if (differences.length > 0) {
    const lines = differences
      .slice(0, listed)
      .map(({ path, change }) => `  ${labels[change]}: ${path}`);
    if (differences.length > listed) lines.push(`  and ${differences.length - listed} more`);
    const count = `${differences.length} ${differences.length === 1 ? 'file' : 'files'}`;
    throw new Error(
      `docs/ differs from the reference built from source in ${count}:\n` +
        `${lines.join('\n')}\nRun \`pnpm run docs\` and commit docs/ with the change it reflects.`,
    );
  }
  console.log(`Docs freshness check PASS: docs/ matches ${built}.`);
} catch (error) {
  console.error(`Docs freshness check FAILED: ${error.message}`);
  process.exitCode = 1;
}
