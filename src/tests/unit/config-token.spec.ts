import { inspect } from 'node:util';

import pino from 'pino';

import { Permit } from '#src/index';
import { createMockPermit } from '#src/tests/helpers/mock-api';

const TOKEN = 'permit_key_config_token_canary';
const REDACTED_TOKEN_MESSAGE =
  'Invalid token: a redacted placeholder was passed; pass the API key.';

describe('configuration token visibility', () => {
  it('keeps the token readable but redacts it from inspect and JSON', () => {
    const permit = new Permit({ token: TOKEN, log: { level: 'silent' } });
    expect(permit.config.token).toBe(TOKEN);
    expect(Object.isFrozen(permit.config)).toBe(true);
    expect(JSON.stringify(permit.config)).not.toContain(TOKEN);
    expect(JSON.parse(JSON.stringify(permit.config))).toMatchObject({
      token: '[REDACTED]',
      pdp: 'http://localhost:7766',
    });
    for (const target of [permit, permit.api]) {
      const json = JSON.stringify(target);
      expect(json).not.toContain(TOKEN);
      expect(json).toContain('"token":"[REDACTED]"');
      expect(json).toContain('"accessToken":"[REDACTED]"');
    }
    expect(inspect(permit.config)).toContain("token: '[REDACTED]'");
    for (const options of [{}, { depth: Infinity }, { depth: Infinity, showHidden: true }]) {
      expect(inspect(permit, options)).not.toContain(TOKEN);
      expect(inspect(permit.api.users, options)).not.toContain(TOKEN);
    }
    expect(() => {
      (permit.config as { token: string }).token = 'replaced';
    }).toThrow(TypeError);
    expect(permit.config.token).toBe(TOKEN);
  });

  it('keeps the token in a spread copy used to construct a new client', () => {
    const permit = new Permit({ token: TOKEN, log: { level: 'silent' } });
    const copy = { ...permit.config };
    expect(copy.token).toBe(TOKEN);
    expect(Object.keys(copy)).not.toContain('toJSON');
    const next = new Permit({ ...permit.config, pdp: 'http://127.0.0.1:7000' });
    expect(next.config.token).toBe(TOKEN);
    expect(inspect(next)).not.toContain(TOKEN);
    expect(JSON.stringify(next)).not.toContain(TOKEN);
  });

  it('authenticates REST and PDP requests with the configured token', async () => {
    const { permit, rest, pdp } = createMockPermit({ token: TOKEN });
    rest.resolveWith({ data: [], total_count: 0, page_count: 0 });
    await permit.api.users.list();
    expect(rest.last?.headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
    pdp.resolveWith({ allow: true });
    expect(await permit.check('user-1', 'read', 'document:one')).toBe(true);
    expect(pdp.last?.headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('rejects the redacted placeholder that a JSON round-trip of the configuration carries', () => {
    const permit = new Permit({ token: TOKEN, log: { level: 'silent' } });
    const parsed: unknown = JSON.parse(JSON.stringify(permit.config));
    const { apiContext: _apiContext, ...settings } = parsed as Record<string, unknown>;
    for (const options of [parsed, settings]) {
      let failure: unknown;
      try {
        Reflect.construct(Permit, [options]);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(TypeError);
      expect(failure).toHaveProperty('message', REDACTED_TOKEN_MESSAGE);
    }
  });

  // Only util.inspect() and JSON.stringify() redact. Pino reads a merge object's and child
  // bindings' own properties, so it prints the key; changing that must be a deliberate decision.
  it('prints the token when the configuration is a pino merge object or child bindings', () => {
    const permit = new Permit({ token: TOKEN, log: { level: 'silent' } });
    const lines: string[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write(line: string) {
          lines.push(line);
        },
      },
    );
    logger.info(permit.config, 'merge object');
    logger.child(permit.config).info('child bindings');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ token: TOKEN });
    }
  });
});
