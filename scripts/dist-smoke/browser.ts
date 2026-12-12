import { smoke } from './smoke.ts';

let body: string;
try {
  const passed = await smoke();
  body = `${passed.map((line) => `ok  ${line}`).join('\n')}\nDIST-SMOKE-PASSED`;
} catch (error) {
  body = `DIST-SMOKE-FAILED ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
}
await fetch('./result', { method: 'POST', body });
