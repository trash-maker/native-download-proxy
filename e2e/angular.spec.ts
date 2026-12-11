/**
 * Acceptance: a real Angular app (HttpClient + withInterceptors([auth, nativeDownloadInterceptor]))
 * with @angular/service-worker controlling "/".
 */
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

type Outcome = { ok: boolean; status: number; body?: unknown; name?: string };
const call = (page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as Record<string, (...x: unknown[]) => Promise<Outcome>>)[f as string]!(...(a as unknown[])), [fn, args] as const);

test.beforeEach(async ({ page }) => {
  await page.goto('/angular.html');
  await expect.poll(() => page.evaluate(() => (window as unknown as { ngReady?: Promise<string> }).ngReady), { timeout: 15_000 }).toBe('ready');
});

test.afterEach(async ({ page }) => {
  await page.evaluate(async () => {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  });
});

test('ngsw controls the page; the download worker owns its narrow scope', async ({ page }) => {
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/ngsw-worker\.js$/);
  const scopes = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope).sort());
  expect(scopes).toEqual(['http://localhost:4310/', 'http://localhost:4310/__download/']);
});

test('http.patch with nativeDownload(): 401 → refresh → retry → native download with the auth header', async ({ page }) => {
  const [dl, res] = await Promise.all([page.waitForEvent('download'), call(page, 'ngPatch', { range: 'q3' }, 'q3.json')]);
  expect(res).toEqual({ ok: true, status: 200, body: null });
  expect(dl.suggestedFilename()).toBe('q3.json');
  const echo = JSON.parse(await readFile((await dl.path())!, 'utf8'));
  expect(echo).toMatchObject({ method: 'PATCH', authorization: 'Bearer test-token', contentType: 'application/json', query: [['v', '1']] });
  expect(JSON.parse(echo.body)).toEqual({ range: 'q3' });
  expect(await page.evaluate(() => (window as unknown as { ngState: { refreshes: number } }).ngState.refreshes)).toBe(1);
});

test('errors surface as HttpErrorResponse with the real status', async ({ page }) => {
  await page.evaluate(() => ((window as unknown as { ngState: { token: string; refreshes: number } }).ngState.refreshes = 1));
  expect(await call(page, 'ngGet', '/api/echo')).toEqual({ ok: false, status: 401, name: 'HttpErrorResponse' });
  await page.evaluate(() => ((window as unknown as { ngState: { token: string } }).ngState.token = 'test-token'));
  expect(await call(page, 'ngGet', '/api/error500')).toEqual({ ok: false, status: 500, name: 'HttpErrorResponse' });
});

test('unmarked requests still go through HttpClient normally', async ({ page }) => {
  await page.evaluate(() => ((window as unknown as { ngState: { token: string } }).ngState.token = 'test-token'));
  const res = await call(page, 'ngPlain');
  expect(res.ok).toBe(true);
  expect((res.body as { method: string }).method).toBe('GET');
});
