// Reports the minified and gzipped size of each public entry point, bundled for a platform-neutral
// target, and fails when an entry point exceeds its budget. Run with `pnpm size`.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const budgets: Readonly<Record<string, number>> = {
  '@commerce-primitives/checkout': 22,
  '@commerce-primitives/fulfillment': 3,
  '@commerce-primitives/order': 18,
  '@commerce-primitives/security/testing': 5,
  '@commerce-primitives/security': 4,
  '@commerce-primitives/payment/testing': 8,
  '@commerce-primitives/payment': 9,
  '@commerce-primitives/inventory': 7,
  '@commerce-primitives/cart': 5,
  '@commerce-primitives/pricing/testing': 6,
  '@commerce-primitives/pricing': 12,
  '@commerce-primitives/shipping/testing': 4,
  '@commerce-primitives/shipping': 3,
  '@commerce-primitives/tax/testing': 6,
  '@commerce-primitives/tax': 5,
  '@commerce-primitives/promotion': 5,
  '@commerce-primitives/catalog/testing': 4,
  '@commerce-primitives/catalog': 3,
  '@commerce-primitives/util': 4,
  '@commerce-primitives/util/testing': 5,
  '@commerce-primitives/money': 5,
  '@commerce-primitives/events': 5,
  '@commerce-primitives/events/testing': 10,
};

interface Manifest {
  readonly name: string;
  readonly exports: Readonly<Record<string, string>>;
  readonly publishConfig?: { readonly exports?: Readonly<Record<string, unknown>> };
}

const root = fileURLToPath(new URL('../packages/', import.meta.url));
const entries: { name: string; path: string; budgetKb: number }[] = [];
const seen = new Set<string>();
for (const dir of (await readdir(root)).sort()) {
  const base = join(root, dir);
  const manifest: Manifest = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'));
  const published = manifest.publishConfig?.exports ?? manifest.exports;
  for (const subpath of new Set([...Object.keys(manifest.exports), ...Object.keys(published)])) {
    const name = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    if (!Object.hasOwn(published, subpath) || typeof manifest.exports[subpath] !== 'string')
      throw new Error(`Workspace and published exports differ for ${name}`);
    const budgetKb = budgets[name];
    if (budgetKb === undefined) throw new Error(`Missing size budget for ${name}`);
    if (seen.has(name)) throw new Error(`Duplicate size entry ${name}`);
    seen.add(name);
    entries.push({ name, path: join(base, manifest.exports[subpath]!), budgetKb });
  }
}
for (const name of Object.keys(budgets)) {
  if (!seen.has(name)) throw new Error(`Size budget has no matching export: ${name}`);
}

const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} kB`.padStart(9);

let over = false;
console.log(
  `${'entry'.padEnd(38)}${'minified'.padStart(9)}${'gzip'.padStart(9)}${'budget'.padStart(9)}`,
);
for (const entry of entries) {
  const result = await build({
    entryPoints: [entry.path],
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    logLevel: 'silent',
  });
  const code = result.outputFiles[0]!.contents;
  const gzipped = gzipSync(code).byteLength;
  const flag = gzipped > entry.budgetKb * 1024 ? '  over budget' : '';
  if (flag) over = true;
  console.log(
    `${entry.name.padEnd(38)}${kb(code.byteLength)}${kb(gzipped)}${kb(entry.budgetKb * 1024)}${flag}`,
  );
}
if (over) process.exitCode = 1;
