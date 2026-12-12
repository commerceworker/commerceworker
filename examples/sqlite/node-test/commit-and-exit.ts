import { SqliteCommerceStore } from '../sqlite-store.ts';

// Simulate a process that commits and exits before its caller receives the receipt.
const [file, ctx, change] = process.argv.slice(2);
if (!file || !ctx || !change) throw new Error('Missing commit fixture arguments');
const store = new SqliteCommerceStore(file);
await store.commit(JSON.parse(ctx), JSON.parse(change), new AbortController().signal);
process.exit(75);
