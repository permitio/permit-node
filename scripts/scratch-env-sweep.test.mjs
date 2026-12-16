import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { parse } from 'yaml';

import { runSweep, selectLeftovers } from '#scripts/scratch-env-sweep.mjs';

const root = resolve(import.meta.dirname, '..');
const readWorkflow = (file) => parse(readFileSync(join(root, '.github/workflows', file), 'utf8'));
const now = Date.parse('2026-12-15T12:00:00Z');
const hour = 3_600_000;
const noSleep = async () => {};

afterEach(() => {
  vi.restoreAllMocks();
});

const ago = (hours) => new Date(now - hours * hour).toISOString();

const json = (body, status = 200) => Response.json(body, { status });

// The API writes IDs in its replies without dashes.
const projectScope = {
  organization_id: '0f0e0d0c0b0a49088706050403020100',
  project_id: '000102030405460788090a0b0c0d0e0f',
};
const projectIds = [
  projectScope.organization_id,
  '0f0e0d0c-0b0a-4908-8706-050403020100',
  projectScope.project_id,
  '00010203-0405-4607-8809-0a0b0c0d0e0f',
];

/*
 * The CI project as the API answers for it: the project of the key, pages of environments, and
 * DELETE and GET by ID or key. A test can answer a request itself with `reply`, which returns
 * nothing for the rest.
 */
function fakeProject({ environments, reply = () => {} }) {
  const held = [...environments];
  const requests = [];
  const answer = (url, method) => {
    const ref = url.pathname.split('/').pop();
    requests.push(`${method} ${ref}${url.search}`);
    const chosen = reply({ ref, method, page: url.searchParams.get('page') });
    if (chosen) return chosen;
    if (ref === 'scope') return json(projectScope);
    if (ref === 'envs') {
      const size = Number(url.searchParams.get('per_page'));
      const start = (Number(url.searchParams.get('page')) - 1) * size;
      return json(held.slice(start, start + size));
    }
    const index = held.findIndex(({ id, key }) => id === ref || key === ref);
    if (index === -1) return json({ error_code: 'NOT_FOUND' }, 404);
    if (method === 'GET') return json(held[index]);
    held.splice(index, 1);
    return new Response(null, { status: 204 });
  };
  const fetch = (url, { method }) => Promise.resolve(answer(url, method));
  return { fetch, requests, keys: () => held.map(({ key }) => key) };
}

const leftoverKeys = ['node-sdk-ci-1-1-n22', 'node-sdk-ci-2-1-nlts-env-1', 'node-acceptance-3-1'];
const keptKeys = ['node-sdk-ci-4-1-n24', 'python-sdk-ci-5-1-pytest', 'production'];

// Three leftovers, one environment a run may still use, and two that this repository did not make.
function plantedEnvironments() {
  return [
    { id: 'id-a', key: leftoverKeys[0], created_at: ago(24 * 80) },
    { id: 'id-b', key: leftoverKeys[1], created_at: ago(7) },
    { id: 'id-c', key: leftoverKeys[2], created_at: ago(24 * 66) },
    { id: 'id-d', key: keptKeys[0], created_at: ago(0.5) },
    { id: 'id-e', key: keptKeys[1], created_at: ago(24 * 80) },
    { id: 'id-f', key: keptKeys[2], created_at: ago(24 * 900) },
  ];
}

// Runs the sweep as the workflow step does, and reads what it printed and wrote.
async function sweep({ fetch, env = {} }) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-env-sweep-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const outputPath = join(directory, 'output');
  const summaryPath = join(directory, 'summary');
  const printed = [];
  for (const method of ['log', 'error']) {
    vi.spyOn(console, method).mockImplementation((line) => void printed.push(line));
  }
  const exit = await runSweep({
    env: {
      PROJECT_API_KEY: 'local-token',
      MAX_AGE_HOURS: '6',
      DELETE: 'false',
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      ...env,
    },
    fetch,
    sleep: noSleep,
    now: () => now,
  });
  const outputs = Object.fromEntries(
    [
      ...readFileSync(outputPath, 'utf8').matchAll(
        /^(?<name>\w+)<<(?<end>\S+)\n(?<value>.*)\n\k<end>$/gmu,
      ),
    ].map(({ groups }) => [groups.name, groups.value]),
  );
  const summary = existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : '';
  return { exit, outputs, summary, printed: printed.join('\n') };
}

const isCiKey = (key) =>
  selectLeftovers([{ id: 'id', key, created_at: ago(7) }], now, 6).leftovers.length === 1;

