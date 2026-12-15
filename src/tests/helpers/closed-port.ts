import { createServer } from 'node:net';

/**
 * Finds a loopback port with nothing listening on it, for connection-refused failures.
 *
 * @returns The base URL of the closed port, such as `http://127.0.0.1:41234`.
 */
export async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return `http://127.0.0.1:${address.port}`;
}
