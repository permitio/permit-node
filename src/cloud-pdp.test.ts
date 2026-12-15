import axios from 'axios';
import pino from 'pino';

import { ApiContext, Permit, PermitApiError, PermitPDPStatusError } from '#src/index';
import { LoggerFactory } from '#src/logger';
import { startApi } from '#src/tests/helpers/api-test-server';
import { assertPdpRequest, startPdp, TEST_TOKEN } from '#src/tests/helpers/pdp-test-server';
import { rejectionOf } from '#src/tests/helpers/rejection';

const CLOUD_PDP = 'https://cloudpdp.api.permit.io';
const FACTS = '/v2/facts/proj/env';
const WARNING =
  'proxyFactsViaPdp is on, but pdp is the cloud PDP, which does not serve the facts routes: every ' +
  'users, tenants, roleAssignments, resourceInstances and relationshipTuples call sent to it will ' +
  'fail with HTTP 404. Point pdp at a container PDP, or turn proxyFactsViaPdp off to send facts ' +
  'to the Permit REST API.';
const FACTS_UNAVAILABLE =
  'The /v2/facts routes are unavailable on this PDP (status 404). proxyFactsViaPdp needs a ' +
  'compatible Permit container PDP; the cloud PDP does not serve these routes. Point pdp at a ' +
  'container PDP, or turn proxyFactsViaPdp off to send facts to the Permit REST API.';

/** Creates a client and returns it with the records the SDK logs at `warn` and above. */
function loggedPermit(options: ConstructorParameters<typeof Permit>[0]) {
  const records: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'warn', base: null, timestamp: false },
    { write: (line: string) => records.push(JSON.parse(line) as Record<string, unknown>) },
  );
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return { permit: new Permit({ token: TEST_TOKEN, ...options }), records };
}

/** Starts a REST API and a PDP, and a client whose environment scope is already known. */
async function startFacts(proxyFactsViaPdp = true) {
  const api = await startApi();
  const pdp = await startApi();
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  const permit = new Permit({
    token: TEST_TOKEN,
    apiUrl: api.url,
    pdp: pdp.url,
    apiContext,
    proxyFactsViaPdp,
    axiosInstance: axios.create({ proxy: false }),
    log: { level: 'silent' },
  });
  return { api, pdp, permit };
}

describe('proxyFactsViaPdp with the cloud PDP', () => {
  it.each([
    [CLOUD_PDP, CLOUD_PDP],
    ['HTTPS://CloudPDP.API.permit.io:443/prefix/', CLOUD_PDP],
    [
      'http://pdp-user:pdp-password@cloudpdp.api.permit.io:8080',
      'http://cloudpdp.api.permit.io:8080',
    ],
  ])('warns once when a client is created with pdp %s', (pdp, origin) => {
    const { permit, records } = loggedPermit({ pdp, proxyFactsViaPdp: true });
    permit.api.users.waitForSync(5);
    expect(records).toStrictEqual([{ level: 40, pdp: origin, msg: WARNING }]);
  });

  it.each([
    { pdp: CLOUD_PDP, proxyFactsViaPdp: false },
    { pdp: 'http://localhost:7766', proxyFactsViaPdp: true },
    { pdp: 'https://cloudpdp.api.permit.io.example.com', proxyFactsViaPdp: true },
    { pdp: 'http://gateway.example.com/cloudpdp.api.permit.io', proxyFactsViaPdp: true },
  ])('does not warn for %j', (options) => {
    expect(loggedPermit(options).records).toStrictEqual([]);
  });
});

