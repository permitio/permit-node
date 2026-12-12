import { expect, test } from 'vitest';

import { diagnosticUrl } from '#src/utils/diagnostics';

// PER-16493: a URL in a log line or an error keeps its scheme, host, port and path, and loses
// its user info, query and fragment, in every spelling Node's URL parser (which Axios uses)
// accepts. What the parser rejects is replaced whole.
const urls: Array<[string, string]> = [
  ['http://localhost:7766', 'http://localhost:7766/'],
  ['https://api.example.com/v2/facts?page=2#top', 'https://api.example.com/v2/facts'],
  ['http://user:password@pdp.example.com:7766/path?sig=secret', 'http://pdp.example.com:7766/path'],
  // The parser lowercases the scheme and host.
  ['HTTP://User:Password@Host:7766', 'http://host:7766/'],
  ['http://user:password@[::1]:7766/x', 'http://[::1]:7766/x'],
  ['http://user:p@ss@host:7766', 'http://host:7766/'],
  // An '@' after the host belongs to the path or query, not to user info.
  ['http://host:7766/users/a@example.com', 'http://host:7766/users/a@example.com'],
  ['http://host:7766/path?email=a@example.com', 'http://host:7766/path'],
  ['http://host:7766?a=b@c', 'http://host:7766/'],
  ['http://pdp?sig=a@b/c', 'http://pdp/'],
  ['http://host#x@y', 'http://host/'],
  // Spellings the parser cleans up before it reads them: surrounding whitespace, one slash
  // after the scheme, a tab or newline inside the text, '\' read as '/'.
  [' http://user:pass@pdp:7766\n', 'http://pdp:7766/'],
  ['http:/user:pass@pdp:7766', 'http://pdp:7766/'],
  ['ht\ttp://user:pass@pdp:7766', 'http://pdp:7766/'],
  ['http://pdp:7766/a\nb', 'http://pdp:7766/ab'],
  ['http:\\\\user:pass@pdp:7766\\path', 'http://pdp:7766/path'],
  // A '#', '?' or '/' in the password leaves a host the parser rejects.
  ['http://user:pa#ss@host:7766', '[REDACTED]'],
  ['http://user:pa?ss@host:7766/path', '[REDACTED]'],
  ['http://user:pa/ss@host:7766', '[REDACTED]'],
  // Not an http(s) URL.
  ['localhost:7766', '[REDACTED]'],
  ['user:password@localhost:7766', '[REDACTED]'],
  ['user:p@ss@localhost:7766/path?x=y', '[REDACTED]'],
  ['htp:/x/user:pass@pdp:7766/path', '[REDACTED]'],
  ['localhost:7766/a/user:pass@pdp', '[REDACTED]'],
  // A request path stays relative, an '@' in it kept.
  ['/users/a@example.com/x?sig=secret', '/users/a@example.com/x'],
  ['allowed/all-tenants', 'allowed/all-tenants'],
  ['', ''],
];

test.each(urls)('diagnosticUrl(%j) is %j', (url, expected) => {
  expect(diagnosticUrl(url)).toBe(expected);
});
