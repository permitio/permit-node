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

const projectKey = `\${{ secrets.PERMITIO_SDK_CI_PROJECT_API_KEY }}`;

const workflowPath = resolve(import.meta.dirname, '../../../.github/workflows/ci.yaml');
const workflowText = readFileSync(workflowPath, 'utf8');
const workflow = parse(workflowText) as Workflow;

const jobSteps = Object.entries(workflow.jobs).flatMap(([job, value]) =>
  (value.steps ?? []).map((step) => ({ job, step })),
);

// Whether a run block reads the project key: a shell or JavaScript read, not a mention.
function readsProjectKey({ run = '' }: WorkflowStep): boolean {
  return /(?:\$\{?|\benv\.)PROJECT_API_KEY\b/u.test(run);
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

  it('map the project key in exactly the steps that run the CI environment scripts', () => {
    const steps = jobSteps.map(({ step }) => step);
    const receivers = steps.filter((step) => step.env?.['PROJECT_API_KEY'] === projectKey);
    expect(receivers.map(({ name }) => name)).toStrictEqual([
      'Provision temp Permit env',
      'Fetch env API key',
      'Delete temp Permit envs',
    ]);
    expect(steps.filter((step) => readsProjectKey(step))).toStrictEqual(receivers);
  });

  it('map the project-level PDP key only on push runs, never on pull requests', () => {
    const integration = jobSteps.find(({ step }) => step.name === 'Run integration tests');
    expect(integration?.step.env?.['PROJECT_PDP_API_KEY']).toBe(
      `\${{ github.event_name == 'push' && secrets.PROJECT_PDP_API_KEY || '' }}`,
    );
  });

  it('give the project-level PDP key to the integration test step alone', () => {
    const holders = jobSteps
      .filter(({ step }) => JSON.stringify(step).includes('secrets.PROJECT_PDP_API_KEY'))
      .map(({ step }) => step.name);
    expect(holders).toStrictEqual(['Run integration tests']);
    expect(workflowText.match(/secrets\.PROJECT_PDP_API_KEY/gu)).toHaveLength(1);
  });
});
