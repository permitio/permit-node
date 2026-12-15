import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isPair, isScalar, parseDocument, visit } from 'yaml';

const workflowDir = resolve(import.meta.dirname, '../../../.github/workflows');

/** One `uses:` of a workflow file that names an action or workflow of another repository. */
export interface ActionUse {
  readonly file: string;
  /** The value as written, such as `actions/checkout@<commit SHA>`. */
  readonly uses: string;
  /** The comment on the same line, such as `v7.0.1`, or an empty string. */
  readonly comment: string;
}

/**
 * Lists every `uses:` in a workflow, leaving out the files of this repository (`./...`).
 *
 * @param file - The file name that each use is reported with.
 * @param text - The YAML source of the workflow.
 * @returns The uses in file order.
 */
export function actionUses(file: string, text: string): ActionUse[] {
  const found: ActionUse[] = [];
  visit(parseDocument(text), {
    Pair(_key, pair) {
      if (!isPair(pair) || !isScalar(pair.key) || pair.key.value !== 'uses') return;
      const uses = isScalar(pair.value) ? String(pair.value.value) : String(pair.value);
      if (uses.startsWith('./')) return;
      const comment = isScalar(pair.value) ? (pair.value.comment ?? '').trim() : '';
      found.push({ file, uses, comment });
    },
  });
  return found;
}

/**
 * Lists every `uses:` in the workflows of this repository.
 *
 * @returns The uses of all `.yaml` and `.yml` files in `.github/workflows`.
 */
export function workflowActionUses(): ActionUse[] {
  return readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .flatMap((file) => actionUses(file, readFileSync(resolve(workflowDir, file), 'utf8')));
}

/**
 * Finds the pin that the workflows use for an action. Tests compare a step with it, so that a
 * Dependabot update, which changes the workflows only, does not need an edit in the tests.
 * `action-pins.spec.ts` checks the form of every pin.
 *
 * @param action - The action without its ref, such as `actions/checkout`.
 * @returns The one `uses:` value of the action, such as `actions/checkout@<commit SHA>`.
 * @throws Error when no workflow uses the action, or two workflows pin it differently.
 */
export function pinnedAction(action: string): string {
  const pins = new Set(
    workflowActionUses()
      .map(({ uses }) => uses)
      .filter((uses) => uses.startsWith(`${action}@`)),
  );
  const [pin] = pins;
  if (pin === undefined || pins.size !== 1) {
    throw new Error(`Expected one pin of ${action} in the workflows, found ${pins.size}`);
  }
  return pin;
}
