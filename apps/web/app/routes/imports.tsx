import {
  BULK_COLUMNS,
  BULK_KIND_LABELS,
  BULK_KINDS,
  type BulkKind,
  isBulkKind,
} from '@commerceworker/core';
import { Button } from '@commerceworker/ui/button';
import { Field, FieldDescription, FieldLabel } from '@commerceworker/ui/field';
import { Input } from '@commerceworker/ui/input';
import { NativeSelect, NativeSelectOption } from '@commerceworker/ui/native-select';
import { Body, PageHeader, Section } from '@commerceworker/ui/page';
import { useEffect, useState } from 'react';
import {
  data,
  Form,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  useRevalidator,
} from 'react-router';
import { requireUser } from '~/lib/auth.server';
import { importPage, privateImport, submitImport } from '~/lib/imports.server';
import type { Route } from './+types/imports';

export const meta = () => [{ title: 'Imports · CommerceWorker' }];
export const headers: Route.HeadersFunction = () => privateImport;

export async function loader({ request }: Route.LoaderArgs) {
  await requireUser(request, 'operator');
  return data(await importPage(new URL(request.url).searchParams.get('job')), {
    headers: privateImport,
  });
}

export async function action({ request }: Route.ActionArgs) {
  const me = await requireUser(request, 'operator');
  return submitImport(request, me);
}

export default function Imports() {
  const { recent, selected, appliedId } = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== 'idle';
  const { revalidate, state } = useRevalidator();
  const [kind, setKind] = useState<BulkKind>('customers');
  const active = selected?.status === 'queued' || selected?.status === 'running';
  useEffect(() => {
    if (!active || state !== 'idle' || busy) return;
    const timer = setTimeout(() => void revalidate(), 3000);
    return () => clearTimeout(timer);
  }, [active, state, busy, revalidate]);
  return (
    <>
      <PageHeader
        title="Imports"
        subtitle="Check a CSV file, review the results, then apply the rows that pass."
      />
      <Body className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)]">
        <div className="grid min-w-0 gap-4">
          {result?.error && (
            <p role="alert" className="text-bad">
              {result.error}
            </p>
          )}
          {selected && (
            <Section title={selected.checkOnly ? 'File check' : 'Import results'}>
              <p className="break-all font-medium">{selected.fileName}</p>
              <p className="text-muted-foreground">
                {BULK_KIND_LABELS[selected.kind]} · {selected.status}
              </p>
              <p role="status">
                {selected.applied.toLocaleString()} {selected.checkOnly ? 'valid' : 'applied'} ·{' '}
                {selected.failed.toLocaleString()} refused
              </p>
              {selected.error && <p className="text-bad">{selected.error}</p>}
              {selected.report && (
                <a className="text-link underline" href={`/imports/${selected.id}/report`}>
                  Download refused rows
                </a>
              )}
              {appliedId ? (
                <Link className="text-link underline" to={`/imports?job=${appliedId}`}>
                  View import results
                </Link>
              ) : (
                ((selected.checkOnly && selected.status === 'done' && selected.applied > 0) ||
                  selected.status === 'queued') && (
                  <Form method="post">
                    <input type="hidden" name="id" value={selected.id} />
                    <Button
                      disabled={busy}
                      name="intent"
                      value={selected.status === 'queued' ? 'retry' : 'apply'}
                      type="submit"
                    >
                      {selected.status === 'queued' ? 'Retry start' : 'Import valid rows'}
                    </Button>
                  </Form>
                )
              )}
            </Section>
          )}
          <Section title="Check a file">
            <Form method="post" encType="multipart/form-data" className="grid gap-4">
              <input type="hidden" name="intent" value="check" />
              <Field>
                <FieldLabel htmlFor="import-kind">Records</FieldLabel>
                <NativeSelect
                  id="import-kind"
                  name="kind"
                  value={kind}
                  onChange={(e) => {
                    if (isBulkKind(e.target.value)) setKind(e.target.value);
                  }}
                >
                  {BULK_KINDS.map((k) => (
                    <NativeSelectOption key={k} value={k}>
                      {BULK_KIND_LABELS[k]}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  Required columns: {BULK_COLUMNS[kind].required.join(', ')}. Optional:{' '}
                  {BULK_COLUMNS[kind].optional.join(', ')}.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="import-file">CSV file</FieldLabel>
                <Input
                  id="import-file"
                  name="file"
                  type="file"
                  accept=".csv,text/csv"
                  required
                  aria-describedby="import-limit"
                />
                <FieldDescription id="import-limit">
                  Up to 20 MiB and 100,000 data rows.
                </FieldDescription>
              </Field>
              <Button type="submit" disabled={busy} className="justify-self-start">
                Check file
              </Button>
            </Form>
          </Section>
        </div>
        <Section title="Recent imports">
          {recent.length ? (
            <ul className="divide-y">
              {recent.map((j) => (
                <li key={j.id} className="py-2">
                  <Link className="block break-all text-link underline" to={`/imports?job=${j.id}`}>
                    {j.fileName}
                  </Link>
                  <span className="text-muted-foreground text-ui">
                    {j.checkOnly ? 'File check' : 'Import'} · {j.status}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">No files checked yet.</p>
          )}
        </Section>
      </Body>
    </>
  );
}
