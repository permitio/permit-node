const SEVERITIES = {
  critical: 'CRITICAL',
  high: 'HIGH',
  moderate: 'MEDIUM',
  low: 'LOW',
  info: 'LOW',
  unknown: 'UNKNOWN',
};
const BARE_VERSION = /^v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)$/u;
const VERSION_FLOOR = />=\s*v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)/gu;

function parseVersion(version) {
  const [withoutBuild] = version.split('+');
  const dash = withoutBuild.indexOf('-');
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return {
    core: core.split('.').map(Number),
    prerelease: dash === -1 ? [] : withoutBuild.slice(dash + 1).split('.'),
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) return right.length - left.length;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const [mine, theirs] = [left[index], right[index]];
    if (mine === theirs) continue;
    const [mineNumeric, theirsNumeric] = [/^\d+$/u.test(mine), /^\d+$/u.test(theirs)];
    if (mineNumeric && theirsNumeric) return Number(mine) - Number(theirs);
    if (mineNumeric !== theirsNumeric) return mineNumeric ? -1 : 1;
    return mine < theirs ? -1 : 1;
  }
  return left.length - right.length;
}

/**
 * Compares two versions in semver's order, with Node built-ins only: the audit also runs before
 * dependencies are installed.
 *
 * @param {string} left A version, such as `1.2.3` or `1.2.3-rc.1`.
 * @param {string} right The version to compare it with.
 * @returns {number} Below 0 when `left` is lower, above 0 when it is higher.
 */
export function compareVersions(left, right) {
  const [mine, theirs] = [parseVersion(left), parseVersion(right)];
  for (let index = 0; index < Math.max(mine.core.length, theirs.core.length); index += 1) {
    const difference = (mine.core[index] ?? 0) - (theirs.core[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return comparePrerelease(mine.prerelease, theirs.prerelease);
}

/**
 * Finds the lowest version above the installed one that fixes a finding: one of Trivy's fixed
 * versions (`1.2.4, 2.0.1`), or a `>=` bound of a patched range (`>=1.2.4 <2.0.0 || >=2.0.1`).
 *
 * @param {{ fixable: boolean, fixedVersions: string, versions: string[] }} finding A finding of
 *   the audit report.
 * @returns {string | null} The version, or null when none above the installed one fixes it.
 */
export function lowestFix({ fixable, fixedVersions, versions }) {
  if (!fixable) return null;
  const [installed] = versions.toSorted(compareVersions);
  const fixes = fixedVersions.split(/\|\||,/u).flatMap((piece) => {
    const bare = BARE_VERSION.exec(piece.trim())?.groups.version;
    return bare ?? Array.from(piece.matchAll(VERSION_FLOOR), (match) => match.groups.version);
  });
  const above = fixes.filter((fix) => compareVersions(fix, installed) > 0);
  return above.toSorted(compareVersions)[0] ?? null;
}

function adviceOf({ consumerRisk = [], raiseFloor }) {
  const advice = [];
  if (raiseFloor) advice.push(`raise the floor with ${raiseFloor}`);
  if (consumerRisk.length > 0) {
    advice.push(`a customer's lockfile can keep it through ${consumerRisk.join(', ')}`);
  }
  return advice.join('; ');
}

const completed = ({ status }) => status === 'PASS' || status === 'FAIL';

/**
 * Writes the audit report in the `findings` format of the `permitio/actions/slack-notify` action,
 * which posts it to Slack. A lane that is not PASS or FAIL did not complete, and is named with its
 * errors.
 *
 * @param {object} report The report that `runSecurityGate` writes to `report.json`.
 * @returns {{ scanned: string, incomplete: string[], findings: object[] }} The content of
 *   `findings.json`.
 */
export function toFindings(report) {
  const { lanes } = report;
  const failed = lanes.filter((lane) => !completed(lane));
  const incomplete = failed.map(
    ({ name, errors }) => `${name}: ${errors.join('; ') || 'it gave no reason'}`,
  );
  if (!completed(report) && failed.length === 0) {
    incomplete.push('the scan did not complete and gave no reason');
  }
  const findings = lanes.flatMap(({ name, scans }) =>
    scans
      .flatMap((scan) => scan.findings)
      .map((finding) => ({
        severity: SEVERITIES[finding.severity],
        ids: [finding.id],
        url: finding.url,
        package: finding.package,
        installed: finding.versions,
        fix: lowestFix(finding),
        advice: adviceOf(finding),
        where: [name],
      })),
  );
  return {
    scanned: `${lanes.length - failed.length} of ${lanes.length} dependency trees`,
    incomplete,
    findings,
  };
}
