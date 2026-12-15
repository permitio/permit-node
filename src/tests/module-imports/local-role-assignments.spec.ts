import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const consumer = `
declare const permit: sdk.IPermitClient;
const query: sdk.ILocalRoleAssignmentsQuery = {
  user: 'alice', role: 'reader', tenant: 'east', resource: 'document',
  resourceInstance: 'document:one', page: 1, perPage: 30,
};
const config: sdk.CheckConfig = { timeout: 0, throwOnError: false, useOpa: false };
const result: Promise<sdk.ILocalRoleAssignment[]> = permit.getLocalRoleAssignments(query, config);
const unfiltered: Promise<sdk.ILocalRoleAssignment[]> = permit.getLocalRoleAssignments();
const tenant: sdk.ILocalRoleAssignment = { user: 'alice', role: 'reader', tenant: 'east' };
const resource: sdk.ILocalRoleAssignment = { ...tenant, resource_instance: 'document:one' };
const nullable: sdk.ILocalRoleAssignment = { ...tenant, resource_instance: null, future: false };
async function read() {
  const rows = await result;
  const first = rows[0];
  if (first) {
    const user: string = first.user;
    const role: string = first.role;
    const tenantKey: string = first.tenant;
    const instance: string | null | undefined = first.resource_instance;
    const extra: unknown = first['future'];
    // @ts-expect-error Local rows do not establish control-plane physical IDs.
    const id: string = first['id'];
    // @ts-expect-error Local rows are not complete control-plane records.
    const controlPlane: sdk.RoleAssignmentRead = first;
    void [user, role, tenantKey, instance, extra, id, controlPlane];
  }
  // @ts-expect-error One local page is a bare array, without a total-count envelope.
  void rows.total_count;
  // @ts-expect-error Local rows have keys and optional instances, not the authorized-user shape.
  const authorized: sdk.IAuthorizedUserAssignment[] = rows;
  void authorized;
}
// @ts-expect-error Local query filters must be strings.
permit.getLocalRoleAssignments({ user: 7 });
// @ts-expect-error Local pagination uses a numeric page size.
permit.getLocalRoleAssignments({ perPage: '30' });
// @ts-expect-error The public query maps camelCase to wire names internally.
permit.getLocalRoleAssignments({ resource_instance: 'document:one' });
// @ts-expect-error Total-count control-plane options are not local PDP filters.
permit.getLocalRoleAssignments({ includeTotalCount: true });
// @ts-expect-error Local reads have no context input.
permit.getLocalRoleAssignments({ context: { enabled: true } });
// @ts-expect-error CheckConfig cannot add query-specific tenancy or context.
permit.getLocalRoleAssignments({}, { tenant: 'east' });
// @ts-expect-error Exact optional fields cannot be explicitly undefined.
permit.getLocalRoleAssignments({ resourceInstance: undefined });
// @ts-expect-error Query null is not an omitted filter.
permit.getLocalRoleAssignments({ tenant: null });
// @ts-expect-error Required assignment fields retain string types.
const invalid: sdk.ILocalRoleAssignment = { user: 7, role: 'reader', tenant: 'east' };
// @ts-expect-error Optional response instances cannot be explicitly undefined.
const undefinedInstance: sdk.ILocalRoleAssignment = { ...tenant, resource_instance: undefined };
const controlPlane = permit.api.roleAssignments.list({ includeTotalCount: true });
void [result, unfiltered, resource, nullable, read, invalid, undefinedInstance, controlPlane];
`;

test(
  'strict ESM/CJS consumers distinguish local and control-plane assignments',
  () => compileStrictConsumer('Local role-assignment', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