test.each([
  'node-sdk-ci-49056408497-1-n22',
  'node-sdk-ci-49056408497-2-nlts',
  'node-sdk-ci-49056408497-1-n24-env-1',
  'node-sdk-ci-49056408497-1-n24-env-2',
  'node-sdk-ci-49056408497-e2e-1-n24',
  'node-sdk-ci-49056408497-e2e-2-n24-env-1',
  'node-sdk-ci-49056408497-e2e-1-ncloud',
  'node-acceptance-38024605946-1',
])('%s is a key of this repository’s CI', (key) => {
  expect(isCiKey(key)).toBe(true);
});

test.each([
  'node-sdk-ci',
  'node-sdk-ci-',
  'node-sdk-ci-49056408497',
  'node-sdk-ci-49056408497-',
  'node-sdk-ci-run-1-n22',
  'node-sdk-ci--1-n22',
  'node-sdk-ci-1--n22',
  'node-sdk-ci-1-N22',
  'node-sdk-ci-1-n_22',
  'node-sdk-ci-1-n22\n',
  ' node-sdk-ci-1-n22',
  'my-node-sdk-ci-1-n22',
  'node-sdk-cli-1-n22',
  'node_sdk_ci-1-n22',
  'node-acceptance-38024605946',
  'node-acceptance-38024605946-1-n22',
  'python-sdk-ci-49056408497-1-pytest',
  'production',
  'default',
  '',
])('%j is not a key of this repository’s CI', (key) => {
  expect(isCiKey(key)).toBe(false);
});

const ciEnvironment = (run, created) => ({
  id: `id-${run}`,
  key: `node-sdk-ci-${run}-1-n22`,
  created_at: created,
});

test('only environments past the age are leftovers, and one without a date is kept', () => {
  const selection = selectLeftovers(
    [
      ciEnvironment(1, ago(6.01)),
      ciEnvironment(2, ago(6)),
      ciEnvironment(3, ago(-1)),
      ciEnvironment(4, null),
      ciEnvironment(5, 'yesterday'),
      { id: 'id-6', key: 6, created_at: ago(99) },
      { id: 'id-7', created_at: ago(99) },
    ],
    now,
    6,
  );
  expect(selection.leftovers.map(({ id }) => id)).toStrictEqual(['id-1']);
  expect(selection.young).toStrictEqual(['node-sdk-ci-2-1-n22', 'node-sdk-ci-3-1-n22']);
  expect(selection.undated).toStrictEqual(['node-sdk-ci-4-1-n22', 'node-sdk-ci-5-1-n22']);
});

test.each(['false', '', 'TRUE', '1'])('with DELETE %j the sweep only lists', async (DELETE) => {
  const project = fakeProject({ environments: plantedEnvironments() });
  const { exit, outputs, summary } = await sweep({ ...project, env: { DELETE } });
  expect(exit).toBe(0);
  expect(project.requests).toStrictEqual(['GET scope', 'GET envs?page=1&per_page=100']);
  expect(project.keys()).toHaveLength(6);
  expect(outputs).toStrictEqual({
    mode: 'dry-run',
    found: '3',
    deleted: '0',
    failed: '0',
    exit: '0',
  });
  expect(summary).toContain('Mode: list only, which deletes nothing.');
  expect(summary).toContain(
    '| `node-sdk-ci-2-1-nlts-env-1` | 2026-12-15 05:00 | 7.0 h | not deleted: ',
  );
  expect(summary).toContain('Kept 1 younger: a run may be using them.');
  for (const key of keptKeys) expect(summary).not.toContain(key);
});

test('with DELETE the sweep removes the leftovers and nothing else', async () => {
  const project = fakeProject({ environments: plantedEnvironments() });
  const { exit, outputs, summary } = await sweep({ ...project, env: { DELETE: 'true' } });
  expect(exit).toBe(0);
  expect(project.keys()).toStrictEqual(keptKeys);
  expect(project.requests.slice(2, 5)).toStrictEqual([
    'DELETE id-a',
    'GET id-a',
    'GET node-sdk-ci-1-1-n22',
  ]);
  expect(outputs).toStrictEqual({
    mode: 'delete',
    found: '3',
    deleted: '3',
    failed: '0',
    exit: '0',
  });
  expect(summary.match(/ \| deleted \|$/gmu)).toHaveLength(3);
});

test('a leftover another run deleted meanwhile counts as deleted', async () => {
  const project = fakeProject({
    environments: plantedEnvironments().slice(0, 1),
    reply: ({ ref }) =>
      ref.startsWith('id-') || ref.startsWith('node-')
        ? json({ error_code: 'NOT_FOUND' }, 404)
        : undefined,
  });
  const { exit, outputs } = await sweep({ ...project, env: { DELETE: 'true' } });
  expect(exit).toBe(0);
  expect(outputs).toMatchObject({ found: '1', deleted: '1', failed: '0' });
});

