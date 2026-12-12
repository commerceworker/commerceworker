// Runs the named compose.yaml services in parallel and fails when any of them fails. Each
// service's output is buffered and printed whole when it finishes, so logs do not interleave.
// Usage: node scripts/compose-run.ts node24 node26 bun deno
import { spawn } from 'node:child_process';

const services = process.argv.slice(2);
if (services.length === 0) {
  console.error('Usage: node scripts/compose-run.ts <service>...');
  process.exit(2);
}

interface Outcome {
  readonly service: string;
  readonly code: number;
  readonly seconds: string;
}

function run(service: string): Promise<Outcome> {
  const started = performance.now();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn('docker', ['compose', 'run', '--rm', service], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    let done = false;
    // A spawn failure can emit both 'error' and 'close'. Report the service once.
    const finish = (code: number) => {
      if (done) return;
      done = true;
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      console.log(`\n==> ${service} (exit ${code}, ${seconds}s)`);
      process.stdout.write(Buffer.concat(chunks));
      resolve({ service, code, seconds });
    };
    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

const outcomes = await Promise.all(services.map(run));
console.log('\nSummary:');
for (const { service, code, seconds } of outcomes)
  console.log(`  ${code === 0 ? 'pass' : 'FAIL'}  ${service} (${seconds}s)`);
if (outcomes.some((o) => o.code !== 0)) process.exit(1);
