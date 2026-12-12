import { expectTypeOf } from 'vitest';

import {
  type PaginatedResultRoleAssignmentDetailedRead,
  type PaginatedResultRoleAssignmentRead,
  type RoleAssignmentDetailedRead,
  type RoleAssignmentRead,
} from '#src/api/role-assignments';
import {
  type IBaseGetUserRoles,
  type IGetUserRoles,
  type ReturnIGetUserRolesType,
} from '#src/api/users';
import { createMockPermit } from '#src/tests/helpers/mock-api';

type AnyAssignedRoles =
  | RoleAssignmentRead[]
  | RoleAssignmentDetailedRead[]
  | PaginatedResultRoleAssignmentRead
  | PaginatedResultRoleAssignmentDetailedRead;

it('types getAssignedRoles from runtime and literal count/detail flags', () => {
  type Plain = ReturnIGetUserRolesType<{ user: string }>;
  type Counted = ReturnIGetUserRolesType<{ user: string; includeTotalCount: true }>;
  type Detailed = ReturnIGetUserRolesType<{ user: string; detailed: true }>;
  type Both = ReturnIGetUserRolesType<{ user: string; detailed: true; includeTotalCount: true }>;
  type RuntimeCount = ReturnIGetUserRolesType<{ user: string; includeTotalCount: boolean }>;
  type RuntimeDetail = ReturnIGetUserRolesType<{ user: string; detailed: boolean }>;
  type Optional = ReturnIGetUserRolesType<{ user: string; includeTotalCount?: boolean }>;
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
  type BothRuntime = ReturnIGetUserRolesType<{
    user: string;
    detailed: boolean;
    includeTotalCount: boolean;
  }>;
  type DetailedRuntimeCount = ReturnIGetUserRolesType<{
    user: string;
    detailed: true;
    includeTotalCount: boolean;
  }>;
  expectTypeOf<BothRuntime>().toEqualTypeOf<AnyAssignedRoles>();
  expectTypeOf<DetailedRuntimeCount>().toEqualTypeOf<
    RoleAssignmentDetailedRead[] | PaginatedResultRoleAssignmentDetailedRead
  >();
});

it('types getAssignedRoles called with IGetUserRoles or IBaseGetUserRoles arguments', () => {
  const { permit } = createMockPermit();
  // These parameter types leave both flags open, so every result shape is possible.
  const withParams = (params: IGetUserRoles) => permit.api.users.getAssignedRoles(params);
  const withBaseParams = (params: IBaseGetUserRoles) => permit.api.users.getAssignedRoles(params);
  expectTypeOf(withParams).returns.resolves.toEqualTypeOf<AnyAssignedRoles>();
  expectTypeOf(withBaseParams).returns.resolves.toEqualTypeOf<AnyAssignedRoles>();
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