test('a leftover that will not go fails the sweep after the others are deleted', async () => {
  const project = fakeProject({
    environments: plantedEnvironments(),
    reply: ({ ref, method }) => (ref === 'id-a' && method === 'DELETE' ? json({}, 403) : undefined),
  });
  const { exit, outputs, summary, printed } = await sweep({ ...project, env: { DELETE: 'true' } });
  expect(exit).toBe(1);
  expect(project.keys()).toStrictEqual([leftoverKeys[0], ...keptKeys]);
  expect(outputs).toMatchObject({ found: '3', deleted: '2', failed: '1', exit: '1' });
  expect(summary).toContain('| may still exist: HTTP 403 |');
  expect(printed).toContain(
    '::error::Scratch environment node-sdk-ci-1-1-n22 may still exist: HTTP 403.',
  );
});

test('with nothing left over the sweep says so', async () => {
  const { exit, outputs, summary } = await sweep(fakeProject({ environments: [] }));
  expect(exit).toBe(0);
  expect(outputs).toMatchObject({ found: '0', deleted: '0', failed: '0', exit: '0' });
  expect(summary).toContain('No leftover.');
});

function filler(count) {
  return Array.from({ length: count }, (_, index) => ({ id: `other-${index}`, key: `o${index}` }));
}

test('the sweep reads every page', async () => {
  const environments = [...filler(250), ...plantedEnvironments()];
  const project = fakeProject({ environments });
  const { outputs } = await sweep(project);
  expect(outputs).toMatchObject({ found: '3' });
  expect(project.requests.slice(1)).toHaveLength(3);
});

test('the sweep stops on an API that repeats a page', async () => {
  const project = fakeProject({
    environments: [],
    reply: ({ ref }) =>
      ref === 'envs' ? json([...filler(97), ...plantedEnvironments().slice(0, 3)]) : undefined,
  });
  const { exit, outputs } = await sweep(project);
  expect(exit).toBe(0);
  expect(outputs).toMatchObject({ found: '3' });
  expect(project.requests.slice(1)).toHaveLength(2);
});

test('a transient error while listing is tried again', async () => {
  let refused = 0;
  const project = fakeProject({
    environments: plantedEnvironments(),
    reply: ({ ref }) => (ref === 'envs' && refused++ < 2 ? json({}, 503) : undefined),
  });
  const { outputs } = await sweep(project);
  expect(outputs).toMatchObject({ found: '3', exit: '0' });
});

test.each([
  ['an HTTP 401', () => json({ detail: 'response-canary' }, 401), 'got HTTP 401'],
  ['an error that never ends', () => json({}, 503), 'got HTTP 503'],
  ['an object', () => json({ data: [], note: 'response-canary' }), 'is not a list of them'],
  ['an entry without an ID', () => json([{ key: 'response-canary' }]), 'is not a list of them'],
  [
    'pages without end',
    ({ page }) => json(filler(100).map(({ id, key }) => ({ id: `${page}-${id}`, key }))),
    'fill more than 50 pages',
  ],
])('a listing that answers %s stops the sweep', async (_name, reply, problem) => {
  const project = fakeProject({
    environments: [],
    reply: (request) => (request.ref === 'envs' ? reply(request) : undefined),
  });
  const { exit, outputs, printed } = await sweep({ ...project, env: { DELETE: 'true' } });
  expect(exit).toBe(2);
  expect(outputs).toStrictEqual({ mode: 'delete', exit: '2' });
  expect(printed).toContain(problem);
  expect(printed).not.toContain('response-canary');
});

test.each([
  ['the API refuses', () => json({ detail: 'response-canary' }, 401), 'got HTTP 401'],
  [
    'belongs to an organization',
    () => json({ ...projectScope, project_id: null }),
    "holds an organization's key",
  ],
  [
    'belongs to an environment',
    () => json({ ...projectScope, environment_id: '101112131415461798191a1b1c1d1e1f' }),
    "holds an environment's key",
  ],
])('a key that %s stops the sweep before it lists', async (_name, reply, problem) => {
  const project = fakeProject({ environments: plantedEnvironments(), reply });
  const { exit, outputs, printed } = await sweep({ ...project, env: { DELETE: 'true' } });
  expect(exit).toBe(2);
  expect(outputs).toStrictEqual({ mode: 'delete', exit: '2' });
  expect(project.requests).toStrictEqual(['GET scope']);
  expect(printed).toContain(problem);
  expect(printed).not.toContain('response-canary');
});