describe('a facts call the PDP answers with 404', () => {
  const alice = { user: 'alice', role: 'viewer', tenant: 'east' };
  const tuple = { subject: 'folder:a', relation: 'parent', object: 'document:b' };

  it.each<{
    name: string;
    method: string;
    path: string;
    body?: unknown;
    call: (permit: Permit) => Promise<unknown>;
  }>([
    {
      name: 'users.get',
      method: 'GET',
      path: '/users/alice',
      call: (permit) => permit.api.users.get('alice'),
    },
    {
      name: 'tenants.update',
      method: 'PATCH',
      path: '/tenants/east',
      body: { name: 'East' },
      call: (permit) => permit.api.tenants.update('east', { name: 'East' }),
    },
    {
      name: 'roleAssignments.unassign',
      method: 'DELETE',
      path: '/role_assignments',
      body: alice,
      call: (permit) => permit.api.roleAssignments.unassign(alice),
    },
    {
      name: 'resourceInstances.delete',
      method: 'DELETE',
      path: '/resource_instances/report',
      call: (permit) => permit.api.resourceInstances.delete('report'),
    },
    {
      name: 'relationshipTuples.create after waitForSync',
      method: 'POST',
      path: '/relationship_tuples',
      body: tuple,
      call: (permit) => permit.api.relationshipTuples.waitForSync(5).create(tuple),
    },
  ])('$name says it needs a container PDP when the body is empty', async (operation) => {
    const { pdp, permit } = await startFacts();
    const { method, body } = operation;
    pdp.enqueue({ method, path: FACTS + operation.path, body }, { status: 404, body: undefined });

    const error = await rejectionOf(operation.call(permit));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.message).toBe(FACTS_UNAVAILABLE);
    expect(error.formattedAxiosError).toStrictEqual({
      code: 'ERR_BAD_REQUEST',
      message: FACTS_UNAVAILABLE,
      error: '',
      status: 404,
    });
    expect(error.originalError.config?.url).toBe(`${pdp.url}${FACTS}${operation.path}`);
  });

  it('keeps the message, status and code of a 404 with a body', async () => {
    const { pdp, permit } = await startFacts();
    const body = { message: 'The user was not found', error_code: 'NOT_FOUND' };
    pdp.enqueue({ method: 'GET', path: `${FACTS}/users/alice` }, { status: 404, body });

    const error = await rejectionOf(permit.api.users.get('alice'));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.formattedAxiosError).toStrictEqual({
      code: 'ERR_BAD_REQUEST',
      message: body.message,
      error: body,
      status: 404,
    });
  });

  it('keeps the message of another status with an empty body', async () => {
    const { pdp, permit } = await startFacts();
    pdp.enqueue({ method: 'GET', path: `${FACTS}/users/alice` }, { status: 503, body: undefined });
    const error = await rejectionOf(permit.api.users.get('alice'));
    expect(error.message).toBe('Permit API request failed with HTTP 503.');
  });

  it('keeps the message of an empty 404 from the REST API', async () => {
    const proxied = await startFacts();
    // addUser() goes to the REST API even with proxyFactsViaPdp.
    proxied.api.enqueue(
      { method: 'POST', path: `${FACTS}/tenants/east/users`, body: { key: 'alice' } },
      { status: 404, body: undefined },
    );
    const direct = await startFacts(false);
    direct.api.enqueue(
      { method: 'GET', path: `${FACTS}/users/alice` },
      { status: 404, body: undefined },
    );

    for (const call of [
      proxied.permit.api.tenants.addUser('east', { key: 'alice' }),
      direct.permit.api.users.get('alice'),
    ]) {
      const error = await rejectionOf(call);
      expect(error.message).toBe('Permit API request failed with HTTP 404.');
    }
  });
});

describe('checkAllTenants on a PDP that does not serve it', () => {
  it.each([
    [404, undefined],
    [404, { detail: 'Not Found' }],
    [405, { detail: 'Method Not Allowed' }],
    [501, { detail: 'Not Implemented' }],
  ])('names the container PDP and getUserPermissions at HTTP %i with %j', async (status, body) => {
    const pdp = await startPdp({ status, body });
    const options = {
      token: TEST_TOKEN,
      pdp: pdp.url,
      retry: false as const,
      log: { level: 'silent' },
    };

    const error = await rejectionOf(
      new Permit(options).checkAllTenants('alice', 'read', 'document:one'),
    );

    assert(error instanceof PermitPDPStatusError, 'Expected a PDP status error');
    expect(error.message).toBe(
      `Permit.checkAllTenants() endpoint /allowed/all-tenants is unavailable (status ${status}). ` +
        'Configure a compatible Permit container PDP; the cloud PDP contract does not publish ' +
        'this endpoint. On the cloud PDP, call Permit.getUserPermissions() without a tenants ' +
        "filter instead: it returns the user's permissions in every tenant.",
    );
    expect(error.statusCode).toBe(status);
    expect(error.responseBody).toStrictEqual(body ?? '');

    const nonThrowing = new Permit({ ...options, throwOnError: false });
    expect(await nonThrowing.checkAllTenants('alice', 'read', 'document:one')).toStrictEqual([]);
    expect(pdp.requests).toHaveLength(2);
    for (const request of pdp.requests) {
      assertPdpRequest(request, {
        path: '/allowed/all-tenants',
        sdk: 'node',
        body: {
          user: { key: 'alice' },
          action: 'read',
          resource: { type: 'document', key: 'one' },
          context: {},
        },
      });
    }
  });
});
