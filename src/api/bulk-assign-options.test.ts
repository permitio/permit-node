import { expect, test } from 'vitest';

import { MissingUserPolicy, type RoleAssignmentCreate } from '#src/api/role-assignments';
import { createMockPermit, MOCK_API_ORIGIN, MOCK_PDP_ORIGIN } from '#src/tests/helpers/mock-api';

const assignments: RoleAssignmentCreate[] = [{ user: 'new-user', role: 'viewer', tenant: 'east' }];
const report = { assignments_created: 1 };

test.each([
  { proxyFactsViaPdp: false, origin: MOCK_API_ORIGIN },
  { proxyFactsViaPdp: true, origin: MOCK_PDP_ORIGIN },
])(
  'bulkAssign sends each missing-user policy (proxyFactsViaPdp=$proxyFactsViaPdp)',
  async ({ proxyFactsViaPdp, origin }) => {
    const { permit, rest } = createMockPermit({ proxyFactsViaPdp });
    for (const missingUserPolicy of Object.values(MissingUserPolicy)) {
      rest.resolveWith(report);
      expect(
        await permit.api.roleAssignments.bulkAssign(assignments, { missingUserPolicy }),
      ).toStrictEqual(report);
      expect(rest.last).toMatchObject({
        method: 'POST',
        origin,
        path: '/v2/facts/proj/env/role_assignments/bulk',
      });
      expect(rest.last?.params).toStrictEqual({ missing_user_policy: missingUserPolicy });
      expect(rest.last?.data).toStrictEqual(assignments);
    }
    expect(rest.requests).toHaveLength(3);
  },
);

test('bulkAssign sends no policy unless one is given', async () => {
  const { permit, rest } = createMockPermit();
  for (const options of [undefined, {}]) {
    rest.resolveWith(report);
    await permit.api.roleAssignments.bulkAssign(assignments, options);
    expect(rest.last?.params).toStrictEqual({});
    expect(rest.last?.data).toStrictEqual(assignments);
  }
});

test('bulkAssign with a policy surfaces rejected requests without a retry', async () => {
  const { permit, rest } = createMockPermit();
  const statuses = [404, 409, 422, 500];
  for (const status of statuses) {
    rest.rejectWith(status, { message: 'bulk assignment rejected' });
    await expect(
      permit.api.roleAssignments.bulkAssign(assignments, { missingUserPolicy: 'create' }),
      `HTTP ${status}`,
    ).rejects.toMatchObject({ name: 'PermitApiError', status });
  }
  expect(rest.requests).toHaveLength(statuses.length);
});
