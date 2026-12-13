import { ConfigFactory } from '#src/config';
import { LoggerFactory } from '#src/logger';
import {
  assertLogs,
  buildLoggerChild,
  captureLogs,
  type LoggerChild,
  type LogMode,
} from '#src/tests/helpers/logger-test-process';
import { startPdp } from '#src/tests/helpers/pdp-test-server';

const ENDPOINT_CREDENTIALS = ['pdp-user', 'pdp-password', 'api-user', 'api-password'];

describe('LoggerFactory (unit)', () => {
  let child: LoggerChild;

  beforeAll(async () => {
    child = await buildLoggerChild();
    return child.remove;
  });

  for (const json of [true, false]) {
    it(`PER-16565: the ${json ? 'JSON' : 'pretty'} logger label never shows the token`, () => {
      const token = 'opaque-label-canary';
      const config = ConfigFactory.build({
        token,
        log: { label: `orders ${token}`, level: 'info', json },
      });
      expect(LoggerFactory.createLogger(config).bindings()).toStrictEqual({
        label: 'orders [REDACTED]',
      });
    });
  }

  const modes: LogMode[] = ['default', 'json', 'env', 'pretty', 'env-pretty'];
  for (const mode of modes) {
    it(`PER-16493: ${mode} logging creates 12 instances without warnings or leaks`, async () => {
      assertLogs(await captureLogs(child, mode, undefined, { instances: 12 }), mode);
    });
  }

  for (const mode of ['json', 'pretty'] as const) {
    it(`PER-16493: ${mode} init line at trace level logs only the PDP and API origins`, async () => {
      const pdp = await startPdp({ status: 200, body: { allow: true } });
      // captureLogs passes this process's environment to the child, which reads the API URL
      // from it; the PDP URL is a constructor option there.
      vi.stubEnv('PERMIT_API_URL', 'https://api-user:api-password@api.example.com/v2');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });

      const output = await captureLogs(
        child,
        mode,
        `${pdp.url.replace('http://', 'http://pdp-user:pdp-password@')}/pdp-prefix`,
        { level: 'trace' },
      );

      assertLogs(output, mode);
      for (const secret of ENDPOINT_CREDENTIALS) {
        expect(output.stdout + output.stderr).not.toContain(secret);
      }
      if (mode === 'pretty') {
        expect(output.stdout).toContain(`pdp: "${pdp.url}"`);
        expect(output.stdout).toContain('apiUrl: "https://api.example.com"');
        return;
      }
      const init = output.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((record) => record['msg'] === 'Permit.io SDK initialized');
      expect(init).toStrictEqual({
        level: 20,
        time: expect.any(String),
        label: expect.any(String),
        msg: 'Permit.io SDK initialized',
        pdp: pdp.url,
        apiUrl: 'https://api.example.com',
      });
    });
  }
});
