import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflowDir = resolve(import.meta.dirname, '../../../.github/workflows');
const ciPath = resolve(workflowDir, 'ci.yaml');

interface Matrix {
  readonly include?: readonly { readonly node?: unknown }[];
}
interface Job {
  readonly env?: Readonly<Record<string, unknown>>;
  readonly strategy?: { readonly matrix?: Matrix };
}

const ci = parse(readFileSync(ciPath, 'utf8')) as { readonly jobs: Readonly<Record<string, Job>> };

// Collects every `node-version` and `java-version` setup input in a parsed workflow.
function runtimeInputs(value: unknown, found: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) runtimeInputs(item, found);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'node-version' || key === 'java-version') found.push(child);
      runtimeInputs(child, found);
    }
  }
  return found;
}

const exactNode = /^\d+\.\d+\.\d+$/u;
const exactJava = /^\d+\.\d+\.\d+\+\d+$/u;

describe('CI runtime pins', () => {
  it('pin every literal Node and Java runtime to an exact version', () => {
    const literals = readdirSync(workflowDir)
      .filter((file) => /\.ya?ml$/u.test(file))
      .flatMap((file) => {
        const workflow = parse(readFileSync(resolve(workflowDir, file), 'utf8'));
        return runtimeInputs(workflow).map((value) => ({ file, value }));
      })
      .filter(({ value }) => !(typeof value === 'string' && value.includes('${{')));

    const loose = literals.filter(
      ({ value }) =>
        typeof value !== 'string' || (!exactNode.test(value) && !exactJava.test(value)),
    );
    expect(loose).toStrictEqual([]);
  });

  it('keep the Node matrix labels equal to the cleanup job NODE_LABELS', () => {
    const testJob = Object.values(ci.jobs).find(
      (job) => job.strategy?.matrix?.include !== undefined,
    );
    const cleanupJob = ci.jobs['cleanup'];
    const matrixLabels = (testJob?.strategy?.matrix?.include ?? []).map((entry) =>
      String(entry.node),
    );
    const cleanupLabels = String(cleanupJob?.env?.['NODE_LABELS'] ?? '')
      .split(/\s+/u)
      .filter(Boolean);
    expect(matrixLabels.toSorted()).toStrictEqual(cleanupLabels.toSorted());
  });
});
