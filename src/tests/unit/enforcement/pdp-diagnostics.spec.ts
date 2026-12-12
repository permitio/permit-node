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
  it('keeps the text around a request value a PDP 503 body echoes', async () => {
    const pdp = await startPdp({ status: 503, body: { detail: `busy evaluating ${ECHOED} now` } });
    const permit = new Permit({
      token: TEST_TOKEN,
      pdp: pdp.url,
      retry: false,
      log: { level: 'silent' },
    });
    const error = await rejectionOf(permit.check({ key: ECHOED }, 'read', 'document:one'));
    assert(error instanceof PermitPDPStatusError);
    expect(error.responseBody).toStrictEqual({ detail: 'busy evaluating [REDACTED] now' });
    expectRenderingsExclude(error, [ECHOED, TEST_TOKEN]);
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
    expect(error.message).toContain(`running at ${pdp}/[REDACTED] `);
    expectRenderingsExclude(error, [TEST_TOKEN]);
  });

  it('drops a custom error code that is not a transport constant when privacy overflows', async () => {
    const secretCode = 'OPAQUE_CALLER_CREDENTIAL';
    const permit = new Permit({
      token: secretCode,
      pdp: 'http://127.0.0.1:7766',
      retry: false,
      log: { level: 'silent' },
      opaAxiosInstance: axios.create({
        adapter: async () => {
          throw Object.assign(new Error(`caller failed with ${secretCode}`), { code: secretCode });
        },
      }),
    });
    const context = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`field${index}`, `private-value-${index}`]),
    );
    const error = await rejectionOf(
      permit.check('user-1', 'read', 'document:one', context, { useOpa: true }),
    );
    assert(error instanceof PermitConnectionError);
    expect(error.code).toBeUndefined();
    expectRenderingsExclude(error, [secretCode]);
  });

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
