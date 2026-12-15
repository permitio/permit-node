import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const root = fileURLToPath(new URL('../../../', import.meta.url));

const runtimeProbe = `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from 'permitio';
const cjs = createRequire(import.meta.url)('permitio');
for (const [source, target] of [[cjs, esm], [esm, cjs]]) {
  const context = new source.ApiContext();
  context._saveApiKeyAccessibleScope('org', 'project');
  context.setEnvironmentLevelContext('org', 'project', 'environment');
  const options = { token: 'fixture', apiContext: context, log: { level: 'silent' } };
  const first = new target.Permit(options);
  const second = new target.Permit(options);
  assert.notEqual(first.config.apiContext, context);
  assert.notEqual(first.config.apiContext, second.config.apiContext);
  assert.equal(
    first.config.apiContext.permittedAccessLevel,
    source.ApiKeyLevel.PROJECT_LEVEL_API_KEY,
  );
  assert.deepEqual(first.config.apiContext.environmentContext, {
    projId: 'project', envId: 'environment',
  });
  assert.throws(() => first.config.apiContext.setProjectLevelContext('org', 'forbidden-project'));
  context.setEnvironmentLevelContext('org', 'project', 'caller-environment');
  first.config.apiContext.setEnvironmentLevelContext('org', 'project', 'first-environment');
  assert.equal(context.environment, 'caller-environment');
  assert.equal(first.config.apiContext.environment, 'first-environment');
  assert.equal(second.config.apiContext.environment, 'environment');
  const restricted = new source.ApiContext();
  restricted._saveApiKeyAccessibleScope('org', 'project', 'only-environment');
  restricted.setEnvironmentLevelContext('org', 'project', 'only-environment');
  const restrictedClient = new target.Permit({ ...options, apiContext: restricted });
  assert.throws(() =>
    restrictedClient.config.apiContext.setProjectLevelContext('org', 'forbidden-project'));
  assert.throws(() =>
    restrictedClient.config.apiContext.setEnvironmentLevelContext(
      'org', 'project', 'forbidden-environment'));
  const uninitialized = new source.ApiContext();
  const emptyClient = new target.Permit({ ...options, apiContext: uninitialized });
  assert.equal(emptyClient.config.apiContext.contextLevel, 0);
  assert.equal(
    emptyClient.config.apiContext.permittedAccessLevel,
    source.ApiKeyLevel.WAIT_FOR_INIT,
  );
}
console.log('MIXED_CONTEXT_OK');
`;

test('package-name CJS/ESM contexts keep permissions and separate mutable selections', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', runtimeProbe],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  expect(stdout.trim()).toBe('MIXED_CONTEXT_OK');
});

const consumer = `
import commonjs = require('permitio');
const fromCommonjs: sdk.ApiContext = new commonjs.ApiContext();
new sdk.Permit({ token: 'typecheck-only', apiContext: fromCommonjs });
const fromEsm: commonjs.ApiContext = new sdk.ApiContext();
new commonjs.Permit({ token: 'typecheck-only', apiContext: fromEsm });
// @ts-expect-error Both directions require the complete ApiContext type.
new sdk.Permit({ token: 'typecheck-only', apiContext: { setEnvironmentLevelContext() {} } });
// @ts-expect-error A CJS consumer also rejects an incomplete context.
new commonjs.Permit({ token: 'typecheck-only', apiContext: {} });
`;

test(
  'strict consumers can pass complete contexts in both module directions',
  () => compileStrictConsumer('Mixed context', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
