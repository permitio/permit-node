import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const consumer = `
declare const permit: sdk.Permit;
const assignments: sdk.RoleAssignmentCreate[] = [{ user: 'bob', role: 'viewer', tenant: 'east' }];
const options: sdk.IBulkAssignOptions = { missingUserPolicy: sdk.MissingUserPolicy.Create };
const reports: Promise<sdk.BulkRoleAssignmentReport>[] = [
  permit.api.roleAssignments.bulkAssign(assignments),
  permit.api.roleAssignments.bulkAssign(assignments, options),
  permit.api.roleAssignments.bulkAssign(assignments, { missingUserPolicy: 'ignore' }),
];
// @ts-expect-error Only the policies of the API are accepted.
permit.api.roleAssignments.bulkAssign(assignments, { missingUserPolicy: 'skip' });
// @ts-expect-error Public option names use camel case.
permit.api.roleAssignments.bulkAssign(assignments, { missing_user_policy: 'create' });
// @ts-expect-error Only the bulk assignment creates users, not the bulk unassignment.
permit.api.roleAssignments.bulkUnassign(assignments, { missingUserPolicy: 'create' });
void reports;
`;

test(
  'strict ESM and CJS consumers choose the missing-user policy of bulkAssign',
  () => compileStrictConsumer('Bulk assign options', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
