// Audit the files a commit can contain, including new files in the working tree.
import { execFileSync } from 'node:child_process';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const paths = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0');
const metadata = new Set(['.gitignore', '.gitattributes', '.editorconfig', 'LICENSE']);
const extensions = new Set(['.ts', '.md', '.json', '.yml', '.yaml']);
for (const path of paths) {
  if (!path || metadata.has(basename(path)) || path === '.claude/skills') continue;
  if (!extensions.has(extname(path))) {
    console.error(
      `Unexpected repository file: ${path}. Sources, tests, scripts and examples must use .ts.`,
    );
    process.exitCode = 1;
  }
}
