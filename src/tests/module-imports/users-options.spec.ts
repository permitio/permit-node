import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const consumer = `

declare const permit: sdk.Permit;
declare const dynamic: boolean;
const params: sdk.IUsersListParams = {
  search: 'bob', searchOperator: 'endswith', role: '',
  includeResourceInstanceRoles: dynamic, page: 2, perPage: 5,
};
const operator: sdk.SearchOperator = sdk.SearchOperator.Contains;
const queries = [
  permit.api.users.list(),
  permit.api.users.list({}),
  permit.api.users.list(params),
  permit.api.users.list({ searchOperator: 'startswith', includeResourceInstanceRoles: true }),
  permit.api.users.list({ searchOperator: operator, includeResourceInstanceRoles: false }),
];
const exact: Promise<sdk.PaginatedResultUserRead>[] = queries;
declare const page: Awaited<ReturnType<typeof permit.api.users.list>>;
const nested: {resource: string; resource_instance: string; role: string}[] | undefined =
  page.data[0]?.associated_tenants?.[0]?.resource_instance_roles;
const count: number = page.total_count;
const rows: sdk.UserRead[] = page.data;
// @ts-expect-error Only schema-supported search operators are accepted.
permit.api.users.list({ searchOperator: 'prefix' });
// @ts-expect-error The inclusion flag is a boolean.
permit.api.users.list({ includeResourceInstanceRoles: 'true' });
// @ts-expect-error Exact optional options reject explicit undefined.
permit.api.users.list({ includeResourceInstanceRoles: undefined });
// @ts-expect-error Null is not an inclusion flag.
permit.api.users.list({ includeResourceInstanceRoles: null });
// @ts-expect-error Public option names use camel case.
permit.api.users.list({ search_operator: 'contains' });
// @ts-expect-error The historical ticket title is not a public option.
permit.api.users.list({ include_resource_roles: true });
// @ts-expect-error User lists retain their paginated envelope.
const array: Promise<sdk.UserRead[]> = permit.api.users.list(params);
// @ts-expect-error Resource roles belong to associated tenant details.
page.data[0]?.resource_roles;
void [exact, nested, count, rows, array];
`;

test(
  'strict ESM and CJS consumers preserve user-list options and results',
  () => compileStrictConsumer('User-list', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
