import { inspect } from 'node:util';

import pino from 'pino';

/**
 * Logs the error the way applications commonly do: through pino's standard `err` serializer.
 *
 * @param error - The thrown value to log.
 * @returns The JSON log line pino wrote.
 */
export function pinoLine(error: unknown): string {
  const lines: string[] = [];
  const logger = pino({ level: 'error' }, { write: (line: string) => lines.push(line) });
  logger.error({ err: error }, 'Permit call failed');
  return lines.join('');
}

/**
 * Reads the error code pino's standard `err` serializer logs for the error.
 *
 * @param error - The thrown value to log.
 * @returns The logged `err.code`, or undefined when pino logged none.
 */
export function loggedCode(error: unknown): unknown {
  return (JSON.parse(pinoLine(error)) as { err: { code?: unknown } }).err.code;
}

/**
 * Renders an error every way an application commonly turns one into text: `String()`,
 * `util.inspect` at the default depth, at depth 10 and at full depth with hidden properties,
 * `JSON.stringify` and pino's standard `err` serializer.
 *
 * @param error - The thrown value to render.
 * @returns Each rendering, keyed by how it was made.
 */
export function errorRenderings(error: unknown): Record<string, string> {
  return {
    string: String(error),
    inspect: inspect(error),
    inspectDepth10: inspect(error, { depth: 10 }),
    inspectDeep: inspect(error, { depth: Infinity, showHidden: true }),
    json: JSON.stringify(error),
    pino: pinoLine(error),
  };
}

/**
 * Asserts that no rendering of the error contains any of the values.
 *
 * @param error - The thrown value to render.
 * @param values - Secrets or private request data that must not appear.
 */
export function expectRenderingsExclude(error: unknown, values: readonly string[]): void {
  for (const [name, text] of Object.entries(errorRenderings(error))) {
    for (const value of values) expect(text, `${name} contains ${value}`).not.toContain(value);
  }
}
