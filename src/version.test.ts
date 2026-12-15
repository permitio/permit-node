import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

// The build (scripts/build.mjs) and Vitest (vitest.config.mts) define __PERMIT_SDK_VERSION__.
// Vitest makes a define a global, so each case sets it and loads the module again.
test.each([
  ['the version the build defined', '9.8.7', '9.8.7'],
  ['no version when none was defined', undefined, 'unknown'],
])('the SDK reports %s', async (_, defined, reported) => {
  vi.stubGlobal('__PERMIT_SDK_VERSION__', defined);
  vi.resetModules();
  const { SDK_VERSION } = await import('#src/version');
  expect(SDK_VERSION).toBe(reported);
});
