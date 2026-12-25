import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const consumer = `
declare const permit: sdk.Permit;
declare const dynamic: boolean;
const api = permit.api;

const admins = ['alice', 'bob'] as const;
const assignmentFilters: sdk.IFilterRoleAssignments = { user: ['alice', 'bob'], resource: 'doc' };
const detailedFilters: sdk.IFilterRoleAssignmentsDetailed = {
  user: 'alice', role: ['viewer'], tenant: ['east', 'west'], resource: 'doc',
};
const assigned: Promise<sdk.RoleAssignmentRead[]> = api.roleAssignments.list({
  user: ['alice', 'bob'], role: 'viewer', tenant: ['east'], resource: 'doc',
});
const oneValue: Promise<sdk.RoleAssignmentRead[]> = api.roleAssignments.list({ user: 'alice' });
const counted: Promise<sdk.PaginatedResultRoleAssignmentRead> = api.roleAssignments.list({
  user: admins, includeTotalCount: true,
});
const assignedDetails: Promise<sdk.PaginatedResultRoleAssignmentDetailedRead> =
  api.roleAssignments.listDetailed(detailedFilters);
const instances: Promise<sdk.ResourceInstanceRead[]> =
  api.resourceInstances.list({ search: admins });
const members: Promise<sdk.PaginatedResultUserRead> =
  api.tenants.listTenantUsers({ tenantKey: 'east', includeResourceInstanceRoles: dynamic });
const roleFilters: sdk.IListRoles = { search: 'admin' };
const roles: Promise<sdk.RoleRead[]> = api.roles.list({ search: 'admin' });
const rolePage: Promise<sdk.PaginatedResultRoleRead> =
  api.roles.list({ search: 'admin', includeTotalCount: true });
const resourceFilters: sdk.IListResources = {
  search: 'doc', includeBuiltIn: dynamic,
  typeAttributes: { owner: 'Ada', tier: 2, shared: dynamic },
};
const resources: Promise<sdk.ResourceRead[]> =
  api.resources.list({ includeBuiltIn: true, typeAttributes: { tier: 2 } });
const resourcePage: Promise<sdk.PaginatedResultResourceRead> =
  api.resources.list({ search: 'doc', typeAttributes: { tier: 2 }, includeTotalCount: true });
const conditionSets: Promise<sdk.ConditionSetRead[]> =
  api.conditionSets.list({ search: 'us', type: 'userset' });

// Code written for 3.0.0: role assignment filters that are read back as single values, and doubles
// and a subclass with the old signatures.
function readBack(filters: sdk.IListRoleAssignments, detailed: sdk.IListRoleAssignmentsDetailed) {
  const values: (string | undefined)[] = [filters.user, filters.role, filters.tenant];
  const detailedValues: (string | undefined)[] = [detailed.user, detailed.role, detailed.tenant];
  return [
    ...values, ...detailedValues,
    api.roleAssignments.list(filters), api.roleAssignments.listDetailed(detailed),
  ];
}
type ListParameter = Parameters<sdk.IRoleAssignmentsApi['list']>[0];
const userOf = (filters: ListParameter): string | undefined => filters.user;
class OldAssignments implements Pick<sdk.IRoleAssignmentsApi, 'list' | 'listDetailed'> {
  async list<T extends sdk.IListRoleAssignments>(
    params: T,
  ): Promise<sdk.ReturnListRoleAssignments<T>> {
    throw new Error(params.user);
  }
  async listDetailed(
    params?: sdk.IListRoleAssignmentsDetailed,
  ): Promise<sdk.PaginatedResultRoleAssignmentDetailedRead> {
    throw new Error(params?.user);
  }
}
const assignmentsDouble: Pick<sdk.IRoleAssignmentsApi, 'list'> = {
  list: async (params) => { throw new Error(JSON.stringify(params)); },
};
class OldSubclass extends sdk.RoleAssignmentsApi {
  override async list<T extends sdk.IListRoleAssignments>(
    params: T,
  ): Promise<sdk.ReturnListRoleAssignments<T>> {
    return super.list(params);
  }
}

// Code written for 3.0.0: pagination-only parameters, and a test double with the old signature.
const pagination: sdk.IPaginationExtended = { page: 2, perPage: 10 };
const explicit = api.roles.list<sdk.IPaginationExtended>(pagination);
class OldRoles {
  list(): Promise<sdk.RoleRead[]>;
  list<T extends sdk.IPaginationExtended>(
    pagination?: T,
  ): Promise<sdk.ReturnPaginationType<T, sdk.PaginatedResultRoleRead, sdk.RoleRead[]>>;
  list(): Promise<never> { throw new Error('type test only'); }
}
const double: Pick<sdk.IRolesApi, 'list'> = new OldRoles();

// @ts-expect-error A resource type filter is one value.
api.roleAssignments.list({ resource: ['doc'] });
// @ts-expect-error Filter values are strings.
api.roleAssignments.listDetailed({ user: [1] });
// @ts-expect-error Instance search is a list, as in listDetailed.
api.resourceInstances.list({ search: 'readme' });
// @ts-expect-error The inclusion flag is a boolean.
api.tenants.listTenantUsers({ tenantKey: 'east', includeResourceInstanceRoles: 'true' });
// @ts-expect-error Role search is text.
api.roles.list({ search: ['admin'] });
// @ts-expect-error The built-in flag is a boolean.
api.resources.list({ includeBuiltIn: 'true' });
// @ts-expect-error Public option names use camel case.
const snakeCase: sdk.IListResources = { include_built_in: true };
// @ts-expect-error A type attribute is compared with one value.
api.resources.list({ typeAttributes: { owner: ['Ada', 'Bob'] } });
// @ts-expect-error A type attribute cannot be compared with null.
api.resources.list({ typeAttributes: { owner: null } });
// @ts-expect-error A missing value must not remove the filter.
api.resources.list({ typeAttributes: { owner: undefined } });
// @ts-expect-error Condition set search is text.
api.conditionSets.list({ search: 5 });
void [
  assignmentFilters, assigned, oneValue, counted, assignedDetails, instances, members, roleFilters,
  roles, rolePage, resourceFilters, resources, resourcePage, conditionSets, explicit, double,
  snakeCase, readBack, userOf, OldAssignments, assignmentsDouble, OldSubclass,
];
`;

test(
  'strict ESM and CJS consumers use the list filters and keep their 3.0.0 code',
  () => compileStrictConsumer('List filters', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
