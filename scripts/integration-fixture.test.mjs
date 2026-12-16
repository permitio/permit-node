import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';

import { discoverTestFiles, evaluateTestReport } from '#scripts/test-report.mjs';

const root = dirname(import.meta.dirname);
const sharedProject = { id: 'proj', key: 'provided-project', name: 'Provided Project' };
// CI's ENV_KEY for one Node leg; the suite derives the keys it creates from it.
const OWNER = 'node-sdk-ci-1-1-nfixture';

/**
 * A loopback control plane. `absenceStatus` answers reads of absent entities once the suite has
 * created one, so the reads before any create still see the 404 of a clean environment.
 */
async function integrationFixture({ lostProjectReply = false, absenceStatus = 404 } = {}) {
  const projects = new Map([[sharedProject.key, sharedProject]]);
  const environments = new Map();
  const copies = new Map();
  const requests = [];
  const failures = [];
  let created = false;
  const absent = () => (created ? absenceStatus : 404);

  /** Replies to one request from the stored state, or throws when the suite must not send it. */
  function answer({ request, response, url, body, reply }) {
    const path = url.pathname;
    if (path === '/v2/api-key/scope' && request.method === 'GET') {
      const token = request.headers.authorization;
      if (token === 'Bearer org-key') return reply(200, { organization_id: 'org' });
      if (token === 'Bearer project-key') {
        return reply(200, { organization_id: 'org', project_id: sharedProject.id });
      }
      if (token === 'Bearer env-key') {
        return reply(200, {
          organization_id: 'org',
          project_id: 'proj',
          environment_id: 'env',
        });
      }
      throw new Error('Unexpected loopback scope key');
    }
    if (path === '/v2/facts/proj/env/users' && request.method === 'GET') {
      expect(url.searchParams.get('search')).toMatch(/^absent-/u);
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.get('per_page')).toBe('2');
      return reply(200, { data: [], total_count: 0 });
    }
    if (path === '/v2/projects' && request.method === 'POST') {
      if (projects.has(body.key)) return reply(409, { message: 'project exists' });
      const project = { ...body, id: `id-${body.key}`, description: null };
      projects.set(project.key, project);
      created = true;
      if (lostProjectReply) return response.destroy();
      return reply(201, project);
    }
    const segments = path.split('/').filter(Boolean);
    if (segments[0] === 'v2' && segments[1] === 'projects') {
      const project = [...projects.values()].find((value) =>
        [value.key, value.id].includes(segments[2]),
      );
      if (request.method === 'GET' && segments.length === 3) {
        return reply(project ? 200 : absent(), project ?? { message: 'absent' });
      }
      if (request.method === 'DELETE' && segments.length === 3) {
        expect(segments[2]).not.toBe(sharedProject.key);
        expect(segments[2]).not.toBe(sharedProject.id);
        if (!projects.delete(segments[2])) return reply(404, { message: 'absent' });
        for (const key of environments.keys()) {
          if (key.startsWith(`${segments[2]}/`)) environments.delete(key);
        }
        return reply(204);
      }
      if (project && segments[3] === 'envs') {
        const key = `${project.key}/${segments[4]}`;
        if (request.method === 'POST' && segments.length === 4) {
          const entry = `${project.key}/${body.key}`;
          if (environments.has(entry)) return reply(409, { message: 'environment exists' });
          const environment = {
            ...body,
            id: `id-${body.key}`,
            project_id: project.id,
            description: null,
          };
          environments.set(entry, environment);
          created = true;
          return reply(201, environment);
        }
        if (request.method === 'GET' && segments.length === 4) {
          return reply(
            200,
            [...environments.entries()]
              .filter(([entry]) => entry.startsWith(`${project.key}/`))
              .map(([, value]) => value),
          );
        }
        if (request.method === 'DELETE' && segments.length === 5) {
          if (!environments.delete(key)) return reply(404, { message: 'absent' });
          return reply(204);
        }
        if (request.method === 'GET' && segments.length === 5) {
          const environment = environments.get(key);
          return reply(environment ? 200 : absent(), environment ?? { message: 'absent' });
        }
        // The copy ends with the second read of its result.
        if (path.endsWith('/copy/async') && request.method === 'POST') {
          expect(environments.has(key)).toBe(true);
          copies.set('copy-1', { source: key, target: body.target_env.new, reads: 0 });
          return reply(202, { task_id: 'copy-1', status: 'processing' });
        }
        if (path.endsWith('/copy/async/copy-1/result') && request.method === 'GET') {
          const copy = copies.get('copy-1');
          expect(copy.source).toBe(key);
          copy.reads += 1;
          if (copy.reads === 1) return reply(200, { task_id: 'copy-1', status: 'processing' });
          const result = { ...copy.target, id: `id-${copy.target.key}`, project_id: project.id };
          environments.set(`${project.key}/${copy.target.key}`, result);
          return reply(200, { task_id: 'copy-1', status: 'success', result });
        }
      }
      if (!project && segments[3] === 'envs') {
        return reply(absent(), { message: 'project absent' });
      }
    }
    throw new Error(`Unqueued integration fixture request: ${request.method} ${path}`);
  }

  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      text += chunk;
    });
    request.on('end', () => {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const body = text ? JSON.parse(text) : undefined;
        const captured = { method: request.method, path: url.pathname, body };
        requests.push(captured);
        const reply = (status, value) => {
          captured.status = status;
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(value));
        };
        answer({ request, response, url, body, reply });
      } catch (error) {
        failures.push(error);
        response.writeHead(500).end('{"message":"integration fixture failed"}');
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
    expect(failures).toStrictEqual([]);
  });
  return { url: `http://127.0.0.1:${server.address().port}`, projects, environments, requests };
}

