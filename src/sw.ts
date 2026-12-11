/// <reference lib="webworker" />
/**
 * native-download-proxy service worker.
 *
 * Registered with a narrow scope (default `/__download/`). The page registers a
 * one-shot job over postMessage, then navigates a hidden iframe to
 * `<scope><id>`. This worker intercepts that navigation, performs the real
 * request (custom method, headers, body) and streams the upstream body back
 * with `Content-Disposition: attachment`, which makes the browser start a
 * native, streamed download.
 *
 * Security: jobs live in memory only (never IndexedDB/Cache), expire after
 * 30 s, are deleted on first use, and their URL origin must be same-origin or
 * listed in the `allow` query params of this script's URL. Headers are never
 * logged.
 */
import { toAttachmentDisposition } from './disposition';
import {
  METHODS,
  type AckMessage,
  type DownloadJob,
  type ErrorMessage,
  type PageToSw,
  type StartedMessage,
} from './protocol';

declare const self: ServiceWorkerGlobalScope;

const TTL_MS = 30_000;

interface Entry {
  job: DownloadJob;
  expires: number;
  clientId: string | null;
  port: MessagePort | undefined;
}

const jobs = new Map<string, Entry>();
/** Upstream fetches waiting for response headers, so a page timeout can abort them. */
const inflight = new Map<string, AbortController>();

const allowed = new Set<string>([self.location.origin]);
for (const raw of new URL(self.location.href).searchParams.getAll('allow')) {
  try {
    allowed.add(new URL(raw).origin);
  } catch {
    /* ignore malformed entries */
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function purge(now: number): void {
  for (const [id, entry] of jobs) if (entry.expires <= now) jobs.delete(id);
}

function validate(job: unknown): string | null {
  if (!job || typeof job !== 'object') return 'Invalid job';
  const j = job as Partial<DownloadJob>;
  if (typeof j.id !== 'string' || !/^[\w-]{8,128}$/.test(j.id)) return 'Invalid job id';
  if (typeof j.url !== 'string') return 'Invalid URL';
  if (!METHODS.includes(j.method as never)) return 'Invalid method';
  if (!j.headers || typeof j.headers !== 'object') return 'Invalid headers';
  for (const v of Object.values(j.headers)) if (typeof v !== 'string') return 'Invalid headers';
  const b = j.body;
  if (b != null && typeof b !== 'string' && !(b instanceof ArrayBuffer) && !(b instanceof Blob)) {
    return 'Invalid body';
  }
  if (b != null && j.method === 'GET') return 'GET requests cannot have a body';
  if (j.filename != null && typeof j.filename !== 'string') return 'Invalid filename';
  return null;
}

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const data = event.data as PageToSw | undefined;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'NDL_CANCEL') {
    jobs.delete(data.id);
    inflight.get(data.id)?.abort();
    return;
  }
  if (data.type !== 'NDL_JOB') return;

  const now = Date.now();
  purge(now);
  const port = event.ports[0];
  const job = data.job;
  const id = job && typeof job.id === 'string' ? job.id : '';
  const ack = (msg: Omit<AckMessage, 'type' | 'id'>): void => {
    port?.postMessage({ type: 'NDL_ACK', id, ...msg } satisfies AckMessage);
  };

  const invalid = validate(job);
  if (invalid) return ack({ ok: false, error: invalid, code: 'INVALID' });

  let origin: string;
  try {
    const url = new URL(job.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error();
    origin = url.origin;
  } catch {
    return ack({ ok: false, error: 'Invalid URL', code: 'INVALID' });
  }
  if (!allowed.has(origin)) {
    return ack({ ok: false, error: `Origin not allowed: ${origin}`, code: 'NOT_ALLOWED' });
  }

  const source = event.source as Client | null;
  jobs.set(job.id, {
    job,
    expires: now + TTL_MS,
    clientId: source && 'id' in source ? source.id : null,
    port,
  });
  ack({ ok: true });
});

async function notify(entry: Entry, msg: StartedMessage | ErrorMessage): Promise<void> {
  const client = entry.clientId ? await self.clients.get(entry.clientId) : undefined;
  if (client) client.postMessage(msg);
  else entry.port?.postMessage(msg);
}

self.addEventListener('fetch', (event: FetchEvent) => {
  const scope = self.registration.scope;
  if (!event.request.url.startsWith(scope)) return;
  event.respondWith(handle(event.request.url.slice(scope.length), event));
});

async function handle(path: string, event: FetchEvent): Promise<Response> {
  const id = decodeURIComponent(path.split(/[?#/]/)[0] ?? '');
  const entry = jobs.get(id);
  jobs.delete(id); // one-shot
  if (!entry || entry.expires <= Date.now()) return new Response(null, { status: 204 });

  const { job } = entry;
  const abort = new AbortController();
  inflight.set(id, abort);
  let upstream: Response;
  try {
    upstream = await fetch(job.url, {
      method: job.method,
      headers: job.headers,
      body: job.method === 'GET' ? undefined : job.body ?? undefined,
      credentials: job.credentials,
      mode: 'cors',
      cache: 'no-store',
      redirect: 'follow',
      signal: abort.signal,
    });
  } catch (err) {
    const message = abort.signal.aborted ? 'Aborted' : (err as Error)?.message || 'Network error';
    event.waitUntil(
      notify(entry, { type: 'NDL_ERROR', id, status: 0, statusText: '', message, code: 'NETWORK' }),
    );
    return new Response(null, { status: 204 });
  } finally {
    inflight.delete(id);
  }

  if (!upstream.ok) {
    void upstream.body?.cancel().catch(() => undefined);
    event.waitUntil(
      notify(entry, {
        type: 'NDL_ERROR',
        id,
        status: upstream.status,
        statusText: upstream.statusText,
        message: `HTTP ${upstream.status}${upstream.statusText ? ' ' + upstream.statusText : ''}`,
        code: 'HTTP',
      }),
    );
    return new Response(null, { status: 204 });
  }

  const headers = new Headers({
    'Content-Disposition': toAttachmentDisposition(
      upstream.headers.get('Content-Disposition'),
      job.filename,
    ),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const type = upstream.headers.get('Content-Type');
  if (type) headers.set('Content-Type', type);
  // The body we stream is already decoded: a compressed Content-Length would be
  // wrong and break the download. Cross-origin lengths are not trustworthy either.
  const length = upstream.headers.get('Content-Length');
  if (length && upstream.type === 'basic' && !upstream.headers.has('Content-Encoding')) {
    headers.set('Content-Length', length);
  }

  event.waitUntil(notify(entry, { type: 'NDL_STARTED', id, status: upstream.status }));
  // Stream straight through: never await the body.
  return new Response(upstream.body, { status: 200, headers });
}
