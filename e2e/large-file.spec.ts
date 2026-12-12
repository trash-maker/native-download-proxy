/**
 * Large-file streaming: page and service-worker JS heaps must stay roughly
 * flat while a large response is downloaded through the worker.
 *
 * Size: LARGE_FILE_MB (default 2048, i.e. 2 GB; lower it on small disks — see the README,
 * "Development", for the bash / PowerShell / cmd syntax). Chromium only: heap
 * usage is read over CDP.
 */
import { stat } from 'node:fs/promises';
import { expect, test, type Browser, type CDPSession } from '@playwright/test';

const MB = Number(process.env.LARGE_FILE_MB ?? 2048);
const MAX_GROWTH = 32 * 1024 * 1024; // 32 MB of heap growth, whatever the file size

/** Reads the JS heap of the download worker through a browser-level CDP session. */
async function workerHeap(browser: Browser): Promise<() => Promise<number>> {
  const cdp: CDPSession = await browser.newBrowserCDPSession();
  const { targetInfos } = (await cdp.send('Target.getTargets')) as {
    targetInfos: { targetId: string; type: string; url: string }[];
  };
  const target = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('/download-sw.js'));
  if (!target) throw new Error('download worker target not found');
  const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false })) as {
    sessionId: string;
  };
  let seq = 0;
  return () =>
    new Promise<number>((resolve, reject) => {
      const id = ++seq;
      const onMessage = (event: { sessionId: string; message: string }) => {
        if (event.sessionId !== sessionId) return;
        const msg = JSON.parse(event.message) as { id?: number; result?: { usedSize: number }; error?: unknown };
        if (msg.id !== id) return;
        cdp.off('Target.receivedMessageFromTarget', onMessage);
        if (msg.result) resolve(msg.result.usedSize);
        else reject(new Error(JSON.stringify(msg.error)));
      };
      cdp.on('Target.receivedMessageFromTarget', onMessage);
      void cdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method: 'Runtime.getHeapUsage' }),
      });
    });
}

test('large file streams with flat page and worker heaps', async ({ page, browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'heap usage is read over CDP (Chromium only)');
  test.setTimeout(Math.max(120_000, MB * 400));

  await page.goto('/');
  await expect.poll(() => page.evaluate(() => (window as unknown as { ready: Promise<string> }).ready)).toBe('ready');

  const pageCdp = await page.context().newCDPSession(page);
  const pageHeap = async () => ((await pageCdp.send('Runtime.getHeapUsage')) as { usedSize: number }).usedSize;
  const swHeap = await workerHeap(browser);

  await pageCdp.send('HeapProfiler.collectGarbage');
  const base = { page: await pageHeap(), sw: await swHeap() };
  const peak = { ...base };

  const t0 = Date.now();
  const [dl, result] = await Promise.all([
    page.waitForEvent('download'),
    page.evaluate((mb) => (window as unknown as { run: (r: unknown) => Promise<{ ok: boolean; ms: number }> }).run({ url: '/api/large', query: { mb } }), MB),
  ]);
  expect(result.ok).toBe(true);
  const startMs = Date.now() - t0;

  let done = false;
  const sampler = (async () => {
    while (!done) {
      peak.page = Math.max(peak.page, await pageHeap());
      peak.sw = Math.max(peak.sw, await swHeap());
      await new Promise((r) => setTimeout(r, 250));
    }
  })();
  const path = await dl.path();
  done = true;
  await sampler;

  expect((await stat(path!)).size).toBe(MB * 1024 * 1024);
  const growth = { page: peak.page - base.page, sw: peak.sw - base.sw };
  test.info().annotations.push({
    type: 'memory',
    description: `${MB} MB file; started after ${startMs} ms; heap growth page ${(growth.page / 1e6).toFixed(1)} MB, worker ${(growth.sw / 1e6).toFixed(1)} MB`,
  });
  console.log(test.info().annotations.at(-1)!.description);
  expect(growth.page).toBeLessThan(MAX_GROWTH);
  expect(growth.sw).toBeLessThan(MAX_GROWTH);
  await dl.delete();
});

test('start overhead over upstream TTFB is small', async ({ page }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => (window as unknown as { ready: Promise<string> }).ready)).toBe('ready');
  const samples: number[] = [];
  for (let i = 0; i < 8; i++) {
    const [dl, res] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(async () => {
        const t0 = performance.now();
        // Direct request: upstream TTFB baseline.
        const r = await fetch('/api/noname', { headers: { Authorization: 'Bearer test-token' } });
        const direct = performance.now() - t0;
        await r.text();
        const run = await (window as unknown as { run: (r: unknown) => Promise<{ ok: boolean; ms: number }> }).run({ url: '/api/noname' });
        return { direct, viaSw: run.ms };
      }),
    ]);
    await dl.delete();
    if (i > 0) samples.push(res.viaSw - res.direct); // skip warm-up
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)]!;
  console.log(`start overhead (median): ${median.toFixed(1)} ms`);
  test.info().annotations.push({ type: 'overhead', description: `${median.toFixed(1)} ms median` });
  // Budget is 50 ms locally; CI machines get headroom.
  expect(median).toBeLessThan(Number(process.env.OVERHEAD_BUDGET_MS ?? 150));
});
