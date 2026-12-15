import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { requireCommitCi, requireMainHead } from '#scripts/check-commit-ci.mjs';

const repository = 'permitio/permit-node';
const sha = 'c'.repeat(40);
const githubActionsAppId = 15368;
const run = (name, status = 'completed', conclusion = 'success', appId = githubActionsAppId) => ({
  name,
  status,
  conclusion,
  app: { id: appId },
});

function stubApi(pages, status = 200) {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    return new Response(JSON.stringify({ check_runs: pages[page - 1] ?? [] }), { status });
  };
  return { fetchImpl, requests };
}

const callWith = (fetchImpl, overrides = {}) =>
  requireCommitCi({ repository, sha, token: 'read-token', fetchImpl, ...overrides });

test('a completed successful CI check run passes', async () => {
  const { fetchImpl, requests } = stubApi([[run('lint'), run('CI')]]);
  await expect(callWith(fetchImpl)).resolves.toBeUndefined();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain(`/repos/${repository}/commits/${sha}/check-runs`);
});

test('a failed CI check run blocks the release', async () => {
  const { fetchImpl } = stubApi([[run('CI', 'completed', 'failure')]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('"CI" for');
});

test('a missing CI check run blocks the release', async () => {
  const { fetchImpl } = stubApi([[run('lint'), run('test')]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('No "CI" check run exists');
});

test.each(['cancelled', 'skipped', 'timed_out', 'neutral', 'action_required'])(
  'a completed CI check run concluded %s blocks the release',
  async (conclusion) => {
    const { fetchImpl } = stubApi([[run('CI', 'completed', conclusion)]]);
    await expect(callWith(fetchImpl)).rejects.toThrow(`completed/${conclusion}`);
  },
);

test('a CI check run reporting success before it completes blocks the release', async () => {
  const { fetchImpl } = stubApi([[run('CI', 'queued', 'success')]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('queued/success');
});

test('a CI check run still in progress blocks the release', async () => {
  const { fetchImpl } = stubApi([[run('CI', 'in_progress', null)]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('in_progress/none');
});

test('a successful run under a different name cannot stand in for CI', async () => {
  const { fetchImpl } = stubApi([[run('SDK required checks')]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('No "CI" check run exists');
});

test('a successful CI run from another GitHub App cannot stand in for CI', async () => {
  const { fetchImpl } = stubApi([[run('CI', 'completed', 'success', 1)]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('No "CI" check run exists');
});

test('a stale failed CI run cannot be outvoted by a later success', async () => {
  const { fetchImpl } = stubApi([[run('CI', 'completed', 'failure'), run('CI')]]);
  await expect(callWith(fetchImpl)).rejects.toThrow('"CI" for');
});

test('CI found on a later page of check runs passes', async () => {
  const filler = Array.from({ length: 100 }, (_, index) => run('job-' + index));
  const { fetchImpl, requests } = stubApi([filler, [run('CI')]]);
  await expect(callWith(fetchImpl)).resolves.toBeUndefined();
  expect(requests).toHaveLength(2);
});

test('a commit with more check runs than the page limit fails closed', async () => {
  const full = Array.from({ length: 100 }, (_, index) => run('job-' + index));
  const { fetchImpl, requests } = stubApi(Array.from({ length: 20 }, () => full));
  await expect(callWith(fetchImpl)).rejects.toThrow('more check runs than the 20-page limit');
  expect(requests).toHaveLength(20);
});

test('an API failure fails closed with its status', async () => {
  const { fetchImpl } = stubApi([[run('CI')]], 403);
  await expect(callWith(fetchImpl)).rejects.toThrow('failed with HTTP 403');
});

test('refuses an unreadable repository, SHA or token before any request', async () => {
  const { fetchImpl, requests } = stubApi([[run('CI')]]);
  await expect(callWith(fetchImpl, { repository: 'not a repo' })).rejects.toThrow('owner/name');
  await expect(callWith(fetchImpl, { sha: 'main' })).rejects.toThrow('full 40-character');
  await expect(callWith(fetchImpl, { token: '' })).rejects.toThrow('checks read access');
  expect(requests).toEqual([]);
});

function stubMainRef(object, status = 200) {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    return new Response(JSON.stringify({ object }), { status });
  };
  return { fetchImpl, requests };
}

const headWith = (fetchImpl, overrides = {}) =>
  requireMainHead({ repository, sha, token: 'read-token', fetchImpl, ...overrides });

test('a commit that is still the head of main passes', async () => {
  const { fetchImpl, requests } = stubMainRef({ sha });
  await expect(headWith(fetchImpl)).resolves.toBeUndefined();
  expect(requests).toEqual([`https://api.github.com/repos/${repository}/git/ref/heads/main`]);
});

test('a commit that main has moved past is refused', async () => {
  const newer = 'd'.repeat(40);
  const { fetchImpl } = stubMainRef({ sha: newer });
  await expect(headWith(fetchImpl)).rejects.toThrow(`main is now at ${newer}, not ${sha}`);
});

test('a main ref without a commit SHA fails closed', async () => {
  const { fetchImpl } = stubMainRef({});
  await expect(headWith(fetchImpl)).rejects.toThrow('has no commit SHA');
});

test('a failed read of the main ref fails closed with its status', async () => {
  const { fetchImpl } = stubMainRef({ sha }, 404);
  await expect(headWith(fetchImpl)).rejects.toThrow('failed with HTTP 404');
});

test('refuses an unreadable repository, SHA or token for the main head check', async () => {
  const { fetchImpl, requests } = stubMainRef({ sha });
  await expect(headWith(fetchImpl, { repository: 'not a repo' })).rejects.toThrow('owner/name');
  await expect(headWith(fetchImpl, { sha: 'main' })).rejects.toThrow('full 40-character');
  await expect(headWith(fetchImpl, { token: '' })).rejects.toThrow('checks read access');
  expect(requests).toEqual([]);
});

const script = fileURLToPath(new URL('check-commit-ci.mjs', import.meta.url));
const mainRef = `https://api.github.com/repos/${repository}/git/ref/heads/main`;
// The CLI's fetch stub: CI passed, main is at STUB_MAIN_SHA, and it prints each URL on exit.
const fetchStub =
  'data:text/javascript,' +
  encodeURIComponent(`
const requests = [];
globalThis.fetch = async (url) => {
  requests.push(url);
  const ci = { name: 'CI', status: 'completed', conclusion: 'success', app: { id: 15368 } };
  const body = url.includes('/check-runs')
    ? { check_runs: [ci] }
    : { object: { sha: process.env.STUB_MAIN_SHA } };
  return new Response(JSON.stringify(body), { status: 200 });
};
process.on('exit', () => console.log('requests=' + JSON.stringify(requests)));
`);

function runCli(args, mainSha = sha) {
  return spawnSync(process.execPath, ['--import', fetchStub, script, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: sha,
      GITHUB_TOKEN: 'read-token',
      STUB_MAIN_SHA: mainSha,
    },
    timeout: 10_000,
  });
}

const requestsOf = (stdout) => JSON.parse(/^requests=(?<urls>.*)$/mu.exec(stdout).groups.urls);

test('the CLI without --require-main-head checks CI and never reads the main ref', () => {
  const result = runCli([], 'd'.repeat(40));
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(`"CI" passed for ${sha}.`);
  expect(requestsOf(result.stdout)).toEqual([
    `https://api.github.com/repos/${repository}/commits/${sha}/check-runs?per_page=100&page=1`,
  ]);
});

test('the CLI with --require-main-head passes when the commit is the head of main', () => {
  const result = runCli(['--require-main-head']);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"CI" passed and the commit is the head of main.');
  expect(requestsOf(result.stdout).at(-1)).toBe(mainRef);
});

test('the CLI with --require-main-head refuses a commit that main has moved past', () => {
  const newer = 'd'.repeat(40);
  const result = runCli(['--require-main-head'], newer);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`main is now at ${newer}, not ${sha}`);
  expect(requestsOf(result.stdout)).toContain(mainRef);
});

test('the CLI refuses an unknown argument before any request', () => {
  const result = runCli(['--require-main-heads']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Unknown argument --require-main-heads;');
  expect(requestsOf(result.stdout)).toEqual([]);
});
