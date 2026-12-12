import axios from 'axios';

import { Permit, PermitConnectionError, PermitPDPStatusError } from '#src/index';
import { closedPort } from '#src/tests/helpers/closed-port';
import { expectRenderingsExclude, loggedCode } from '#src/tests/helpers/error-renderings';
import { startPdp, TEST_TOKEN } from '#src/tests/helpers/pdp-test-server';
import { rejectionOf } from '#src/tests/helpers/rejection';

const ECHOED = 'echoed-request-value';

function checks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    user: { key: `user-${index}@example.test`, attributes: { note: `private-note-${index}` } },
    action: 'read',
    resource: `document:document-${index}-key`,
  }));
}

describe('PDP diagnostics keep useful context', () => {
  // A later error layer sanitizes the body again; with a '%' in it, that pass decodes percent
  // escapes, and the marker the first pass left must not read as a private value.
  for (const [detail, expected] of [
    [`busy evaluating ${ECHOED} now`, 'busy evaluating [REDACTED] now'],
    [`busy 100% with ${ECHOED}`, 'busy 100% with [REDACTED]'],
  ]) {
    it(`keeps the text around a request value a PDP 503 body echoes: ${detail}`, async () => {
      const pdp = await startPdp({ status: 503, body: { detail } });
      const permit = new Permit({
        token: TEST_TOKEN,
        pdp: pdp.url,
        retry: false,
        log: { level: 'silent' },
      });
      const error = await rejectionOf(permit.check({ key: ECHOED }, 'read', 'document:one'));
      assert(error instanceof PermitPDPStatusError);
      expect(error.responseBody).toStrictEqual({ detail: expected });
      expect(error.cause).toMatchObject({ message: expected });
      expectRenderingsExclude(error, [ECHOED, TEST_TOKEN]);
    });
  }

  // The action 'read', the numbers and '/' are short request values; Node's description and the
  // configured address are not request data, so neither loses them.
  it('keeps the PDP address and Node description when the request holds short values', async () => {
    const pdp = await closedPort();
    const permit = new Permit({ token: TEST_TOKEN, pdp, retry: false, log: { level: 'silent' } });
    const error = await rejectionOf(
      permit.check(
        { key: 'user-1', attributes: { level: 1, beta: 0, root: '/', scheme: 'http' } },
        'read',
        'document:one',
      ),
    );
    assert(error instanceof PermitConnectionError);
    const description = `connect ECONNREFUSED ${new URL(pdp).host}`;
    expect(error.message).toBe(
      `Permit SDK got error: ${description} and cannot connect to the PDP. ` +
        `Check your configuration and make sure the PDP is running at ${pdp}/ ` +
        'and accepting requests. Read more about setting up the PDP at https://docs.permit.io/',
    );
    expect(error.cause).toMatchObject({ message: description, code: 'ECONNREFUSED' });
  });

  for (const count of [100, 1000]) {
    it(`keeps the transport code and PDP address for a ${count}-item bulkCheck that cannot connect`, async () => {
      const pdp = await closedPort();
      const permit = new Permit({
        token: TEST_TOKEN,
        pdp: `${pdp}/pdp-prefix`,
        retry: false,
        log: { level: 'silent' },
      });
      const error = await rejectionOf(permit.bulkCheck(checks(count)));
      assert(error instanceof PermitConnectionError);
      expect(error).not.toBeInstanceOf(PermitPDPStatusError);
      expect(error.code).toBe('ECONNREFUSED');
      expect(error.message).toContain(`running at ${pdp}/pdp-prefix `);
      expect(error.message).toContain('ECONNREFUSED');
      // 100 items fit the privacy budget, so Node's own description survives; 1000 do not.
      if (count === 100) {
        expect(error.message).toContain(`connect ECONNREFUSED ${new URL(pdp).hostname}`);
        expect(error.message).not.toContain('transport code');
      } else {
        expect(error.message).toContain('got error: transport code ECONNREFUSED and cannot');
      }
      expectRenderingsExclude(error, [TEST_TOKEN, 'private-note-1', 'user-1@example.test']);
    });

    it(`keeps the transport code for a ${count}-item bulkCheck that times out`, async () => {
      const pdp = await startPdp();
      const permit = new Permit({
        token: TEST_TOKEN,
        pdp: pdp.url,
        timeout: 200,
        retry: false,
        log: { level: 'silent' },
      });
      const error = await rejectionOf(permit.bulkCheck(checks(count)));
      assert(error instanceof PermitConnectionError);
      expect(error.code).toBe('ECONNABORTED');
      expect(error.message).toContain(`running at ${pdp.url}/ `);
      expectRenderingsExclude(error, [TEST_TOKEN, 'private-note-1']);
    });
  }

  it('never shows the token in a PDP address when request privacy overflows', async () => {
    const pdp = await closedPort();
    const permit = new Permit({
      token: TEST_TOKEN,
      pdp: `${pdp}/${TEST_TOKEN}`,
      retry: false,
      log: { level: 'silent' },
    });
    const error = await rejectionOf(permit.bulkCheck(checks(1000)));
    assert(error instanceof PermitConnectionError);
    expect(error.code).toBe('ECONNREFUSED');
    expect(error.message).toBe(
      'Permit SDK got error: transport code ECONNREFUSED and cannot connect to the PDP. ' +
        `Check your configuration and make sure the PDP is running at ${pdp}/[REDACTED] ` +
        // The URL scrubber writes every address it keeps with a path.
        'and accepting requests. Read more about setting up the PDP at https://docs.permit.io/',
    );
    expectRenderingsExclude(error, [TEST_TOKEN]);
  });

  function overflowingOpaFailure(token: string, code: string) {
    const permit = new Permit({
      token,
      pdp: 'http://127.0.0.1:7766',
      retry: false,
      log: { level: 'silent' },
      opaAxiosInstance: axios.create({
        adapter: async () => {
          throw Object.assign(new Error(`caller failed with ${code}`), { code });
        },
      }),
    });
    const context = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`field${index}`, `private-value-${index}`]),
    );
    return rejectionOf(permit.check('user-1', 'read', 'document:one', context, { useOpa: true }));
  }

  it('drops a custom error code that is not a transport constant when privacy overflows', async () => {
    const secretCode = 'OPAQUE_CALLER_CREDENTIAL';
    const error = await overflowingOpaFailure(secretCode, secretCode);
    assert(error instanceof PermitConnectionError);
    expect(error.code).toBeUndefined();
    expectRenderingsExclude(error, [secretCode]);
  });

  // OpenSSL reason codes, Node's TLS codes and X.509 verify errors are fixed names.
  for (const code of [
    'CERT_NOT_YET_VALID',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'ERR_TLS_HANDSHAKE_TIMEOUT',
    'HOSTNAME_MISMATCH',
  ]) {
    it(`keeps the TLS code ${code} when privacy overflows`, async () => {
      const error = await overflowingOpaFailure(TEST_TOKEN, code);
      assert(error instanceof PermitConnectionError);
      expect(error.code).toBe(code);
      expect(error.message).toContain(`got error: transport code ${code} and cannot`);
    });
  }

  // The URL parser, and so the configuration, accepts `http:/` for `http://`; Axios refuses to
  // send it (ERR_INVALID_URL), and the error must still name the PDP without its credentials.
  for (const [scheme, code] of [
    ['http://', 'ECONNREFUSED'],
    ['http:/', 'ERR_INVALID_URL'],
  ] as const) {
    for (const operation of [
      'check',
      'bulkCheck',
      'getUserPermissions',
      'checkAllTenants',
    ] as const) {
      it(`PER-16493: ${operation} connection error hides ${scheme} PDP credentials`, async () => {
        const pdp = await closedPort();
        const permit = new Permit({
          token: TEST_TOKEN,
          pdp: `${scheme}pdp-user:pdp-password@${new URL(pdp).host}/prefix`,
          retry: false,
          log: { level: 'silent' },
        });
        const calls = {
          check: () => permit.check('user-1', 'read', 'document:one'),
          bulkCheck: () =>
            permit.bulkCheck([{ user: 'user-1', action: 'read', resource: 'document:one' }]),
          getUserPermissions: () => permit.getUserPermissions('user-1'),
          checkAllTenants: () => permit.checkAllTenants('user-1', 'read', 'document:one'),
        };

        const error = await rejectionOf(calls[operation]());

        assert(error instanceof PermitConnectionError);
        expect(error).not.toBeInstanceOf(PermitPDPStatusError);
        expect(error.code).toBe(code);
        expect(loggedCode(error)).toBe(code);
        expect(error.message).toContain(`running at ${pdp}/prefix `);
        expectRenderingsExclude(error, [TEST_TOKEN, 'pdp-user', 'pdp-password']);
      });
    }
  }
});
