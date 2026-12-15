import { type IPermitClient, PermitApiError } from '#src/index';
import { createMockPermit } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

type Api = IPermitClient['api'];
type Call = [name: string, run: (api: Api) => Promise<unknown>];

const ASSIGNMENT = { user: 'user-1', role: 'viewer', tenant: 'tenant-1' };
const TUPLE = { subject: 'user:user-1', relation: 'owner', object: 'doc:doc-1' };
const USER = { key: 'user-1' };

const ENVIRONMENT_CALLS: Call[] = [
  [
    'conditionSetRules.delete',
    (api) =>
      api.conditionSetRules.delete({
        user_set: 'employees',
        permission: 'doc:read',
        resource_set: 'docs',
      }),
  ],
  ['conditionSets.list', (api) => api.conditionSets.list()],
  ['conditionSets.update', (api) => api.conditionSets.update('employees', { name: 'Staff' })],
  ['conditionSets.delete', (api) => api.conditionSets.delete('employees')],
  ['relationshipTuples.delete', (api) => api.relationshipTuples.delete(TUPLE)],
  [
    'relationshipTuples.bulkRelationshipTuples',
    (api) => api.relationshipTuples.bulkRelationshipTuples([TUPLE]),
  ],
  [
    'relationshipTuples.bulkUnRelationshipTuples',
    (api) => api.relationshipTuples.bulkUnRelationshipTuples([TUPLE]),
  ],
  ['actionGroups.list', (api) => api.actionGroups.list({ resourceKey: 'doc' })],
  ['actionGroups.update', (api) => api.actionGroups.update('doc', 'edit', { name: 'Edit' })],
  ['actionGroups.delete', (api) => api.actionGroups.delete('doc', 'edit')],
  ['resourceActions.list', (api) => api.resourceActions.list({ resourceKey: 'doc' })],
  ['resourceActions.update', (api) => api.resourceActions.update('doc', 'read', { name: 'Read' })],
  ['resourceActions.delete', (api) => api.resourceActions.delete('doc', 'read')],
  ['resourceAttributes.list', (api) => api.resourceAttributes.list({ resourceKey: 'doc' })],
  [
    'resourceAttributes.update',
    (api) => api.resourceAttributes.update('doc', 'size', { type: 'number' }),
  ],
  ['resourceAttributes.delete', (api) => api.resourceAttributes.delete('doc', 'size')],
  ['resourceInstances.list', (api) => api.resourceInstances.list()],
  [
    'resourceInstances.update',
    (api) => api.resourceInstances.update('doc:doc-1', { attributes: { size: 1 } }),
  ],
  ['resourceInstances.delete', (api) => api.resourceInstances.delete('doc:doc-1')],
  ['resourceRelations.delete', (api) => api.resourceRelations.delete('doc', 'parent')],
  ['resourceRoles.list', (api) => api.resourceRoles.list({ resourceKey: 'doc' })],
  ['resourceRoles.update', (api) => api.resourceRoles.update('doc', 'editor', { name: 'Editor' })],
  ['resourceRoles.delete', (api) => api.resourceRoles.delete('doc', 'editor')],
  [
    'resourceRoles.assignPermissions',
    (api) => api.resourceRoles.assignPermissions('doc', 'editor', ['read']),
  ],
  [
    'resourceRoles.removePermissions',
    (api) => api.resourceRoles.removePermissions('doc', 'editor', ['read']),
  ],
  ['resources.list', (api) => api.resources.list()],
  ['resources.replace', (api) => api.resources.replace('doc', { name: 'Doc', actions: {} })],
  ['resources.update', (api) => api.resources.update('doc', { name: 'Doc' })],
  ['resources.delete', (api) => api.resources.delete('doc')],
  ['roleAssignments.bulkUnassign', (api) => api.roleAssignments.bulkUnassign([ASSIGNMENT])],
  ['roles.list', (api) => api.roles.list()],
  ['roles.update', (api) => api.roles.update('viewer', { name: 'Viewer' })],
  ['roles.delete', (api) => api.roles.delete('viewer')],
  ['roles.assignPermissions', (api) => api.roles.assignPermissions('viewer', ['doc:read'])],
  ['roles.removePermissions', (api) => api.roles.removePermissions('viewer', ['doc:read'])],
  ['tenants.listTenantUsers', (api) => api.tenants.listTenantUsers({ tenantKey: 'tenant-1' })],
  ['tenants.update', (api) => api.tenants.update('tenant-1', { name: 'Tenant' })],
  ['tenants.delete', (api) => api.tenants.delete('tenant-1')],
  ['tenants.deleteTenantUser', (api) => api.tenants.deleteTenantUser('tenant-1', 'user-1')],
  ['users.assignRole', (api) => api.users.assignRole(ASSIGNMENT)],
  ['users.unassignRole', (api) => api.users.unassignRole(ASSIGNMENT)],
  ['users.bulkUserCreate', (api) => api.users.bulkUserCreate([USER])],
  ['users.bulkUserDelete', (api) => api.users.bulkUserDelete(['user-1'])],
  ['users.bulkUserReplace', (api) => api.users.bulkUserReplace([USER])],
  ['users.getAssignedRoles', (api) => api.users.getAssignedRoles({ user: 'user-1' })],
];

const ORGANIZATION_CALLS: Call[] = [
  ['environments.list', (api) => api.environments.list({ projectKey: 'proj' })],
  ['environments.getStats', (api) => api.environments.getStats('proj', 'env')],
  ['environments.getApiKey', (api) => api.environments.getApiKey('proj', 'env')],
  ['environments.update', (api) => api.environments.update('proj', 'env', { name: 'Env' })],
  [
    'environments.copy',
    (api) => api.environments.copy('proj', 'env', { target_env: { existing: 'other-env' } }),
  ],
  ['projects.list', (api) => api.projects.list()],
  ['projects.update', (api) => api.projects.update('proj', { name: 'Project' })],
  ['projects.delete', (api) => api.projects.delete('proj')],
];

describe('a failed request rejects with PermitApiError (unit)', () => {
  describe.each([
    ['environment' as const, ENVIRONMENT_CALLS],
    ['organization' as const, ORGANIZATION_CALLS],
  ])('with an %s-level context', (contextLevel, calls) => {
    it.each(calls)('%s', async (_name, run) => {
      const { permit, rest } = createMockPermit({ contextLevel });
      rest.rejectWith(403, { message: 'not allowed' });

      const error = await rejectionOf(run(permit.api));

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error).toMatchObject({ status: 403, message: 'not allowed' });
      expect(rest.requests).toHaveLength(1);
    });
  });
});
