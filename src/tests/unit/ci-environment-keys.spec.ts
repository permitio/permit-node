import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

const workflowDir = resolve(import.meta.dirname, '../../../.github/workflows');
const workflowText = readFileSync(join(workflowDir, 'ci.yaml'), 'utf8');
const workflow = parse(workflowText) as Workflow;

const jobSteps = Object.entries(workflow.jobs).flatMap(([job, value]) =>
  (value.steps ?? []).map((step) => ({ job, step })),
);

// Whether a run block reads the project key: a shell or JavaScript read, not a mention.
function readsProjectKey({ run = '' }: WorkflowStep): boolean {
  return /(?:\$\{?|\benv\.)PROJECT_API_KEY\b/u.test(run);
}

/**
 * Each place in a workflow whose expressions read the project key's secret: a step, or the rest of
 * a job or of the workflow, which every step in it could read.
 */
function projectKeyReaders(file: string): readonly string[] {
  const { jobs, ...rest } = parse(readFileSync(join(workflowDir, file), 'utf8')) as Workflow;
  const places: readonly (readonly [string, unknown])[] = [
    [file, rest],
    ...Object.entries(jobs).flatMap(([id, { steps = [], ...job }]) => [
      [`${file}:${id}`, job] as const,
      ...steps.map((step) => [`${file}:${id}/${step.name ?? ''}`, step] as const),
    ]),
  ];
  // GitHub takes secrets.NAME and secrets['NAME'], in any case.
  const readsSecret = /\bsecrets\b[^}]*\bPERMITIO_SDK_CI_PROJECT_API_KEY\b/iu;
  return places
    .filter(([, value]) => readsSecret.test(JSON.stringify(value)))
    .map(([where]) => where);
}

describe('CI environment secrets', () => {
  it('give the project key, which other repositories share, to these steps alone', () => {
    const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/u.test(file));
    expect(files.toSorted().flatMap((file) => projectKeyReaders(file))).toStrictEqual([
      'backend-e2e.yaml:test/Provision temp Permit env',
      'backend-e2e.yaml:test/Fetch env API key',
      'backend-e2e.yaml:test/Run integration tests',
      'backend-e2e.yaml:cloud/Provision temp Permit env',
      'backend-e2e.yaml:cloud/Fetch env API key',
      'backend-e2e.yaml:cleanup/Delete temp Permit env',
      'ci.yaml:test/Require the CI project key on same-repo runs',
      'ci.yaml:test/Provision temp Permit env',
      'ci.yaml:test/Fetch env API key',
      'ci.yaml:test/Run integration tests',
      'ci.yaml:cleanup/Delete temp Permit envs',
      'scratch-env-sweep.yaml:sweep/Sweep',
    ]);
  });

  it('tell the step that requires the project key only whether it is set', () => {
    const guard = jobSteps.find(
      ({ step }) => step.name === 'Require the CI project key on same-repo runs',
    );
    expect(guard?.step.env).toStrictEqual({
      HAS_PROJECT_API_KEY: `\${{ secrets.PERMITIO_SDK_CI_PROJECT_API_KEY != '' }}`,
    });
  });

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
      `\${{ github.event_name == 'push' && secrets.PERMITIO_SDK_CI_PROJECT_API_KEY || '' }}`,
    );
  });

  it('give the project-level PDP key to the integration test step alone', () => {
    const holders = jobSteps
      .filter(({ step }) => step.env?.['PROJECT_PDP_API_KEY'] !== undefined)
      .map(({ step }) => step.name);
    expect(holders).toStrictEqual(['Run integration tests']);
  });

  it('are all secrets that the organization shares, none of this repository', () => {
    const names = readdirSync(workflowDir).flatMap((file) => {
      const text = readFileSync(join(workflowDir, file), 'utf8');
      return [...text.matchAll(/\bsecrets\.(?<name>\w+)/giu)].map(({ groups }) => groups?.['name']);
    });
    expect([...new Set(names)].toSorted()).toStrictEqual([
      'PERMITIO_RND_SLACK_WEBHOOK_URL',
      'PERMITIO_SDK_CI_PROJECT_API_KEY',
      'PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL',
      'PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL',
    ]);
  });
});
