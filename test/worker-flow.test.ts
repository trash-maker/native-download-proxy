/**
 * Page-side flow against a fake ServiceWorkerContainer: registration,
 * job ack over MessageChannel, iframe navigation, STARTED/ERROR routing,
 * timeout + cancel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadJob, SwToPage } from '../src/protocol';

type Behaviour = (job: DownloadJob, reply: (m: SwToPage) => void, ack: (m: Partial<SwToPage>) => void) => void;

function setup(behaviour: Behaviour, opts: { state?: ServiceWorkerState; failRegister?: number } = {}) {
  const containerTarget = new EventTarget();
  const messages: unknown[] = [];
  let failures = opts.failRegister ?? 0;

  const worker = Object.assign(new EventTarget(), {
    state: opts.state ?? 'activated',
    postMessage(data: { type: string; job?: DownloadJob }, transfer?: MessagePort[]) {
      messages.push(data);
      if (data.type !== 'NDL_JOB') return;
      const port = transfer![0]!;
      const job = data.job!;
      behaviour(
        job,
        (m) => containerTarget.dispatchEvent(new MessageEvent('message', { data: m })),
        (m) => port.postMessage({ type: 'NDL_ACK', id: job.id, ...m }),
      );
    },
  });
  const registration = {
    scope: 'https://app.test/__download/',
    installing: null as unknown,
    waiting: null,
    active: worker,
  };
  const container = {
    register: vi.fn(async (url: string, options: RegistrationOptions) => {
      if (failures-- > 0) throw new Error('nope');
      void url;
      void options;
      return registration;
    }),
    addEventListener: vi.fn((t: string, l: EventListener) => containerTarget.addEventListener(t, l)),
    startMessages: vi.fn(),
  };
  vi.stubGlobal('navigator', { serviceWorker: container });
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  return { container, worker, messages, registration };
}

let core: typeof import('../src/core');
beforeEach(async () => {
  vi.resetModules(); // fresh module-level listener state per test
  core = await import('../src/core');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const iframes = () => [...document.querySelectorAll('iframe')] as HTMLIFrameElement[];

describe('service worker flow', () => {
  it('registers once with allow params and resolves on STARTED', async () => {
    const env = setup((job, reply, ack) => {
      ack({ ok: true });
      setTimeout(() => reply({ type: 'NDL_STARTED', id: job.id, status: 200 }), 5);
    });
    const d = core.createNativeDownloader({ allowedOrigins: ['https://api.test/v1', 'https://cdn.test'] });
    expect(d.isSupported).toBe(true);
    await Promise.all([d.register(), d.register()]);
    await d.download({ url: '/api/f', method: 'patch', body: { a: 1 }, headers: { Authorization: 'Bearer t' }, filename: 'f.csv' });

    expect(env.container.register).toHaveBeenCalledTimes(1);
    const [script, regOpts] = env.container.register.mock.calls[0]!;
    expect(script).toMatch(/\/download-sw\.js\?allow=https%3A%2F%2Fapi\.test&allow=https%3A%2F%2Fcdn\.test$/);
    expect(regOpts.scope).toMatch(/\/__download\/$/);
    expect(env.container.addEventListener).toHaveBeenCalledTimes(1);
    expect(env.container.startMessages).toHaveBeenCalledTimes(1);

    const job = (env.messages[0] as { job: DownloadJob }).job;
    expect(job.method).toBe('PATCH');
    expect(job.headers).toMatchObject({ authorization: 'Bearer t', 'content-type': 'application/json' });
    expect(job.body).toBe('{"a":1}');
    expect(job.filename).toBe('f.csv');
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(iframes()).toHaveLength(1);
    expect(iframes()[0]!.src).toBe(`https://app.test/__download/${job.id}`);
  });

  it('rejects with the HTTP status on ERROR', async () => {
    setup((job, reply, ack) => {
      ack({ ok: true });
      setTimeout(() => reply({ type: 'NDL_ERROR', id: job.id, status: 401, statusText: 'Unauthorized', message: 'HTTP 401 Unauthorized', code: 'HTTP' }));
    });
    const err = await core.createNativeDownloader().download({ url: '/x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(core.NativeDownloadError);
    expect(err).toMatchObject({ code: 'HTTP', status: 401, statusText: 'Unauthorized' });
  });

  it('rejects NOT_ALLOWED when the worker refuses the origin', async () => {
    setup((_job, _reply, ack) => ack({ ok: false, code: 'NOT_ALLOWED', error: 'Origin not allowed' }));
    await expect(core.createNativeDownloader().download({ url: 'https://evil.test/x' })).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    expect(iframes()).toHaveLength(0);
  });

  it('times out, sends NDL_CANCEL, removes the iframe after 60 s', async () => {
    const env = setup((_job, _reply, ack) => ack({ ok: true }));
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const p = core.createNativeDownloader({ startTimeoutMs: 30 }).download({ url: '/x' });
    await expect(p).rejects.toMatchObject({ code: 'TIMEOUT', status: 0 });
    expect(env.messages.at(-1)).toMatchObject({ type: 'NDL_CANCEL' });
    expect(iframes()).toHaveLength(1);
    const removal = timers.mock.calls.find(([, ms]) => ms === 60_000);
    expect(removal).toBeDefined();
    (removal![0] as () => void)();
    expect(iframes()).toHaveLength(0);
  });

  it('retries registration after a failure', async () => {
    const env = setup((job, reply, ack) => {
      ack({ ok: true });
      reply({ type: 'NDL_STARTED', id: job.id, status: 200 });
    }, { failRegister: 1 });
    const d = core.createNativeDownloader({ fallback: 'none' });
    await expect(d.register()).rejects.toMatchObject({ code: 'REGISTRATION' });
    await expect(d.register()).resolves.toBeUndefined();
    expect(env.container.register).toHaveBeenCalledTimes(2);
  });

  it('waits for activation and rejects when the worker becomes redundant', async () => {
    const env = setup(() => undefined, { state: 'installing' });
    env.registration.installing = env.worker;
    const d = core.createNativeDownloader({ fallback: 'none' });
    const p = d.register();
    (env.worker as { state: string }).state = 'redundant';
    env.worker.dispatchEvent(new Event('statechange'));
    await expect(p).rejects.toMatchObject({ code: 'REGISTRATION', message: expect.stringMatching(/redundant/) });

    const env2 = setup(() => undefined, { state: 'installing' });
    env2.registration.installing = env2.worker;
    const p2 = core.createNativeDownloader().register();
    (env2.worker as { state: string }).state = 'activated';
    env2.worker.dispatchEvent(new Event('statechange'));
    await expect(p2).resolves.toBeUndefined();
  });

  it('forceFallback skips the worker', async () => {
    const env = setup(() => undefined);
    const fetchMock = vi.fn(async () => new Response('d'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await core.createNativeDownloader({ forceFallback: true }).download({ url: '/x' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(env.container.register).not.toHaveBeenCalled();
  });

  it('does not touch window/navigator at import time', async () => {
    vi.resetModules();
    // Frameworks are evaluated first: only this library's own import-time code is checked.
    await Promise.all([import('@angular/core'), import('@angular/common'), import('@angular/common/http'), import('rxjs'), import('react')]);
    const nav = vi.fn();
    vi.stubGlobal('navigator', new Proxy({}, { get: (...a) => { nav(a[1]); return undefined; } }));
    await import('../src/core');
    await import('../src/angular');
    await import('../src/react');
    expect(nav.mock.calls).toEqual([]);
  });
});
