import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// YAML parses unquoted scalars as numbers or booleans, so values are not known to be strings.
type Env = Readonly<Record<string, unknown>>;

interface WorkflowStep {
  readonly name?: string;
  readonly run?: string;
  readonly env?: Env;
}

interface WorkflowJob {
  readonly env?: Env;
  readonly steps?: readonly WorkflowStep[];
}

interface Workflow {
  readonly env?: Env;
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
}

// Each backend key is mapped from the repository secret the workflow stores it under.
const secretFor = new Map([
  ['PROJECT_API_KEY', 'PROJECT_API_KEY'],
  ['PROJECT_ID', 'CI_PROJECT_ID'],
]);

const workflowPath = resolve(import.meta.dirname, '../../../.github/workflows/ci.yaml');
const workflowText = readFileSync(workflowPath, 'utf8');
const workflow = parse(workflowText) as Workflow;

const jobSteps = Object.entries(workflow.jobs).flatMap(([job, value]) =>
  (value.steps ?? []).map((step) => ({ job, step })),
);

// Names the project key variables a run block reads: a shell or JavaScript read, not a mention.
function projectKeysRead(run: string): string[] {
  return [...run.matchAll(/(?:\$\{?|\benv\.)(PROJECT_ID|PROJECT_API_KEY)\b/gu)].flatMap(
    ([, name]) => (name === undefined ? [] : [name]),
  );
}

describe('CI environment secrets', () => {
  it('never read a secret in workflow-level or job-level env', () => {
    const scopes = [
      ['workflow', workflow.env ?? {}],
      ...Object.entries(workflow.jobs).map(([job, value]) => [job, value.env ?? {}] as const),
    ];
    const exposed = scopes.flatMap(([scope, env]) =>
      Object.entries(env)
        .filter(([, value]) => typeof value === 'string' && value.includes('secrets.'))
        .map(([name]) => `${scope}.env.${name}`),
    );
    expect(exposed).toStrictEqual([]);
  });

  it('map each project key in the env of every step that reads it', () => {
    const readers = jobSteps.filter(({ step }) => projectKeysRead(step.run ?? '').length > 0);
    expect(readers.length).toBeGreaterThan(0);

    const unmapped = readers.flatMap(({ job, step }) =>
      [...new Set(projectKeysRead(step.run ?? ''))]
        .filter((name) => step.env?.[name] !== `\${{ secrets.${secretFor.get(name)} }}`)
        .map((name) => `${job} / ${step.name ?? '(unnamed)'} reads ${name} without mapping it`),
    );
    expect(unmapped).toStrictEqual([]);
  });

  it('give the project-level PDP key to the integration test step alone', () => {
    const holders = jobSteps
      .filter(({ step }) => JSON.stringify(step).includes('secrets.PROJECT_PDP_API_KEY'))
      .map(({ step }) => step.name);
    expect(holders).toStrictEqual(['Run integration tests']);
    expect(workflowText.match(/secrets\.PROJECT_PDP_API_KEY/gu)).toHaveLength(1);
  });
});
