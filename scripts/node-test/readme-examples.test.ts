import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

// Runs every ```ts block in the package READMEs as a module, from the package directory, so a
// README example breaks the build when the API it shows changes. A block runs in a child process
// because examples use top-level await and must resolve imports as a reader's code would.
//
// An HTML comment on the line before a block changes how it runs:
//   <!-- readme-test: skip -->              a fragment that is not a complete program
//   <!-- readme-test: cwd=examples/quotes --> run from that directory, relative to the root

const run = promisify(execFile);
const root = join(import.meta.dirname, '..', '..');
const directive = /^<!-- readme-test: (skip|cwd=([\w./-]+)) -->$/;

interface Block {
  readonly line: number;
  readonly code: string;
  readonly skip: boolean;
  readonly cwd: string | null;
}

function blocks(markdown: string): Block[] {
  const lines = markdown.split('\n');
  const found: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '```ts') continue;
    const end = lines.indexOf('```', i + 1);
    assert.ok(end > i, `Unclosed code block at line ${i + 1}`);
    let before = i - 1;
    while (before >= 0 && lines[before]!.trim() === '') before--;
    const match = before >= 0 ? directive.exec(lines[before]!.trim()) : null;
    found.push({
      line: i + 1,
      code: lines.slice(i + 1, end).join('\n'),
      skip: match?.[1] === 'skip',
      cwd: match?.[2] ?? null,
    });
    i = end;
  }
  return found;
}

for (const name of readdirSync(join(root, 'packages')).sort()) {
  const dir = join(root, 'packages', name);
  let markdown: string;
  try {
    markdown = readFileSync(join(dir, 'README.md'), 'utf8');
  } catch {
    continue;
  }
  for (const block of blocks(markdown)) {
    test(`packages/${name}/README.md:${block.line}`, {
      skip: block.skip && 'marked readme-test: skip',
    }, async () => {
      const child = run(process.execPath, ['--input-type=module-typescript'], {
        cwd: block.cwd === null ? dir : join(root, block.cwd),
        timeout: 30_000,
      });
      child.child.stdin?.end(block.code);
      await child;
    });
  }
}
