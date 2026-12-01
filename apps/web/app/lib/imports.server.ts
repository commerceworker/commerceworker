import { BULK_MAX_BYTES, isBulkKind, newId, type Principal } from '@commerceworker/core';
import type { BulkJob, NewBulkJob } from '@commerceworker/ports/commerce';
import { data, redirect } from 'react-router';
import { audit } from './audit.server';
import { docs, engine } from './env.server';
import { decider, signedActor } from './principal.server';
import { bulkJobStore } from './wire.server';

export const privateImport = { 'Cache-Control': 'private, no-store' };
const problem = (error: string, status = 400) =>
  data({ error }, { status, headers: privateImport });
const locationOf = (id: string) => `/imports?job=${encodeURIComponent(id)}`;

function summary(job: BulkJob) {
  const { id, kind, fileName, status, checkOnly, applied, failed, error } = job;
  return { id, kind, fileName, status, checkOnly, applied, failed, error, report: !!job.reportKey };
}

export async function importPage(id: string | null) {
  const store = bulkJobStore();
  const [jobs, selected] = await Promise.all([store.list(20), id ? store.get(id) : undefined]);
  if (id && !selected)
    throw new Response('Unknown import', { status: 404, headers: privateImport });
  const appliedJob =
    selected?.checkOnly && selected.status === 'done'
      ? await store.get(`${selected.id}-apply`)
      : undefined;
  return {
    recent: jobs.map(summary),
    selected: selected && summary(selected),
    appliedId: appliedJob?.id,
  };
}

async function start(id: string, me: Principal) {
  try {
    await engine().startBulkImport(
      id,
      await signedActor(decider(me, me.name), `bulk-import:${id}`),
    );
  } catch {
    return problem(
      'Could not confirm the import started. Open it in Recent imports and retry.',
      503,
    );
  }
  return redirect(locationOf(id), { status: 303, headers: privateImport });
}

// Count bytes as they arrive, including when the browser omits Content-Length.
async function readForm(request: Request) {
  const limit = BULK_MAX_BYTES + 8192;
  let size = 0;
  if (Number(request.headers.get('content-length')) > limit) return null;
  const body = request.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > limit) throw new Error('Upload too large');
        controller.enqueue(chunk);
      },
    }),
  );
  try {
    return await new Response(body, { headers: request.headers }).formData();
  } catch {
    if (size > limit) return null;
    return new FormData();
  }
}

export async function submitImport(request: Request, me: Principal) {
  const form = await readForm(request);
  if (!form) return problem('Choose a CSV file up to 20 MiB.', 413);
  const intent = form.get('intent');
  const jobs = bulkJobStore();
  if (intent === 'check') {
    const kind = form.get('kind');
    const file = form.get('file');
    if (!isBulkKind(kind) || !file || typeof file === 'string' || !file.size)
      return problem('Choose the records to import and a CSV file with a header row.');
    if (file.size > BULK_MAX_BYTES) return problem('Choose a CSV file up to 20 MiB.', 413);
    const id = newId('blk');
    const sourceKey = `imports/${id}/source.csv`;
    const saved = await docs().put(sourceKey, file, { onlyIf: { etagDoesNotMatch: '*' } });
    if (!saved) return problem('Could not reserve this upload. Check the file again.', 409);
    try {
      await jobs.create({
        id,
        sourceKey,
        kind,
        fileName: file.name.slice(0, 255),
        checkOnly: true,
        createdBy: me.id,
        createdAt: Date.now(),
      });
    } catch (err) {
      // A lost D1 response may already have committed the row.
      if (!(await jobs.get(id))) {
        await docs().delete(sourceKey);
        throw err;
      }
    }
    return start(id, me);
  }
  const id = form.get('id');
  if (typeof id !== 'string') return problem('Choose an import.');
  const check = await jobs.get(id);
  if (!check) return problem('Unknown import.', 404);
  if (intent === 'retry') return start(id, me);
  if (intent !== 'apply' || !check.checkOnly || check.status !== 'done' || check.applied === 0)
    return problem('Check a file with at least one valid row first.', 409);

  // All confirmations of this check, including concurrent ones, start the same instance.
  const apply: NewBulkJob = {
    id: `${id}-apply`,
    kind: check.kind,
    sourceKey: check.sourceKey,
    fileName: check.fileName,
    checkOnly: false,
    createdBy: me.id,
    createdAt: Date.now(),
  };
  if (!(await jobs.get(apply.id))) {
    if (!(await docs().head(check.sourceKey)))
      return problem('The checked file has expired. Upload it again.', 410);
    try {
      await jobs.create(apply);
      await audit(request, 'import.confirmed', {
        actor: me,
        target: apply.id,
        detail: { kind: apply.kind, check: id },
      });
    } catch (err) {
      if (!(await jobs.get(apply.id))) throw err;
    }
  }
  return start(apply.id, me);
}
