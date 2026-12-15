import { Permit } from '#src/index';
import { withPdpData } from '#src/tests/helpers/pdp-data';

const client = new Permit({ token: 'test-token', pdp: 'http://pdp.test:7766' });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('returns the result of a step that passes, without reading the PDP', async () => {
  const step = withPdpData(client, [['users', 'u1']], () => Promise.resolve('done'));

  await expect(step).resolves.toBe('done');

  expect(fetchMock).not.toHaveBeenCalled();
});

it('adds what the PDP holds at each path to the error of a step that fails', async () => {
  const replies = new Map([
    ['http://pdp.test:8181/v1/data/users/u1', '{"result":{"roleAssignments":{}}}'],
    ['http://pdp.test:8181/v1/data/role_assignments/user%3Au1', '{}'],
  ]);
  fetchMock.mockImplementation((url) => {
    const body = replies.get(String(url));
    return Promise.resolve(new Response(body));
  });
  const failure = new Error('the role did not reach the PDP');

  const step = withPdpData(
    client,
    [
      ['users', 'u1'],
      ['role_assignments', 'user:u1'],
    ],
    () => Promise.reject(failure),
  );

  await expect(step).rejects.toMatchObject({
    message: [
      'the role did not reach the PDP',
      'The PDP holds:',
      '  users/u1: 200 {"result":{"roleAssignments":{}}}',
      '  role_assignments/user:u1: 200 {}',
    ].join('\n'),
    cause: failure,
  });
  for (const [, init] of fetchMock.mock.calls) {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-token');
  }
});

it('keeps the error of the step when the PDP cannot be read', async () => {
  fetchMock.mockRejectedValue(new TypeError('fetch failed'));

  await expect(
    withPdpData(client, [['users', 'u1']], () => Promise.reject(new Error('still denied'))),
  ).rejects.toThrow('still denied\nThe PDP holds:\n  users/u1: not read: TypeError: fetch failed');
});
