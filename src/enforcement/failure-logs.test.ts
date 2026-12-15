import pino from 'pino';

import { ConfigFactory } from '#src/config';
import { Enforcer, PermitConnectionError } from '#src/enforcement/enforcer';
import { closedPort } from '#src/tests/helpers/closed-port';
import { startPdp } from '#src/tests/helpers/pdp-test-server';
import { rejectionOf } from '#src/tests/helpers/rejection';

interface LogRecord {
  level: number;
  msg: string;
  operation?: string;
  err: { type: string; message: string; statusCode?: number };
}

const TOKEN = 'failure-logs-test-token';
const CHECK = { user: 'alice', action: 'read', resource: 'document' };
/** A value that JSON cannot hold, so the SDK refuses the call before it sends a request. */
const UNSERIALIZABLE = { flag: 1n };

type Run = (enforcer: Enforcer, context?: Record<string, unknown>) => Promise<unknown>;
const operations: [name: string, fallback: unknown, run: Run][] = [
  [
    'check',
    false,
    (enforcer, context) => enforcer.check(CHECK.user, CHECK.action, CHECK.resource, context),
  ],
  ['bulkCheck', [false], (enforcer, context) => enforcer.bulkCheck([CHECK], context)],
  [
    'getUserPermissions',
    {},
    (enforcer, context = {}) =>
      enforcer.getUserPermissions('alice', undefined, undefined, undefined, { context }),
  ],
  [
    'getAuthorizedUsers',
    { resource: 'document:*', tenant: 'default', users: {} },
    (enforcer, context) => enforcer.getAuthorizedUsers('read', 'document', context),
  ],
  ['getUserTenants', [], (enforcer, context) => enforcer.getUserTenants('alice', context)],
  [
    'checkAllTenants',
    [],
    (enforcer, context) => enforcer.checkAllTenants('alice', 'read', 'document', context),
  ],
];
const checkUrl: (typeof operations)[number] = [
  'checkUrl',
  false,
  (enforcer) => enforcer.checkUrl('alice', 'GET', 'https://app.example/documents'),
];
const getLocalRoleAssignments: (typeof operations)[number] = [
  'getLocalRoleAssignments',
  [],
  (enforcer) => enforcer.getLocalRoleAssignments(),
];
const allOperations = [...operations, checkUrl, getLocalRoleAssignments];

function enforcerWithLog(pdp: string, throwOnError: boolean) {
  const records: LogRecord[] = [];
  const logger = pino(
    { level: 'trace' },
    { write: (line: string) => records.push(JSON.parse(line)) },
  );
  const config = ConfigFactory.build({ token: TOKEN, pdp, retry: false, throwOnError });
  return { enforcer: new Enforcer(config, logger), records };
}

const errorsOf = (records: LogRecord[]) => records.filter(({ level }) => level >= 50);

describe('a failed PDP call is logged once', () => {
  it.each(allOperations)('%s, without throwing', async (operation, fallback, run) => {
    const { enforcer, records } = enforcerWithLog(await closedPort(), false);
    expect(await run(enforcer)).toEqual(fallback);
    const errors = errorsOf(records);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      operation,
      msg: `permit.${operation}() failed`,
      err: {
        type: 'PermitConnectionError',
        message: expect.stringContaining('ECONNREFUSED'),
      },
    });
  });

  it('a check that the PDP answers with an error status', async () => {
    const pdp = await startPdp({ status: 503, body: { detail: 'starting' } });
    const { enforcer, records } = enforcerWithLog(pdp.url, false);
    expect(await enforcer.check('alice', 'read', 'document')).toBe(false);
    const errors = errorsOf(records);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      operation: 'check',
      err: { type: 'PermitPDPStatusError', statusCode: 503 },
    });
  });

  it.each(allOperations)('%s, when it throws', async (operation, _fallback, run) => {
    const { enforcer, records } = enforcerWithLog(await closedPort(), true);
    expect(await rejectionOf(run(enforcer))).toBeInstanceOf(PermitConnectionError);
    expect(errorsOf(records).map(({ msg }) => msg)).toEqual([`permit.${operation}() failed`]);
  });
});

it.each(operations)(
  '%s logs a refused input once, although no PDP call was made',
  async (operation, fallback, run) => {
    const { enforcer, records } = enforcerWithLog(await closedPort(), false);
    expect(await run(enforcer, UNSERIALIZABLE)).toEqual(fallback);
    const errors = errorsOf(records);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      msg: 'Permit authorization failed',
      err: {
        message: expect.stringContaining(`Permit.${operation}() input must be JSON-serializable`),
      },
    });
  },
);
