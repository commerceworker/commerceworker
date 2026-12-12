// Fails unless every published package has the version the release tag names, and the
// changelog has a section for it. The release workflow runs this before publishing:
//   node scripts/check-release.ts v0.1.0
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const tag = process.argv[2] ?? '';
const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (!match) throw new Error(`Expected a tag such as v0.1.0, got "${tag}".`);
const version = match[1]!;

const wrong: string[] = [];
for (const name of (await readdir(join(root, 'packages'))).sort()) {
  const manifest = JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (manifest.private === true) continue;
  if (manifest.version !== version) wrong.push(`${manifest.name} is ${manifest.version}`);
}
if (wrong.length > 0) throw new Error(`Tag ${tag} needs version ${version}:\n${wrong.join('\n')}`);

const changelog = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
if (
  !changelog
    .split('\n')
    .some((line) => line.startsWith(`## ${version} `) || line === `## ${version}`)
)
  throw new Error(`CHANGELOG.md has no "## ${version}" section.`);
console.log(`Every package is at ${version}, and the changelog covers it.`);
