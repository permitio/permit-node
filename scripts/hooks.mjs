import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Lists shared settings that Git applies to every worktree once extensions.worktreeConfig is on.
 *
 * @param git - Runs Git in the checkout being installed and returns trimmed output.
 * @returns `[key, value]` pairs from the shared config; empty when the extension is already on.
 */
function sharedWorktreeSettings(git) {
  const shared = (...args) => git('config', '--local', ...args);
  const enabled = (key) => shared('--type=bool', '--default', 'false', '--get', key) === 'true';
  if (enabled('extensions.worktreeConfig')) {
    return [];
  }
  const settings = [];
  if (enabled('core.bare')) {
    settings.push(['core.bare', 'true']);
  }
  const worktree = shared('--default', '', '--get', 'core.worktree');
  if (worktree) {
    settings.push(['core.worktree', worktree]);
  }
  return settings;
}

/**
 * Installs pinned prek hooks in a private directory for this checkout.
 *
 * @param cwd - Checkout whose hook should change; sibling worktrees keep their configuration.
 * @throws Error before any change when enabling extensions.worktreeConfig would apply a shared
 *   core.bare=true or core.worktree to every worktree; those keys must first move to
 *   $GIT_COMMON_DIR/config.worktree as git-worktree(1) describes.
 */
export function installHooks(cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const settings = sharedWorktreeSettings(git);
  if (settings.length > 0) {
    const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
    const values = settings.map(([key, value]) => `${key}=${value}`).join(' and ');
    const keys = settings.map(([key]) => key).join(' and ');
    throw new Error(
      `Cannot install hooks: ${join(common, 'config')} sets ${values}, which ` +
        'Git would apply to every worktree once extensions.worktreeConfig is enabled. ' +
        `Move ${keys} to ${join(common, 'config.worktree')} as described under ` +
        'CONFIGURATION FILE in git-worktree(1), then rerun pnpm hooks:install.',
    );
  }
  const gitDir = git('rev-parse', '--absolute-git-dir');
  const installation = join(gitDir, 'permit-hooks');
  execFileSync(
    fileURLToPath(new URL('../node_modules/.bin/prek', import.meta.url)),
    ['install', '--git-dir', installation],
    { cwd, stdio: 'inherit' },
  );
  git('config', '--local', 'extensions.worktreeConfig', 'true');
  git('config', '--worktree', 'core.hooksPath', join(installation, 'hooks'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  installHooks();
}
