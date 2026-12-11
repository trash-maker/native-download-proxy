import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from '@playwright/test';

const API = 'http://localhost:4311';
const BLOCKED = 'http://localhost:4312';

interface RunResult {
  ok: boolean;
  ms?: number;
  name?: string;
  code?: string;
  status?: number;
  message?: string;
}

async function open(page: Page, query = ''): Promise<void> {
  await page.goto(`/${query}`);
  await expect.poll(() => page.evaluate(() => (window as unknown as { ready: Promise<string> }).ready)).toBe('ready');
}

function run(page: Page, req: Record<string, unknown>): Promise<RunResult> {
  return page.evaluate((r) => (window as unknown as { run: (r: unknown) => Promise<RunResult> }).run(r), req);
}

/** Starts a download, asserts the promise resolved and returns the browser download. */
async function download(page: Page, req: Record<string, unknown>): Promise<{ result: RunResult; dl: Download }> {
  const [dl, result] = await Promise.all([page.waitForEvent('download'), run(page, req)]);
  expect(result).toMatchObject({ ok: true });
  return { result, dl };
}

async function content(dl: Download): Promise<string> {
  const path = await dl.path();
  expect(path).toBeTruthy();
  return readFile(path!, 'utf8');
}

async function echo(dl: Download) {
  return JSON.parse(await content(dl)) as {
    method: string;
    query: [string, string][];
    contentType: string | null;
    authorization: string;
    body: string;
  };
}

/** Asserts no download event fires within `ms`. */
async function noDownload(page: Page, ms = 1500): Promise<void> {
  const got = await page.waitForEvent('download', { timeout: ms }).then(() => true, () => false);
  expect(got).toBe(false);
}

test.describe('service worker path', () => {
  test.beforeEach(async ({ page }) => open(page));

  test('GET with query', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/echo', query: { a: 1, tags: ['x', 'y'], skip: null } });
    expect(dl.suggestedFilename()).toBe('echo.json');
    const e = await echo(dl);
    expect(e.method).toBe('GET');
    expect(e.query).toEqual([['a', '1'], ['tags', 'x'], ['tags', 'y']]);
    expect(e.authorization).toBe('Bearer test-token');
  });

  test('POST JSON (method inferred)', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/echo', body: { report: 'q3', n: [1, 2] } });
    const e = await echo(dl);
    expect(e.method).toBe('POST');
    expect(e.contentType).toBe('application/json');
    expect(JSON.parse(e.body)).toEqual({ report: 'q3', n: [1, 2] });
  });

  for (const method of ['put', 'patch', 'delete'] as const) {
    test(`${method.toUpperCase()} (lowercase input normalized)`, async ({ page }) => {
      const body = method === 'delete' ? undefined : 'plain body';
      const { dl } = await download(page, { url: '/api/echo', method, body });
      const e = await echo(dl);
      expect(e.method).toBe(method.toUpperCase());
      if (body) expect(e.body).toBe(body);
    });
  }

  test('multipart FormData keeps its boundary', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/echo', formData: { field: 'value' } });
    const e = await echo(dl);
    const boundary = /boundary=(.+)$/.exec(e.contentType ?? '')?.[1];
    expect(boundary).toBeTruthy();
    expect(e.body).toContain(`--${boundary}`);
    expect(e.body).toContain('name="field"');
    expect(e.body).toContain('file-contents');
  });

  test('401 rejects with status 401 and no download', async ({ page }) => {
    await page.evaluate(() => ((window as unknown as { token: string }).token = 'wrong'));
    const res = await run(page, { url: '/api/echo' });
    expect(res).toMatchObject({ ok: false, name: 'NativeDownloadError', code: 'HTTP', status: 401 });
    await noDownload(page, 500);
  });

  test('500 rejects with status 500', async ({ page }) => {
    expect(await run(page, { url: '/api/error500' })).toMatchObject({ ok: false, code: 'HTTP', status: 500 });
  });

  test('network error rejects with NETWORK / status 0', async ({ page }) => {
    expect(await run(page, { url: '/api/network-error' })).toMatchObject({ ok: false, code: 'NETWORK', status: 0 });
  });

  test('cross-origin allowed (CORS preflight, exposed Content-Disposition)', async ({ page }) => {
    const { dl } = await download(page, { url: `${API}/api/echo`, method: 'PATCH', body: { x: 1 } });
    expect(dl.suggestedFilename()).toBe('echo.json');
    const e = await echo(dl);
    expect(e.method).toBe('PATCH');
    expect(e.authorization).toBe('Bearer test-token');
  });

  test('cross-origin not in the allowlist is refused by the worker', async ({ page }) => {
    expect(await run(page, { url: `${BLOCKED}/api/echo` })).toMatchObject({ ok: false, code: 'NOT_ALLOWED' });
    await noDownload(page, 500);
  });

  test('inline is rewritten to attachment', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/inline' });
    expect(dl.suggestedFilename()).toBe('inline-report.txt');
    expect(await content(dl)).toBe('inline body');
  });

  test('no Content-Disposition → "download"', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/noname' });
    expect(dl.suggestedFilename()).toBe('download');
  });

  test('explicit non-ASCII filename', async ({ page }) => {
    const filename = 'Résumé – 2026 €.json';
    const { dl } = await download(page, { url: '/api/echo', filename });
    expect(dl.suggestedFilename()).toBe(filename);
  });

  test('gzip response downloads completely (no compressed Content-Length)', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/gzip' });
    expect(await dl.failure()).toBeNull();
    expect(await content(dl)).toBe('gzip-line\n'.repeat(5000));
  });

  test('promise resolves at start: the body is streamed, not buffered', async ({ page, request }) => {
    const { dl } = await download(page, { url: '/api/trickle' });
    // The server has only sent the first chunk; the download already started.
    await request.get('http://localhost:4310/trickle-release');
    const text = await content(dl);
    expect(text.startsWith('first-chunk')).toBe(true);
    expect(text.endsWith('last-chunk\n')).toBe(true);
  });

  test('jobs are one-shot: re-navigating to a used job URL downloads nothing', async ({ page }) => {
    const { dl } = await download(page, { url: '/api/echo' });
    await dl.path();
    // Navigations (not fetches) are routed by scope: replay the same job URL in a new iframe.
    await page.evaluate(() => {
      const used = document.querySelector('iframe')!.src;
      const again = document.createElement('iframe');
      again.src = used;
      document.body.appendChild(again);
    });
    await noDownload(page, 1500);
  });
});

