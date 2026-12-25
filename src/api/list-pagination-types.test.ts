import { expectTypeOf } from 'vitest';

import type { IPaginationExtended, ReturnPaginationType } from '#src/api/base';
import type { IListResources, PaginatedResultResourceRead, ResourceRead } from '#src/api/resources';
import type { PaginatedResultRoleRead, RoleRead } from '#src/api/roles';
import { createMockPermit } from '#src/tests/helpers/mock-api';

interface Page {
  page: true;
}
interface Rows {
  rows: true;
}

it('types roles and resources lists from runtime and literal count flags', () => {
  expectTypeOf<ReturnPaginationType<{ page: number }, Page, Rows>>().toEqualTypeOf<Rows>();
  expectTypeOf<
    ReturnPaginationType<{ includeTotalCount: true }, Page, Rows>
  >().toEqualTypeOf<Page>();
  expectTypeOf<
    ReturnPaginationType<{ includeTotalCount: false }, Page, Rows>
  >().toEqualTypeOf<Rows>();
  // A runtime or optional boolean can return either shape, so the result is the union.
  expectTypeOf<ReturnPaginationType<{ includeTotalCount: boolean }, Page, Rows>>().toEqualTypeOf<
    Page | Rows
  >();
  expectTypeOf<ReturnPaginationType<{ includeTotalCount?: boolean }, Page, Rows>>().toEqualTypeOf<
    Page | Rows
  >();
  expectTypeOf<ReturnPaginationType<IPaginationExtended, Page, Rows>>().toEqualTypeOf<
    Page | Rows
  >();
});

it('returns the role page for a runtime includeTotalCount of true', async () => {
  const { permit, rest } = createMockPermit();
  const page = { data: [{ key: 'viewer' }], total_count: 1, page_count: 1 };
  rest.resolveWith(page);
  // Widened to boolean, as a flag read from configuration or a request would be.
  const includeTotalCount = true as boolean;
  const result = await permit.api.roles.list({ includeTotalCount });
  expectTypeOf(result).toEqualTypeOf<RoleRead[] | PaginatedResultRoleRead>();
  expect(result).toEqual(page);
  expect(rest.last?.params).toMatchObject({ include_total_count: 'true' });
});

it('returns the resource page for a runtime includeTotalCount of true', async () => {
  const { permit, rest } = createMockPermit();
  const page = { data: [{ key: 'document' }], total_count: 1, page_count: 1 };
  rest.resolveWith(page);
  const includeTotalCount = true as boolean;
  const result = await permit.api.resources.list({ includeTotalCount });
  expectTypeOf(result).toEqualTypeOf<ResourceRead[] | PaginatedResultResourceRead>();
  expect(result).toEqual(page);
  expect(rest.last?.params).toMatchObject({ include_total_count: 'true' });
});

it('keeps the counted page and row types of a resource list with type attributes', async () => {
  const { permit, rest } = createMockPermit();
  const page = { data: [{ key: 'document' }], total_count: 1, page_count: 1 };
  const typeAttributes = { owner: 'Ada', tier: 2, shared: true };
  rest.resolveWith(page);
  const counted = await permit.api.resources.list({ typeAttributes, includeTotalCount: true });
  expectTypeOf(counted).toEqualTypeOf<PaginatedResultResourceRead>();
  expect(counted).toEqual(page);
  expect(rest.last?.params).toMatchObject({ include_total_count: 'true', attr_tier: '2' });

  rest.resolveWith(page.data);
  const listed = await permit.api.resources.list({ typeAttributes });
  expectTypeOf(listed).toEqualTypeOf<ResourceRead[]>();
  expect(listed).toEqual(page.data);
  expectTypeOf<Required<IListResources>['typeAttributes'][string]>().toEqualTypeOf<
    string | number | boolean
  >();
});
