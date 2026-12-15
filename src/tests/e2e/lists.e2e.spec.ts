import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;

// A run-unique prefix keeps these assertions scoped to the users this spec
// created, so they hold regardless of what other suites leave in the shared
// environment (no absolute-count assertions).
const PREFIX = `lists-${process.pid}-${Date.now()}`;
const USER_KEYS = Array.from({ length: 10 }).map((_, index) => `${PREFIX}-user-${index}`);

beforeAll(async () => {
  ({ permit } = createTestClient());
  await permit.api.users.bulkUserCreate(USER_KEYS.map((key) => ({ key })));
  // Bulk create is eventually consistent; gate until all 10 users are listable
  // so the exact-count assertions below don't race the write propagating.
  await waitFor(
    () => permit.api.users.list({ search: PREFIX, perPage: 100 }),
    (users) => users.total_count === 10,
    {
      timeoutMs: 60_000,
      intervalMs: 1000,
      message: 'created users not yet listable',
      describe: (users) => `total_count=${users.total_count}`,
    },
  );
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  await cleanUp({
    [`users ${PREFIX}-user-*`]: () => permit.api.users.bulkUserDelete(USER_KEYS),
    // Bulk delete is eventually consistent; wait until none of the users is listed.
    [`verify users ${PREFIX}-user-* absent`]: () =>
      waitFor(
        () => permit.api.users.list({ search: PREFIX }),
        (users) => users.total_count === 0,
        {
          timeoutMs: 60_000,
          message: 'bulk-deleted users still listed',
          describe: (users) => `total_count=${users.total_count}`,
        },
      ),
  });
});

it('List users scoped by prefix returns exactly the created users', async () => {
  const users = await permit.api.users.list({ search: PREFIX });
  expect(users.total_count).toBe(10);
  expect(users.data.length).toBe(10);
});

it('List users with pagination over the scoped subset', async () => {
  const users = await permit.api.users.list({ search: PREFIX, page: 1, perPage: 5 });
  expect(users.total_count).toBe(10);
  expect(users.data.length).toBe(5);
});

it('List users searching a single full key returns one user', async () => {
  const [oneKey] = USER_KEYS;
  assert(oneKey !== undefined);
  const users = await permit.api.users.list({ search: oneKey });
  expect(users.total_count).toBe(1);
  expect(users.data.length).toBe(1);
  expect(users.data[0]?.key).toBe(oneKey);
});
