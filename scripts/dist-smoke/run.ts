import { smoke } from './smoke.ts';

const runtime =
  'Deno' in globalThis
    ? 'deno'
    : 'Bun' in globalThis
      ? 'bun'
      : `node ${globalThis.process.version}`;
const passed = await smoke();
for (const line of passed) console.log(`ok  ${line}`);
console.log(`dist smoke passed on ${runtime}`);