test.each([
  ['MAX_AGE_HOURS', '0'],
  ['MAX_AGE_HOURS', '0.5'],
  ['MAX_AGE_HOURS', '-6'],
  ['MAX_AGE_HOURS', '6h'],
  ['MAX_AGE_HOURS', ''],
  ['PROJECT_API_KEY', ''],
])('the sweep sends nothing with %s %j', async (name, value) => {
  const project = fakeProject({ environments: plantedEnvironments() });
  const { exit, outputs, printed } = await sweep({
    ...project,
    env: { DELETE: 'true', [name]: value },
  });
  expect(exit).toBe(2);
  expect(outputs).toStrictEqual({ mode: 'delete', exit: '2' });
  expect(project.requests).toStrictEqual([]);
  expect(printed).toContain(name);
});

test('the sweep writes neither the key nor an ID of its project, except to mask it', async () => {
  const project = fakeProject({
    environments: plantedEnvironments(),
    reply: ({ method }) => (method === 'DELETE' ? json({}, 500) : undefined),
  });
  const { summary, printed } = await sweep({ ...project, env: { DELETE: 'true' } });
  const lines = printed.split('\n');
  expect(lines.slice(0, 4)).toStrictEqual(projectIds.map((id) => `::add-mask::${id}`));
  const written = [summary, ...lines.slice(4)].join('\n');
  for (const secret of ['local-token', ...projectIds]) {
    expect(written).not.toContain(secret);
  }
});

const workflow = readWorkflow('scratch-env-sweep.yaml');
const ci = readWorkflow('ci.yaml');
const backend = readWorkflow('backend-e2e.yaml');

test('the sweep runs on a schedule or by hand, one at a time, and lists by default', () => {
  expect(Object.keys(workflow.on)).toStrictEqual(['schedule', 'workflow_dispatch']);
  expect(workflow.on.schedule).toHaveLength(1);
  expect(workflow.on.workflow_dispatch.inputs.delete).toMatchObject({
    type: 'boolean',
    default: false,
  });
  expect(workflow.concurrency).toStrictEqual({
    group: 'scratch-env-sweep',
    'cancel-in-progress': false,
  });
});

test('the sweep step deletes only when a person asked, in the project that CI uses', () => {
  const step = workflow.jobs.sweep.steps.find(({ id }) => id === 'sweep');
  const deletion = ci.jobs.cleanup.steps.find(({ name }) => name === 'Delete temp Permit envs');
  expect(step.run).toBe('node scripts/scratch-env-sweep.mjs');
  expect(step.env).toStrictEqual({
    PROJECT_API_KEY: deletion.env.PROJECT_API_KEY,
    DELETE:
      "${{ (github.event_name == 'workflow_dispatch' && inputs.delete) || " +
      "(github.event_name == 'schedule' && vars.SCRATCH_ENV_SWEEP == 'delete') }}",
  });
});

test('no package is installed in the job that holds the project key', () => {
  const steps = workflow.jobs.sweep.steps.map(({ uses, run }) => uses?.split('@')[0] ?? run);
  expect(steps).toStrictEqual([
    'actions/checkout',
    'actions/setup-node',
    'node scripts/scratch-env-sweep.mjs',
  ]);
});

test('the age is past the end of any CI job', () => {
  const jobs = [ci, backend].flatMap((maker) => Object.values(maker.jobs));
  const longest = Math.max(...jobs.map((job) => job['timeout-minutes'] ?? 0));
  expect(Number(workflow.env.MAX_AGE_HOURS)).toBeGreaterThanOrEqual(6);
  expect(Number(workflow.env.MAX_AGE_HOURS) * 60).toBeGreaterThan(longest);
});

test.each([
  ['ci.yaml', ci.jobs.test, ci.jobs.test.strategy.matrix.include.map(({ node }) => node)],
  ['the tests of backend-e2e.yaml', backend.jobs.test, ['no matrix']],
  ['the cloud PDP tests of backend-e2e.yaml', backend.jobs.cloud, ['no matrix']],
])('every environment key of %s is one the sweep takes', (_maker, job, labels) => {
  const template = job.env.ENV_KEY;
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    const values = {
      'github.run_id': '49056408497',
      'github.run_attempt': '1',
      'matrix.node': label,
    };
    const key = template.replaceAll(
      /\$\{\{ (?<name>[\w.]+) \}\}/gu,
      (_expression, name) => values[name],
    );
    expect(key).not.toContain('undefined');
    expect([key, `${key}-env-1`, `${key}-env-2`].filter((made) => isCiKey(made))).toHaveLength(3);
  }
});
