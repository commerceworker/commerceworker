import { requireUser } from '~/lib/auth.server';
import { docs } from '~/lib/env.server';
import { privateImport } from '~/lib/imports.server';
import { bulkJobStore } from '~/lib/wire.server';
import type { Route } from './+types/import-report';

export async function loader({ request, params }: Route.LoaderArgs) {
  await requireUser(request, 'operator');
  const job = await bulkJobStore().get(params.id);
  const file = job?.reportKey && (await docs().get(job.reportKey));
  if (!file) throw new Response('Report unavailable', { status: 404, headers: privateImport });
  return new Response(file.body, {
    headers: {
      ...privateImport,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="refused-rows.csv"',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
