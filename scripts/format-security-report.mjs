import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendGithubOutput } from '#scripts/github-output.mjs';

const severityOrder = { PASS: 0, FAIL: 1, INVALID: 2 };
const headline = 'Dependency security: ';

/**
 * Renders the Slack summary of the dependency security scans: a headline, then one line per scan
 * lane, and a line per report with unresolved consumer risk. A scan directory with no readable
 * report is shown as not completed, and no scan directory at all is INVALID, so neither claims a
 * clean result. A passing scan that still lists findings (unfixable, below HIGH, or consumer risk)
 * needs attention rather than being clean. Scanner-supplied text is not escaped here; the Slack
 * notifier escapes the whole summary before sending.
 *
 * @param entries - One entry per scan directory: its path, and either its parsed `report.json` or
 *   `null` with the reason it could not be read.
 * @returns The notifier status (`ok` with no findings, `warn` for a passing scan with findings,
 *   `fail` otherwise) and the plain-text summary.
 * @throws When a report has a status other than PASS, FAIL or INVALID.
 */
export function formatSecurityReport(entries) {
  if (entries.length === 0)
    return { status: 'fail', summary: `${headline}INVALID\nNo scan reports were given.` };
  let overall = 'PASS';
  let totalFindings = 0;
  const lines = [];
  for (const { dir, report, reason } of entries) {
    if (report === null) {
      overall = 'INVALID';
      lines.push(`${dir}: did not complete (${reason})`);
      continue;
    }
    if (!Object.hasOwn(severityOrder, report.status))
      throw new Error(`Unknown dependency security status in ${dir}: ${report.status}`);
    if (severityOrder[report.status] > severityOrder[overall]) overall = report.status;
    for (const lane of report.lanes) {
      const findings = lane.scans.reduce((count, scan) => count + scan.findings.length, 0);
      totalFindings += findings;
      lines.push(`${dir} ${lane.name} (Node ${report.node}): ${lane.status}, ${findings} findings`);
    }
    if (report.consumerRisk > 0) {
      lines.push(
        `${dir} unresolved consumer risk (Node ${report.node}): ` +
          `${report.consumerRisk} findings in the lowest tree`,
      );
    }
  }
  let status = 'fail';
  if (overall === 'PASS') status = totalFindings > 0 ? 'warn' : 'ok';
  return {
    status,
    summary: [`${headline}${overall}`, ...lines].join('\n'),
  };
}

/**
 * Reads the overall scan status back from the headline of a summary that `formatSecurityReport`
 * rendered, such as the `security-summary.txt` the scheduled scan saves for the weekly digest.
 *
 * @param summary - The plain-text summary.
 * @returns PASS, FAIL or INVALID.
 * @throws When the first line is not a `Dependency security: <status>` headline.
 */
export function summaryStatus(summary) {
  const [first = ''] = summary.split('\n');
  const status = first.slice(headline.length);
  if (!first.startsWith(headline) || !Object.hasOwn(severityOrder, status))
    throw new Error(`Not a dependency security summary headline: ${first}`);
  return status;
}

/**
 * Reads the `report.json` of each scan directory. A missing or unparsable report yields `null`
 * and the reason, which the summary shows as a scan that did not complete.
 *
 * @param dirs - Scan output directories written by `scripts/audit-dependencies.mjs`.
 * @returns One entry per directory, in the order given.
 */
export function readReports(dirs) {
  return dirs.map((dir) => {
    const reportPath = join(dir, 'report.json');
    if (!existsSync(reportPath)) return { dir, report: null, reason: 'report.json is missing' };
    try {
      return { dir, report: JSON.parse(readFileSync(reportPath, 'utf8')), reason: '' };
    } catch (error) {
      return { dir, report: null, reason: `report.json is unreadable: ${error.message}` };
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { status, summary } = formatSecurityReport(readReports(process.argv.slice(2)));
  const output = process.env['GITHUB_OUTPUT'];
  if (output) {
    appendGithubOutput({ file: output, name: 'status', value: status });
    appendGithubOutput({ file: output, name: 'summary', value: summary });
  }
  console.log(summary);
}