async function runIntegration(fixture, optionalKeys, testName) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-integration-fixture-'));
  const output = join(directory, 'report.json');
  onTestFinished(() => {
    unlinkSync(output);
    rmdirSync(directory);
  });
  const child = spawn(
    process.execPath,
    [
      join(root, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--project',
      'integration',
      '--reporter=json',
      `--outputFile=${output}`,
      '--maxWorkers=1',
      ...(testName ? ['--testNamePattern', testName] : []),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        PDP_API_KEY: 'env-key',
        PERMIT_API_KEY: 'env-key',
        ENV_KEY: OWNER,
        ORG_PDP_API_KEY: '',
        PROJECT_PDP_API_KEY: '',
        PDP_CONTROL_PLANE: fixture.url,
        PDP_URL: fixture.url,
        NO_PROXY: '127.0.0.1',
        ...optionalKeys,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let diagnostics = '';
  child.stdout.on('data', (chunk) => {
    diagnostics += chunk;
  });
  child.stderr.on('data', (chunk) => {
    diagnostics += chunk;
  });
  const timer = setTimeout(() => child.kill(), 15_000);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  }).finally(() => clearTimeout(timer));
  return { code, diagnostics, report: JSON.parse(readFileSync(output, 'utf8')) };
}

test.each(['', '  '])(
  'absent optional keys %j report unavailable while the real environment suite executes',
  async (key) => {
    const fixture = await integrationFixture();
    const run = await runIntegration(fixture, { ORG_PDP_API_KEY: key, PROJECT_PDP_API_KEY: key });
    expect(run.code, run.diagnostics).toBe(0);
    const summary = evaluateTestReport(run.report, {
      root,
      expectedFiles: discoverTestFiles(root, ['integration']),
      env: {},
    });
    expect(summary).toMatchObject({ status: 'PARTIAL', executed: 1, errors: [] });
    expect(summary.limitations).toHaveLength(3);
    expect(summary.limitations.every((entry) => entry.status === 'UNAVAILABLE')).toBe(true);
    expect(fixture.requests.map(({ method, path }) => `${method} ${path}`)).toStrictEqual([
      'GET /v2/api-key/scope',
      'GET /v2/facts/proj/env/users',
    ]);
  },
  20_000,
);

test('a supplied wrong-scope key fails without writing any fixture', async () => {
  const fixture = await integrationFixture();
  const run = await runIntegration(fixture, { ORG_PDP_API_KEY: 'env-key' });
  expect(run.code, run.diagnostics).toBe(1);
  expect(run.report.numFailedTests).toBe(1);
  expect(fixture.requests.every((request) => request.method === 'GET')).toBe(true);
  expect(fixture.projects.size).toBe(1);
}, 20_000);

