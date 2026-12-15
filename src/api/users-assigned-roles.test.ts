import { expectTypeOf } from 'vitest';

import {
  type PaginatedResultRoleAssignmentDetailedRead,
  type PaginatedResultRoleAssignmentRead,
  type ReturnListRoleAssignments,
  type RoleAssignmentDetailedRead,
  type RoleAssignmentRead,
} from '#src/api/role-assignments';
import { type IBaseGetUserRoles } from '#src/api/users';
import { createMockPermit } from '#src/tests/helpers/mock-api';

type AnyAssignedRoles =
  | RoleAssignmentRead[]
  | RoleAssignmentDetailedRead[]
  | PaginatedResultRoleAssignmentRead
  | PaginatedResultRoleAssignmentDetailedRead;

it('types getAssignedRoles from runtime and literal count/detail flags', () => {
  type Plain = ReturnListRoleAssignments<{ user: string }>;
  type Counted = ReturnListRoleAssignments<{ user: string; includeTotalCount: true }>;
  type Detailed = ReturnListRoleAssignments<{ user: string; detailed: true }>;
  type Both = ReturnListRoleAssignments<{ user: string; detailed: true; includeTotalCount: true }>;
  type RuntimeCount = ReturnListRoleAssignments<{ user: string; includeTotalCount: boolean }>;
  type RuntimeDetail = ReturnListRoleAssignments<{ user: string; detailed: boolean }>;
  type Optional = ReturnListRoleAssignments<{ user: string; includeTotalCount?: boolean }>;
  expectTypeOf<Plain>().toEqualTypeOf<RoleAssignmentRead[]>();
  expectTypeOf<Counted>().toEqualTypeOf<PaginatedResultRoleAssignmentRead>();
  expectTypeOf<Detailed>().toEqualTypeOf<RoleAssignmentDetailedRead[]>();
  expectTypeOf<Both>().toEqualTypeOf<PaginatedResultRoleAssignmentDetailedRead>();
  // A runtime boolean can return either shape, so the result is the union.
  expectTypeOf<RuntimeCount>().toEqualTypeOf<
    RoleAssignmentRead[] | PaginatedResultRoleAssignmentRead
  >();
  expectTypeOf<RuntimeDetail>().toEqualTypeOf<
    RoleAssignmentRead[] | RoleAssignmentDetailedRead[]
  >();
  expectTypeOf<Optional>().toEqualTypeOf<
    RoleAssignmentRead[] | PaginatedResultRoleAssignmentRead
  >();
});

it('types getAssignedRoles for two runtime flags and for detailed with a runtime count', () => {
  type BothRuntime = ReturnListRoleAssignments<{
    user: string;
    detailed: boolean;
    includeTotalCount: boolean;
  }>;
  type DetailedRuntimeCount = ReturnListRoleAssignments<{
    user: string;
    detailed: true;
    includeTotalCount: boolean;
  }>;
  expectTypeOf<BothRuntime>().toEqualTypeOf<AnyAssignedRoles>();
  expectTypeOf<DetailedRuntimeCount>().toEqualTypeOf<
    RoleAssignmentDetailedRead[] | PaginatedResultRoleAssignmentDetailedRead
  >();
});

it('types getAssignedRoles called with IBaseGetUserRoles arguments', () => {
  const { permit } = createMockPermit();
  // This parameter type leaves both flags open, so every result shape is possible.
  const withParams = (params: IBaseGetUserRoles) => permit.api.users.getAssignedRoles(params);
  expectTypeOf(withParams).returns.resolves.toEqualTypeOf<AnyAssignedRoles>();
});

it('returns the counted page for a runtime includeTotalCount of true', async () => {
  const { permit, rest } = createMockPermit();
  const page = { data: [{ role: 'viewer' }], total_count: 1, page_count: 1 };
  rest.resolveWith(page);
  // Widened to boolean, as a flag read from configuration or a request would be.
  const includeTotalCount = true as boolean;
  const result = await permit.api.users.getAssignedRoles({ user: 'alice', includeTotalCount });
  expectTypeOf(result).toEqualTypeOf<RoleAssignmentRead[] | PaginatedResultRoleAssignmentRead>();
  expect(result).toEqual(page);
  expect(rest.last?.params).toMatchObject({ include_total_count: 'true' });
});
