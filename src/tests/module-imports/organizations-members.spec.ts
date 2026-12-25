import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('both public entries expose the organization and member methods and the enums', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from 'permitio';
const cjs = createRequire(import.meta.url)('permitio');
const methodsOf = (group) => Object.getOwnPropertyNames(Object.getPrototypeOf(group)).sort();
for (const sdk of [esm, cjs]) {
  const { api } = new sdk.Permit({ token: 'fixture', log: { level: 'silent' } });
  assert.deepEqual(methodsOf(api.organizations), ['constructor', 'create', 'get', 'list']);
  assert.deepEqual(methodsOf(api.members), ['constructor', 'getAuthenticated', 'list']);
  assert.equal(sdk.BillingTierType.Enterprise, 'enterprise');
  assert.equal(sdk.OnboardingStep.Done, 'done');
  assert.equal(sdk.InviteStatus.Accepted, 'accepted');
}
console.log('ORGANIZATION_MEMBER_EXPORTS_OK');
`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout.trim()).toBe('ORGANIZATION_MEMBER_EXPORTS_OK');
});

const consumer = `
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
declare const permit: sdk.Permit;
const organizations: sdk.IOrganizationsApi = permit.api.organizations;
const members: sdk.IMembersApi = permit.api.members;

const search: sdk.IListOrganizations = { search: 'acme', page: 2, perPage: 3 };
const data: sdk.OrganizationCreate = { key: 'acme', name: 'Acme', settings: { region: 'eu' } };
const listed = organizations.list(search);
const got = organizations.get('acme');
const created = organizations.create(data);
const filters: sdk.IListMembers = { projId: 'project-id', envId: 'env-id', page: 2, perPage: 3 };
const team = members.list(filters);
const me = members.getAuthenticated();
type Results = [
  Assert<Equal<Awaited<typeof listed>, sdk.OrganizationRead[]>>,
  Assert<Equal<Awaited<typeof got>, sdk.OrganizationRead>>,
  Assert<Equal<Awaited<typeof created>, sdk.OrganizationReadWithAPIKey>>,
  Assert<Equal<Awaited<typeof team>, sdk.OrgMemberReadWithGrants[]>>,
  Assert<Equal<Awaited<typeof me>, sdk.OrgMemberReadWithGrants>>,
  Assert<Equal<Awaited<typeof me>['grants'][number], sdk.OrgMemberGrant>>,
];
async function readBack(): Promise<unknown[]> {
  const organization = await created;
  const limits: sdk.UsageLimits | undefined = organization.usage_limits;
  const tier: sdk.BillingTierType | undefined = limits?.billing_tier;
  // @ts-expect-error A signed-in member gets no API key, so the secret can be null.
  const secret: string = organization.api_key_secret;
  // @ts-expect-error Only the organization that create() returns has a secret.
  void (await got).api_key_secret;
  const member = await me;
  const identity: sdk.IdentityRead | undefined = member.identities[0];
  const invite: sdk.InviteRead | null | undefined = member.invite;
  const status: sdk.InviteStatus | undefined = invite?.status;
  const step: sdk.OnboardingStep = member.onboarding_step;
  return [tier, secret, identity, status, step];
}

// @ts-expect-error An organization needs a name.
organizations.create({ key: 'acme' });
// @ts-expect-error The API makes the secret.
organizations.create({ ...data, api_key_secret: 'invented' });
// @ts-expect-error The key is a string, not an object.
organizations.get({ key: 'acme' });
// @ts-expect-error The list has no total count.
organizations.list({ includeTotalCount: true });
// @ts-expect-error The filter spelling is projId.
members.list({ projectId: 'project-id' });
// @ts-expect-error The token names the member.
members.getAuthenticated('member-id');
declare const results: Results;
void [results, readBack];
`;

test(
  'strict TS6 and TS7 consumers see the organization and member types',
  () => compileStrictConsumer('Organization and member', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
