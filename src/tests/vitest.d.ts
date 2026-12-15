// Without an import, this file would replace the types of vitest instead of extending them.
// oxlint-disable-next-line import/no-unassigned-import -- makes this file a module
import 'vitest';

declare module 'vitest' {
  interface TaskMeta {
    coverageUnavailable?: string;
  }
}
