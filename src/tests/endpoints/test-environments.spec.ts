import type pino from 'pino';
import type { TestContext } from 'vitest';

import {
  ApiKeyLevel,
  type EnvironmentCreate,
  type EnvironmentRead,
  Permit,
  type ProjectCreate,
  type ProjectRead,
} from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let logger: pino.Logger;

// The suites below exercise org- and project-scoped clients (constructed at
// module scope). createTestClient() is still invoked in beforeAll so the suite
// honors the same PDP_API_KEY gate as the rest of the integration tests.
beforeAll(() => {
  ({ logger } = createTestClient());
});

// CI sets ENV_KEY to a key unique to the run, attempt and Node leg, so legs that run together
// never share these keys, and a cleanup job can derive them after a cancelled run. A local run
// uses fixed keys. Each test deletes its keys before creating them, so whatever an interrupted
// run left behind is removed by the next run.
const OWNER = process.env['ENV_KEY']?.trim() || 'node-sdk-local';
const TEST_PROJECT: ProjectCreate = { key: `${OWNER}-proj`, name: `Node Project ${OWNER}` };
const CREATED_ENVIRONMENTS: EnvironmentCreate[] = [
  { key: `${OWNER}-env-1`, name: `Node Env 1 ${OWNER}` },
  { key: `${OWNER}-env-2`, name: `Node Env 2 ${OWNER}` },
];
const CREATED_KEYS = CREATED_ENVIRONMENTS.map((env) => env.key);
const orgKey = process.env['ORG_PDP_API_KEY'];
const projectKey = process.env['PROJECT_PDP_API_KEY'];

const permitWithOrgLevelApiKey = new Permit({
  token: orgKey?.trim() ? orgKey : process.env['PDP_API_KEY'] || '',
  pdp: process.env['PDP_URL'] || 'http://localhost:7766',
  apiUrl: process.env['PDP_CONTROL_PLANE'] || 'https://api.permit.io',
  log: {
    level: 'debug',
  },
});

const permitWithProjectLevelApiKey = new Permit({
  token: projectKey?.trim() ? projectKey : process.env['PDP_API_KEY'] || '',
  pdp: process.env['PDP_URL'] || 'http://localhost:7766',
  apiUrl: process.env['PDP_CONTROL_PLANE'] || 'https://api.permit.io',
  log: {
    level: 'debug',
  },
});

/** Deletes the org-level test's project, and with it the environments created in it. */
function deleteTestProject(client: Permit): Promise<void> {
  return cleanUp({
    [`project ${TEST_PROJECT.key}`]: () => client.api.projects.delete(TEST_PROJECT.key),
    [`verify project ${TEST_PROJECT.key} absent`]: () =>
      expectNotFound(
        () => client.api.projects.get(TEST_PROJECT.key),
        `project ${TEST_PROJECT.key}`,
      ),
  });
}

/** Deletes the test's environments from the project, tolerating ones that do not exist. */
function deleteCreatedEnvironments(client: Permit, targetProjectKey: string): Promise<void> {
  const steps: Record<string, () => Promise<void>> = {};
  for (const key of CREATED_KEYS) {
    steps[`environment ${key} in project ${targetProjectKey}`] = () =>
      client.api.environments.delete(targetProjectKey, key);
    steps[`verify environment ${key} absent`] = () =>
      expectNotFound(
        () => client.api.environments.get(targetProjectKey, key),
        `environment ${key}`,
      );
  }
  return cleanUp(steps);
}

async function createEnvironments(client: Permit, project: ProjectRead): Promise<void> {
  for (const environmentData of CREATED_ENVIRONMENTS) {
    logger.info(`creating environment: ${environmentData.key}`);
    const environment: EnvironmentRead = await client.api.environments.create(
      project.key,
      environmentData,
    );
    expect(environment.key).toBe(environmentData.key);
    expect(environment.name).toBe(environmentData.name);
    // The API returns null for a description that was never set.
    expect(environment.description ?? undefined).toBe(environmentData.description);
    expect(environment.project_id).toBe(project.id);
  }
}

async function expectCreatedEnvironmentsListed(
  client: Permit,
  targetProjectKey: string,
): Promise<void> {
  const environments = await client.api.environments.list({ projectKey: targetProjectKey });
  const listedKeys = environments.map((env) => env.key);
  expect(listedKeys).toEqual(expect.arrayContaining(CREATED_KEYS));
}

