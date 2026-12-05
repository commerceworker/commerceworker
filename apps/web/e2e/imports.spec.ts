import { expect, test } from '@playwright/test';
import { open } from './helpers';

test('checks a CSV, imports once and downloads the refusal report', async ({ page }, info) => {
  const email = `csv-${info.project.name}-${crypto.randomUUID()}@example.test`;
  await open(page, '/imports');
  await page.getByLabel('CSV file').setInputFiles({
    name: 'customers.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`name,email\nSample,${email}\nInvalid,invalid\n`),
  });
  await page.getByRole('button', { name: 'Check file' }).click();
  await expect(page.getByText('1 valid · 1 refused')).toBeVisible({ timeout: 45000 });
  const checkUrl = page.url();
  await page.getByRole('button', { name: 'Import valid rows' }).click();
  await expect(page.getByText('1 applied · 1 refused')).toBeVisible({ timeout: 45000 });
  const report = await page
    .getByRole('link', { name: 'Download refused rows' })
    .getAttribute('href');
  const response = await page.request.get(report!);
  expect(response.headers()['content-disposition']).toContain('attachment');
  expect(await response.text()).toMatch(/row,error\r?\n3,/);
  const importUrl = page.url();
  const replay = await page.request.post('/imports', {
    form: { intent: 'apply', id: new URL(checkUrl).searchParams.get('job')! },
    maxRedirects: 0,
  });
  expect(replay.status()).toBe(303);
  expect(new URL(replay.headers().location!, checkUrl).href).toBe(importUrl);
  await page.goto(checkUrl);
  await page.getByRole('link', { name: 'View import results' }).click();
  await expect(page).toHaveURL(importUrl);
});