test('removes and verifies owned projects and environments, not the supplied project', async () => {
  const fixture = await integrationFixture();
  const run = await runIntegration(fixture, {
    ORG_PDP_API_KEY: 'org-key',
    PROJECT_PDP_API_KEY: 'project-key',
  });
  expect(run.code, run.diagnostics).toBe(0);
  expect(run.report.numPassedTests).toBe(4);
  expect([...fixture.projects.values()]).toStrictEqual([sharedProject]);
  expect(fixture.environments.size).toBe(0);
  const created = fixture.requests.filter((request) => request.method === 'POST');
  expect(created.map(({ body }) => (body.target_env?.new ?? body).key)).toStrictEqual([
    `${OWNER}-proj`,
    `${OWNER}-env-1`,
    `${OWNER}-env-2`,
    `${OWNER}-env-1`,
    `${OWNER}-env-2`,
    `${OWNER}-env-1`,
    `${OWNER}-env-2`,
  ]);
  const removed = fixture.requests.filter((request) => request.method === 'DELETE');
  // Each test first deletes its keys, which finds nothing here, then deletes what it created.
  expect(removed.filter(({ status }) => status === 404)).toHaveLength(5);
  expect(removed.filter(({ status }) => status === 204)).toHaveLength(7);
  for (const request of removed) {
    expect(
      fixture.requests
        .slice(fixture.requests.indexOf(request) + 1)
        .some((read) => read.method === 'GET' && read.path === request.path && read.status === 404),
    ).toBe(true);
  }
}, 20_000);

test('a local run first deletes what an interrupted run left behind', async () => {
  const fixture = await integrationFixture();
  const leftover = { id: 'id-node-sdk-local-proj', key: 'node-sdk-local-proj', name: 'Leftover' };
  fixture.projects.set(leftover.key, leftover);
  for (const project of [leftover, sharedProject]) {
    for (const key of ['node-sdk-local-env-1', 'node-sdk-local-env-2']) {
      fixture.environments.set(`${project.key}/${key}`, { key, project_id: project.id });
    }
  }
  const run = await runIntegration(fixture, {
    ENV_KEY: '',
    ORG_PDP_API_KEY: 'org-key',
    PROJECT_PDP_API_KEY: 'project-key',
  });
  expect(run.code, run.diagnostics).toBe(0);
  expect(run.report.numPassedTests).toBe(4);
  expect([...fixture.projects.values()]).toStrictEqual([sharedProject]);
  expect(fixture.environments.size).toBe(0);
}, 20_000);

test('project cleanup is registered before a committed create loses its response', async () => {
  const fixture = await integrationFixture({ lostProjectReply: true });
  const run = await runIntegration(
    fixture,
    { ORG_PDP_API_KEY: 'org-key' },
    'environment creation with org level api key',
  );
  expect(run.code, run.diagnostics).toBe(1);
  expect([...fixture.projects.values()]).toStrictEqual([sharedProject]);
  const create = fixture.requests.find((request) => request.method === 'POST');
  expect(create).toBeDefined();
  const path = `/v2/projects/${create.body.key}`;
  const lastRequests = fixture.requests.slice(-2);
  expect(lastRequests.map((request) => `${request.method} ${request.path}`)).toStrictEqual([
    `DELETE ${path}`,
    `GET ${path}`,
  ]);
}, 20_000);

test('non-404 cleanup verification errors fail the actual integration suite', async () => {
  const fixture = await integrationFixture({ absenceStatus: 403 });
  const run = await runIntegration(
    fixture,
    { ORG_PDP_API_KEY: 'org-key' },
    'environment creation with org level api key',
  );
  expect(run.code, run.diagnostics).toBe(1);
  expect(run.report.numFailedTests).toBe(1);
  expect([...fixture.projects.values()]).toStrictEqual([sharedProject]);
  expect(
    run.report.testResults
      .flatMap((file) => file.assertionResults)
      .flatMap((entry) => entry.failureMessages)
      .join('\n'),
  ).toContain('cleanup failed:');
}, 20_000);
