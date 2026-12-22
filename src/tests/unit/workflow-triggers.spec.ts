import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { expect, test } from 'vitest';
import { parse } from 'yaml';

interface Workflow {
  readonly on: unknown;
}

const root = resolve(import.meta.dirname, '../../..');
const workflowDir = join(root, '.github/workflows');

/** The names of the events a workflow runs on, from any of the three forms `on` takes. */
function eventsOf(on: unknown): readonly string[] {
  if (typeof on === 'string') return [on];
  return Array.isArray(on) ? on.map(String) : Object.keys(on ?? {});
}

test('no workflow runs on privileged pull request or comment events', () => {
  const trusted = readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .filter((file) => {
      const { on } = parse(readFileSync(join(workflowDir, file), 'utf8')) as Workflow;
      return eventsOf(on).some((event) =>
        ['pull_request_target', 'workflow_run', 'issue_comment'].includes(event),
      );
    });
  expect(trusted).toStrictEqual([]);
});
