import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const pdpDiagnostics = [
  { title: 'docker ps -a --filter name=pdp', argv: ['docker', 'ps', '-a', '--filter', 'name=pdp'] },
  {
    title: 'PDP container state',
    argv: [
      'docker',
      'inspect',
      '-f',
      'status={{.State.Status}} restartCount={{.RestartCount}} exitCode={{.State.ExitCode}} ' +
        'oomKilled={{.State.OOMKilled}} startedAt={{.State.StartedAt}} ' +
        'finishedAt={{.State.FinishedAt}}',
      'pdp',
    ],
  },
  { title: 'docker logs pdp', argv: ['docker', 'logs', 'pdp'] },
  {
    title: 'curl -sv http://127.0.0.1:7766/healthy',
    argv: ['curl', '-sv', '--max-time', '5', 'http://127.0.0.1:7766/healthy'],
  },
];

/** Runs one command and returns its exit status and combined output; a command that cannot start
 * reports its error as output instead of throwing. */
export function runArgv([command, ...args]) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) return { status: null, output: `${result.error.message}\n` };
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/*
 * The PDP logs the organization, project and environment IDs with dashes. The run log is public,
 * and scripts/ci-environment.mjs has GitHub mask only the first two, as the API writes them.
 * Without dashes, only 32 hex digits on their own are an ID: commit hashes and image digests are
 * longer.
 */
const uuidPattern =
  /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|(?<![\da-f])[\da-f]{32}(?![\da-f])/giu;

/**
 * Prints each command under its own group, with `<uuid>` for every UUID in its output. The output
 * sits between a fresh stop-commands token and the matching resume line, so workflow commands
 * printed by Docker or curl are not executed. A failed command is recorded in the log and never
 * fails the step.
 */
export function runDiagnostics(commands, { run, newToken, write }) {
  for (const { title, argv } of commands) {
    write(`::group::${title}`);
    const { status, output } = run(argv);
    const token = newToken();
    write(`::stop-commands::${token}`);
    write(output.replace(/\n$/u, '').replaceAll(uuidPattern, '<uuid>'));
    write(`::${token}::`);
    write(`exit status: ${status ?? 'not started'}`);
    write('::endgroup::');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDiagnostics(pdpDiagnostics, {
    run: runArgv,
    newToken: () => randomBytes(16).toString('hex'),
    write: (line) => console.log(line),
  });
}
