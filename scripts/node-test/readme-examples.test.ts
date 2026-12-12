import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

// Runs every ```ts block in the package READMEs as a module, from the package directory, and in
// the guides under docs/, from the repository root, so an example breaks the build when the API
// it shows changes. A block runs in a child process
// because examples use top-level await and must resolve imports as a reader's code would.
//
// An HTML comment on the line before a block changes how it runs:
//   <!-- readme-test: skip -->              a fragment that is not a complete program
//   <!-- readme-test: cwd=examples/quotes --> run from that directory, relative to the root
//   <!-- readme-test: continue -->          run after the previous block, as one program, from
//                                           its directory: for a tutorial split into steps

const run = promisify(execFile);
const root = join(import.meta.dirname, '..', '..');
const directive = /^<!-- readme-test: (skip|continue|cwd=([\w./-]+)) -->$/;
// design.md declares interfaces in ts blocks; they document types and are not programs.
const designDocs = new Set(['design.md']);

interface Block {
  readonly line: number;
  readonly code: string;
  readonly skip: boolean;
  readonly cwd: string | null;
}
interface Program {
  readonly line: number;
  readonly code: string;
  readonly skip: boolean;
  readonly cwd: string;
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

/** Joins each `continue` block onto the program before it. */
function programs(markdown: string, defaultCwd: string): Program[] {
  const out: Program[] = [];
  let previous: Program | null = null;
  const lines = markdown.split('\n');
  for (const block of blocks(markdown)) {
    let before = block.line - 2;
    while (before >= 0 && lines[before]!.trim() === '') before--;
    const joined = before >= 0 && lines[before]!.trim() === '<!-- readme-test: continue -->';
    if (joined)
      assert.ok(previous, `readme-test: continue at line ${block.line} has no earlier block`);
    const program: Program = {
      line: block.line,
      code: joined && previous ? `${previous.code}\n${block.code}` : block.code,
      skip: block.skip,
      cwd:
        joined && previous ? previous.cwd : block.cwd === null ? defaultCwd : join(root, block.cwd),
    };
    out.push(program);
    if (!program.skip) previous = program;
  }
  return out;
}
function register(label: string, program: Program): void {
  test(`${label}:${program.line}`, {
    skip: program.skip && 'marked readme-test: skip',
  }, async () => {
    const child = run(process.execPath, ['--input-type=module-typescript'], {
      cwd: program.cwd,
      timeout: 30_000,
    });
    child.child.stdin?.end(program.code);
    await child;
  });
}

for (const name of readdirSync(join(root, 'packages')).sort()) {
  const dir = join(root, 'packages', name);
  let markdown: string;
  try {
    markdown = readFileSync(join(dir, 'README.md'), 'utf8');
  } catch {
    continue;
  }
  for (const program of programs(markdown, dir)) register(`packages/${name}/README.md`, program);
}
for (const name of readdirSync(join(root, 'docs')).sort()) {
  if (!name.endsWith('.md') || designDocs.has(name)) continue;
  const markdown = readFileSync(join(root, 'docs', name), 'utf8');
  for (const program of programs(markdown, root)) register(`docs/${name}`, program);
}
