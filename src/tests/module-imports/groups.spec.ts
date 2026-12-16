import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('both published entry points register exactly the ten Groups methods', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from 'permitio';
const cjs = createRequire(import.meta.url)('permitio');
for (const sdk of [esm, cjs]) {
  const permit = new sdk.Permit({ token: 'fixture', log: { level: 'silent' } });
  assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(permit.api.groups)).sort(), [
    'assignGroup', 'assignRole', 'assignUser', 'constructor', 'create', 'delete', 'get', 'list',
    'removeGroup', 'removeRole', 'removeUser',
  ]);
}
console.log('GROUPS_EXPORTS_OK');
`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout.trim()).toBe('GROUPS_EXPORTS_OK');
});

const consumer = `
declare const permit: sdk.Permit;
const groups: sdk.IGroupsApi = permit.api.groups;
const create: sdk.GroupCreate = {
  group_instance_key: 'support', group_tenant: 'east', group_resource_type_key: 'team',
};
const member: sdk.GroupAssignUser = { tenant: 'east' };
const role: sdk.GroupAddRole = {
  role: 'reader', resource: 'document', resource_instance: 'report', tenant: 'east',
};
const other: sdk.GroupAssignment = { group_instance_key: 'sales' };
const filters: sdk.IListGroups = {
  tenant: 'east', resource: 'team', search: 'support', page: 2, perPage: 10,
};
const created: Promise<sdk.GroupRead> = groups.create(create);
const got: Promise<sdk.GroupReadSchema> = groups.get('team:support');
const listed: Promise<sdk.PaginatedResultGroupReadSchema> = groups.list(filters);
const defaultList: Promise<sdk.PaginatedResultGroupReadSchema> = groups.list();
const assigned: Promise<sdk.GroupRead> = groups.assignUser('team:support', 'alice', member);
const granted: Promise<sdk.GroupRead> = groups.assignRole('team:support', role);
const removed: Promise<void> = groups.removeUser('team:support', 'alice', member);
const revoked: Promise<void> = groups.removeRole('team:support', role);
const deleted: Promise<void> = groups.delete('team:support');
const joined: Promise<sdk.GroupRead> = groups.assignGroup('team:support', other);
const left: Promise<void> = groups.removeGroup('team:support', other);
// @ts-expect-error Create responses do not promise the internal ID returned by direct reads.
const createdWithId: Promise<sdk.GroupReadSchema> = groups.create(create);
// @ts-expect-error Direct pagination returns the full envelope rather than an array.
const array: Promise<sdk.GroupReadSchema[]> = groups.list();
// @ts-expect-error Group tenant is required for creation.
groups.create({ group_instance_key: 'team:support' });
// @ts-expect-error Membership assignment requires its tenant JSON body.
groups.assignUser('team:support', 'alice');
// @ts-expect-error DELETE membership also requires its tenant JSON body.
groups.removeUser('team:support', 'alice', {});
// @ts-expect-error Role grants require all four identifiers.
groups.assignRole('team:support', { role: 'reader', tenant: 'east' });
// @ts-expect-error Role revocation requires a complete assignment body.
groups.removeRole('team:support', { resource: 'document', resource_instance: 'report' });
// @ts-expect-error Group identifiers must be strings.
groups.get(42);
// @ts-expect-error Pagination is numeric.
groups.list({ page: '2' });
// @ts-expect-error Direct listing always includes counts; it has no includeTotalCount switch.
groups.list({ includeTotalCount: true });
// @ts-expect-error Exact optional properties reject explicitly undefined filters.
groups.list({ tenant: undefined });
// @ts-expect-error The other group is named in a body, not by a bare string.
groups.assignGroup('team:support', 'sales');
// @ts-expect-error DELETE group membership also requires the other group in its JSON body.
groups.removeGroup('team:support', {});
// @ts-expect-error EAP user listing remains deferred.
groups.listUsers('team:support');
// @ts-expect-error EAP role listing remains deferred.
groups.listRoles('team:support');
// @ts-expect-error EAP parent listing remains deferred.
groups.listParents('team:support');
// @ts-expect-error EAP child listing remains deferred.
groups.listChildren('team:support');
void [created, got, listed, defaultList, assigned, granted, removed, revoked, deleted];
void [joined, left];
`;

test(
  'strict ESM and CJS consumers retain precise Groups requests and results',
  () => compileStrictConsumer('Groups', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
