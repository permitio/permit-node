import { expect, test } from 'vitest';

import { resolveRetryConfig } from '#src/utils/retry';

for (const value of [
  null,
  true,
  [],
  1,
  'enabled',
  { enabled: null },
  { enabled: 'true' },
  { respectRetryAfter: 1 },
  { maxRetries: -1 },
  { maxRetries: 0.5 },
  { maxRetries: Number.MAX_SAFE_INTEGER + 1 },
  { maxRetries: NaN },
  { maxRetries: Infinity },
  { retryDelay: -1 },
  { retryDelay: Infinity },
  { retryDelay: 2_147_483_648 },
  { maxDelay: NaN },
  { maxDelay: -1 },
  { maxDelay: 2_147_483_648 },
  { backoffMultiplier: 0.5 },
  { backoffMultiplier: Infinity },
  { retryCondition: true },
  { retryMethods: 'GET' },
  { retryMethods: ['invalid'] },
  { retryMethods: [3] },
  // An array with a hole, which array methods such as every() skip.
  { retryMethods: Object.assign([], { length: 1 }) },
]) {
  test(`rejects invalid JavaScript retry configuration ${JSON.stringify(value)}`, () => {
    expect(() => Reflect.apply(resolveRetryConfig, undefined, [value])).toThrow(/Invalid retry/u);
  });
}