/**
 * Reports unavailable coverage when an optional key is absent. A supplied key must have the
 * requested scope; authentication, network and incorrect-scope errors fail the test.
 */
async function skipUnlessKeyLevel(
  ctx: TestContext,
  client: Permit,
  level: ApiKeyLevel,
  keyVariable: string,
): Promise<void> {
  if (!process.env[keyVariable]?.trim()) {
    const reason = `PER-16569: ${keyVariable} is not set; ${level} coverage unavailable`;
    ctx.task.meta.coverageUnavailable = reason;
    ctx.skip(reason);
  }
  await client.api.ensureAccessLevel(level);
}

it('environment creation with org level api key', async (ctx) => {
  const client = permitWithOrgLevelApiKey;

  await skipUnlessKeyLevel(ctx, client, ApiKeyLevel.ORGANIZATION_LEVEL_API_KEY, 'ORG_PDP_API_KEY');
  expect(client.config.apiContext.permittedAccessLevel).toBe(
    ApiKeyLevel.ORGANIZATION_LEVEL_API_KEY,
  );

  await describeApiErrors(logger, async () => {
    await deleteTestProject(client);
    ctx.onTestFinished(() => deleteTestProject(client));
    logger.info(`creating project: ${TEST_PROJECT.key}`);
    const project = await client.api.projects.create(TEST_PROJECT);
    expect(project.key).toBe(TEST_PROJECT.key);
    expect(project.name).toBe(TEST_PROJECT.name);
    expect(project.description ?? undefined).toBe(TEST_PROJECT.description);

    ctx.onTestFinished(() => deleteCreatedEnvironments(client, project.key));
    await createEnvironments(client, project);
    await expectCreatedEnvironmentsListed(client, project.key);

    const [firstEnvironment] = CREATED_ENVIRONMENTS;
    assert(firstEnvironment !== undefined);
    const testEnvironment = await client.api.environments.get(project.key, firstEnvironment.key);
    expect(testEnvironment.key).toBe(firstEnvironment.key);
    expect(testEnvironment.name).toBe(firstEnvironment.name);
    expect(testEnvironment.description ?? undefined).toBe(firstEnvironment.description);
  });
});

it('environment creation with project level api key', async (ctx) => {
  const client = permitWithProjectLevelApiKey;

  await skipUnlessKeyLevel(ctx, client, ApiKeyLevel.PROJECT_LEVEL_API_KEY, 'PROJECT_PDP_API_KEY');
  expect(client.config.apiContext.permittedAccessLevel).toBe(ApiKeyLevel.PROJECT_LEVEL_API_KEY);

  await describeApiErrors(logger, async () => {
    const projectId = client.config.apiContext.project;
    expect(projectId).toBeTruthy();

    const project = await client.api.projects.get(String(projectId));
    expect(String(project.id)).toBe(String(projectId));

    await deleteCreatedEnvironments(client, project.key);
    ctx.onTestFinished(() => deleteCreatedEnvironments(client, project.key));
    await createEnvironments(client, project);
    await expectCreatedEnvironmentsListed(client, project.key);
  });
});

it('environment copy with project level api key', async (ctx) => {
  const client = permitWithProjectLevelApiKey;
  const { environments } = client.api;
  const [source, copy] = CREATED_ENVIRONMENTS;
  assert(source !== undefined && copy !== undefined);

  await skipUnlessKeyLevel(ctx, client, ApiKeyLevel.PROJECT_LEVEL_API_KEY, 'PROJECT_PDP_API_KEY');

  await describeApiErrors(logger, async () => {
    const { project } = client.config.apiContext;
    assert(project !== null);
    await deleteCreatedEnvironments(client, project);
    // A copy that is still running after a failure can make its target again. In CI the cleanup job
    // deletes both keys once more, and a local run deletes them when it starts.
    ctx.onTestFinished(() => deleteCreatedEnvironments(client, project));
    await environments.create(project, source);

    const started = await environments.copyAsync(project, source.key, {
      target_env: { new: copy },
    });
    const finished = await waitFor(
      () => environments.getCopyResult(project, source.key, started.task_id, 5),
      ({ status }) => status !== 'processing',
      { timeoutMs: 180_000, message: `the copy into ${copy.key} did not end` },
    );
    expect(finished, JSON.stringify(finished)).toMatchObject({
      task_id: started.task_id,
      status: 'success',
      result: { key: copy.key },
    });
    expect((await environments.get(project, copy.key)).id).toBe(finished.result?.id);
  });
});
