// Fails when package source uses anything outside the web-standard globals every supported runtime
// shares: Node, Deno, Bun, Cloudflare Workers and browsers. Run with `pnpm check:portability`.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createScanner, SyntaxKind } from 'typescript/unstable/ast';

interface Rule {
  readonly pattern: RegExp;
  readonly reason: string;
}

const runtime = '(node|bun|cloudflare|deno):';
const builtin =
  '(assert|async_hooks|buffer|child_process|cluster|crypto|dgram|dns|events|fs|http|http2|https|module|net|os|path|perf_hooks|process|querystring|readline|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(/[\\w/]*)?';
const quote = '[\'"`]';
const nodeOnlyGlobal = '(process|Buffer|Deno|Bun|require|__dirname|__filename)';

const rules: readonly Rule[] = [
  {
    // Static imports and re-exports: `import x from`, `export { x } from`, `export * from`.
    pattern: new RegExp(`\\bfrom\\s*${quote}(${runtime}|${builtin}${quote})`),
    reason: 'imports a runtime-specific module',
  },
  {
    // Side-effect imports and dynamic imports, including template literals.
    pattern: new RegExp(`\\bimport\\s*\\(?\\s*${quote}(${runtime}|${builtin}${quote})`),
    reason: 'imports a runtime-specific module',
  },
  { pattern: /\brequire\s*\(/, reason: 'uses require (ESM only)' },
  { pattern: /(?<![\w$.#])process\s*(\?\.|\.|\[)/, reason: 'uses process (Node-only)' },
  {
    pattern: new RegExp(
      `\\bglobalThis\\s*(\\?\\.|\\.)\\s*${nodeOnlyGlobal}\\b|\\bglobalThis\\s*(\\?\\.)?\\s*\\[\\s*${quote}${nodeOnlyGlobal}${quote}`,
    ),
    reason: 'reads a runtime-specific global through globalThis',
  },
  {
    pattern: /(?<![\w$.#])Buffer\s*(\?\.|\.)\s*\w|\bnew\s+Buffer\b/,
    reason: 'uses Buffer (Node-only); use Uint8Array',
  },
  { pattern: /\b__(dirname|filename)\b/, reason: 'uses __dirname or __filename (CommonJS only)' },
  { pattern: /(?<![\w$.#])Deno\s*(\?\.|\.|\[)/, reason: 'uses the Deno namespace' },
  { pattern: /(?<![\w$.#])Bun\s*(\?\.|\.|\[)/, reason: 'uses the Bun namespace' },
  {
    pattern: /\bsetImmediate\s*\(/,
    reason: 'uses setImmediate (not in browsers or Workers); use queueMicrotask or setTimeout',
  },
];

function violations(code: string): string[] {
  return rules.filter((rule) => rule.pattern.test(code)).map((rule) => rule.reason);
}

// Self-test: each rule must still catch the forms it exists for and leave portable code alone.
const flagged = [
  "import { readFile } from 'node:fs/promises';",
  'import fs from "fs";',
  "export { join } from 'node:path';",
  "export * from 'bun:sqlite';",
  "import 'node:process';",
  '/* setup */ process.cwd()',
  "const url = 'https://example.invalid'; Buffer.from(body)",
  "import(\n'node:crypto'\n)",
  "export * from\n'fs';",
  "const m = await import('cloudflare:workers');",
  'const m = await import(`node:crypto`);',
  "const c = require('x');",
  'const env = process.env.HOME;',
  'const env = process?.env;',
  "const env = process['env'];",
  'const p = globalThis.process;',
  "const p = globalThis['process'];",
  'const p = globalThis?.Deno;',
  'const b = Buffer.from(bytes);',
  'const b = new Buffer(4);',
  'const d = __dirname;',
  'Deno.exit(1);',
  'Deno?.exit(1);',
  'Bun.serve(app);',
  'Bun?.serve(app);',
  'setImmediate(run);',
];
const portable = [
  "import { id } from '@commerceworker/util';",
  "import { schema } from './schema.ts';",
  'const r = await fetch(url);',
  'queueMicrotask(run);',
  'const bytes = new Uint8Array(4);',
  'this.#process.run();',
  'const processed = items.length;',
  'reprocess.run();',
  'const fromPath = "a";',
];
const selfTest = [
  ...flagged
    .filter((code) => violations(withoutComments(code)).length === 0)
    .map((code) => `missed: ${code}`),
  ...portable
    .filter((code) => violations(withoutComments(code)).length > 0)
    .map((code) => `flagged: ${code}`),
];
if (selfTest.length > 0) {
  console.error(`Portability check rules failed their self-test:\n${selfTest.join('\n')}`);
  process.exit(1);
}

const root = new URL('..', import.meta.url).pathname;
const packagesDir = join(root, 'packages');

async function* sourceFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.name.endsWith('.ts')) yield path;
  }
}

function withoutComments(source: string): string {
  const scanner = createScanner(false, undefined, source);
  let result = '';
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
    const text = scanner.getTokenText();
    result +=
      token === SyntaxKind.SingleLineCommentTrivia || token === SyntaxKind.MultiLineCommentTrivia
        ? text.replace(/[^\n]/g, ' ')
        : text;
  }
  return result;
}
const problems: string[] = [];
let checked = 0;
for (const name of await readdir(packagesDir)) {
  const packageDir = join(packagesDir, name);
  for (const entry of await readdir(packageDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || (entry.name !== 'src' && entry.name !== 'testing')) continue;
    for await (const file of sourceFiles(join(packageDir, entry.name))) {
      checked++;
      const code = withoutComments(await readFile(file, 'utf8'));
      for (const rule of rules) {
        for (const match of code.matchAll(new RegExp(rule.pattern, 'g'))) {
          const line = code.slice(0, match.index).split('\n').length;
          problems.push(`${relative(root, file)}:${line}: ${rule.reason}`);
        }
      }
    }
  }
}

// Every package must be built by the root project, or `tsc -b` silently skips it.
const rootConfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8')) as {
  references?: { path: string }[];
};
const referenced = new Set((rootConfig.references ?? []).map((r) => r.path));
for (const name of await readdir(packagesDir)) {
  if (!referenced.has(`packages/${name}`)) {
    problems.push(`tsconfig.json: packages/${name} is not in the root project's references`);
  }
}

const graph: Readonly<Record<string, readonly string[]>> = {
  checkout: ['util', 'events', 'cart', 'pricing', 'inventory', 'payment', 'order'],
  fulfillment: ['util'],
  order: ['util', 'money', 'events', 'pricing', 'fulfillment', 'inventory', 'payment'],
  catalog: ['util'],
  promotion: ['util', 'money'],
  tax: ['util', 'money'],
  shipping: ['util', 'money'],
  pricing: ['util', 'money', 'catalog', 'promotion', 'tax', 'shipping'],
  cart: ['util', 'events'],
  inventory: ['util', 'events'],
  payment: ['util', 'money', 'events'],
  security: ['util'],
  util: [],
  money: ['util'],
  events: ['util'],
};
for (const name of await readdir(packagesDir)) {
  const manifest = JSON.parse(await readFile(join(packagesDir, name, 'package.json'), 'utf8'));
  if (manifest.name !== `@commerceworker/${name}`)
    problems.push(`${name}: expected package name @commerceworker/${name}`);
  const approved = graph[name]?.map((dep) => `@commerceworker/${dep}`).sort();
  const actual = Object.keys(manifest.dependencies ?? {}).sort();
  if (
    !approved ||
    JSON.stringify(actual) !== JSON.stringify(approved) ||
    actual.some((dep) => manifest.dependencies[dep] !== 'workspace:*')
  )
    problems.push(`${name}: dependencies differ from the approved graph`);
}
if (problems.length > 0) {
  console.error(`Portability check failed:\n${problems.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`Portability check passed (${checked} files).`);
}
