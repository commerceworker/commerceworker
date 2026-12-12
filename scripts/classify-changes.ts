import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';

const { EVENT, BASE, HEAD, GITHUB_OUTPUT } = process.env;
if (!GITHUB_OUTPUT) throw new Error('Missing GitHub Actions output path');

let code = true;
let readme = true;
if (EVENT !== 'workflow_dispatch' && BASE && HEAD) {
  try {
    const output = execFileSync('git', ['diff', '--name-only', '-z', BASE, HEAD, '--'], {
      encoding: 'utf8',
    });
    const files = output.split('\0').filter(Boolean);
    code = files.some((file) => !file.endsWith('.md'));
    readme = files.some((file) => /^(packages\/[^/]+\/README|docs\/.+)\.md$/.test(file));
  } catch {
    // A missing base commit requires the full set of checks.
  }
}
await appendFile(GITHUB_OUTPUT, `code=${code}\nreadme=${readme}\n`);
