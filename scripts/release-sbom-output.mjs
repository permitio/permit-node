import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { appendGithubOutput } from '#scripts/github-output.mjs';

/*
 * Records the release SBOM's sha256 as a step output. The publish job compares the SBOM it
 * downloads with this hash before it signs it.
 */
const [sbomFile] = process.argv.slice(2);
const output = process.env['GITHUB_OUTPUT'];
if (!sbomFile) throw new Error('Usage: node scripts/release-sbom-output.mjs <sbom>');
const sha256 = createHash('sha256').update(readFileSync(sbomFile)).digest('hex');
appendGithubOutput({ file: output, name: 'sha256', value: sha256 });