test.describe('timeouts', () => {
  test('rejects TIMEOUT and cancels the upstream request', async ({ page }) => {
    await open(page, '?timeout=500');
    const res = await run(page, { url: '/api/slow', query: { ms: 2500 } });
    expect(res).toMatchObject({ ok: false, code: 'TIMEOUT' });
    await noDownload(page, 3500);
  });
});

test.describe('coexistence', () => {
  test('works alongside a root-scope service worker', async ({ page }) => {
    await open(page, '?rootsw=1');
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/root-sw\.js$/);
    const { dl } = await download(page, { url: '/api/echo', method: 'POST', body: { a: 1 } });
    expect((await echo(dl)).method).toBe('POST');
    await page.evaluate(async () => {
      for (const r of await navigator.serviceWorker.getRegistrations()) if (r.scope.endsWith(':4310/')) await r.unregister();
    });
  });
});

test.describe('blob fallback (no service worker)', () => {
  test('downloads through fetch + <a download>', async ({ page }) => {
    await open(page, '?nosw=1');
    expect(await page.evaluate(() => (window as unknown as { ndl: { isSupported: boolean } }).ndl.isSupported)).toBe(false);
    const { dl } = await download(page, { url: '/api/echo', method: 'PATCH', body: { a: 1 }, filename: 'Fallback é.json' });
    expect(dl.suggestedFilename()).toBe('Fallback é.json');
    expect((await echo(dl)).method).toBe('PATCH');
  });

  test('fallback maps 401', async ({ page }) => {
    await open(page, '?nosw=1');
    await page.evaluate(() => ((window as unknown as { token: string }).token = ''));
    expect(await run(page, { url: '/api/echo' })).toMatchObject({ ok: false, code: 'HTTP', status: 401 });
  });
});
