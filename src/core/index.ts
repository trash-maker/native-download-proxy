import { parseDispositionFilename } from '../disposition';
import {
  METHODS,
  type AckMessage,
  type DownloadJob,
  type HttpMethod,
  type SwToPage,
  type WireBody,
} from '../protocol';

export type { HttpMethod } from '../protocol';
export { parseDispositionFilename } from '../disposition';

export type QueryValue = string | number | boolean | null | undefined;

export interface NativeDownloaderOptions {
  /** URL of the worker script, resolved against `document.baseURI`. Default `/download-sw.js`. */
  swUrl?: string;
  /** Worker scope, resolved against `document.baseURI`. Default `/__download/`. */
  scope?: string;
  /** Extra (cross-origin) API origins the worker may call. Same-origin is always allowed. */
  allowedOrigins?: string[];
  /** Called once per download; its headers are merged under the request's own headers. */
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Max time until the upstream response headers arrive. Default 30000. */
  startTimeoutMs?: number;
  /** What to do when service workers are unavailable. Default `'blob'`. */
  fallback?: 'blob' | 'none';
  /** Skip the worker and always use the blob fallback (for browsers where worker downloads fail). */
  forceFallback?: boolean;
}

export interface DownloadRequest {
  url: string;
  /** Default: GET without body, POST with body. */
  method?: HttpMethod | Lowercase<HttpMethod>;
  /** Arrays become repeated params; null/undefined are skipped. */
  query?: Record<string, QueryValue | QueryValue[]>;
  /** object → JSON | string | Blob | ArrayBuffer | ArrayBufferView | FormData | URLSearchParams */
  body?: unknown;
  headers?: Record<string, string>;
  /** Overrides the server's Content-Disposition filename. */
  filename?: string;
  /** Default `'same-origin'`. */
  credentials?: RequestCredentials;
}

export type NativeDownloadErrorCode =
  | 'UNSUPPORTED'
  | 'NOT_ALLOWED'
  | 'HTTP'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'REGISTRATION';

export class NativeDownloadError extends Error {
  readonly code: NativeDownloadErrorCode;
  /** HTTP status when available (0/undefined for network errors and timeouts). */
  readonly status?: number;
  readonly statusText?: string;
  readonly downloadId?: string;

  constructor(
    code: NativeDownloadErrorCode,
    message: string,
    init: { status?: number; statusText?: string; downloadId?: string; cause?: unknown } = {},
  ) {
    super(message);
    if (init.cause !== undefined) (this as { cause?: unknown }).cause = init.cause;
    this.name = 'NativeDownloadError';
    this.code = code;
    this.status = init.status;
    this.statusText = init.statusText;
    this.downloadId = init.downloadId;
  }
}

export interface NativeDownloader {
  /** Service workers usable in this context (secure context, API present). */
  readonly isSupported: boolean;
  /** Registers the worker and waits until it is activated. Idempotent; retries after failure. */
  register(): Promise<void>;
  /** Resolves when the download has STARTED (response headers received), not when it completes. */
  download(req: DownloadRequest): Promise<void>;
}

/** A request after validation and serialization, ready to be sent to the worker or to fetch. */
export interface PreparedRequest {
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body: WireBody;
  filename?: string;
  credentials: RequestCredentials;
}

const IFRAME_TTL_MS = 60_000;
const REVOKE_MS = 30_000;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests and adapters)
// ---------------------------------------------------------------------------

/** Uppercases and validates the method; infers GET/POST from the presence of a body. */
export function normalizeMethod(method: string | undefined, hasBody: boolean): HttpMethod {
  const m = (method ?? (hasBody ? 'POST' : 'GET')).toUpperCase();
  if (!METHODS.includes(m as HttpMethod)) {
    throw new NativeDownloadError('UNSUPPORTED', `Unsupported HTTP method: ${m}`);
  }
  if (m === 'GET' && hasBody) {
    throw new NativeDownloadError('UNSUPPORTED', 'GET requests cannot have a body; use `query`');
  }
  return m as HttpMethod;
}

/** Resolves `url` against `base` and appends `query` (arrays repeat, null/undefined skipped). */
export function buildUrl(
  url: string,
  query: DownloadRequest['query'] | undefined,
  base: string,
): string {
  const u = new URL(url, base);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      for (const v of Array.isArray(value) ? value : [value]) {
        if (v !== null && v !== undefined) u.searchParams.append(key, String(v));
      }
    }
  }
  return u.href;
}

function isPlainBodyless(body: unknown): boolean {
  return body === undefined || body === null;
}

/**
 * Converts `body` to something structured-cloneable and fixes `headers` (a
 * Headers instance, mutated) accordingly.
 */
export async function serializeBody(body: unknown, headers: Headers): Promise<WireBody> {
  if (isPlainBodyless(body)) return null;
  if (typeof body === 'string') return body;
  if (body instanceof Blob) return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    return new Blob([
      new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength).slice(),
    ]);
  }
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const isParams = typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams;
  if (isForm || isParams) {
    // Neither is structured-cloneable: let Response encode it (keeps the multipart boundary).
    const encoded = new Response(body as BodyInit);
    const type = encoded.headers.get('Content-Type');
    // A user-supplied multipart type has no (or the wrong) boundary: always replace it.
    if (type && (isForm || !headers.has('Content-Type'))) headers.set('Content-Type', type);
    return encoded.arrayBuffer();
  }
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    throw new NativeDownloadError('UNSUPPORTED', 'ReadableStream bodies are not supported');
  }
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return JSON.stringify(body);
}

/** Validates and serializes a request (method, URL, headers, body). */
export async function prepareRequest(
  req: DownloadRequest,
  options: Pick<NativeDownloaderOptions, 'getHeaders'>,
  base: string,
): Promise<PreparedRequest> {
  if (!req || typeof req.url !== 'string' || !req.url) {
    throw new NativeDownloadError('UNSUPPORTED', 'A download request needs a `url`');
  }
  const method = normalizeMethod(req.method, !isPlainBodyless(req.body));
  const url = buildUrl(req.url, req.query, base);
  const headers = new Headers();
  const extra = options.getHeaders ? await options.getHeaders() : undefined;
  for (const src of [extra, req.headers]) {
    if (src) for (const [k, v] of Object.entries(src)) if (v != null) headers.set(k, String(v));
  }
  const body = await serializeBody(req.body, headers);
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return {
    url,
    method,
    headers: out,
    body,
    filename: req.filename || undefined,
    credentials: req.credentials ?? 'same-origin',
  };
}

/** Maps an unknown failure to a NativeDownloadError. */
export function toNativeDownloadError(err: unknown, fallback: NativeDownloadErrorCode = 'NETWORK'): NativeDownloadError {
  if (err instanceof NativeDownloadError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new NativeDownloadError(fallback, message || 'Download failed', { cause: err });
}

// ---------------------------------------------------------------------------
// Page-side message routing (installed lazily, once)
// ---------------------------------------------------------------------------

interface Pending {
  resolve: () => void;
  reject: (e: NativeDownloadError) => void;
}

const pending = new Map<string, Pending>();
let listening = false;

function onSwMessage(event: MessageEvent): void {
  const msg = event.data as SwToPage | undefined;
  if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string') return;
  const p = pending.get(msg.id);
  if (!p) return;
  if (msg.type === 'NDL_STARTED') {
    pending.delete(msg.id);
    p.resolve();
  } else if (msg.type === 'NDL_ERROR') {
    pending.delete(msg.id);
    p.reject(
      new NativeDownloadError(msg.code, msg.message, {
        status: msg.status,
        statusText: msg.statusText,
        downloadId: msg.id,
      }),
    );
  }
}

function listen(container: ServiceWorkerContainer): void {
  if (listening) return;
  listening = true;
  container.addEventListener('message', onSwMessage);
  // Messages from workers are queued until startMessages() (implicit only for onmessage).
  container.startMessages();
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function swSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    !!navigator.serviceWorker &&
    window.isSecureContext === true &&
    typeof MessageChannel !== 'undefined' &&
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  );
}

function waitActivated(reg: ServiceWorkerRegistration): Promise<ServiceWorker> {
  const worker = reg.installing ?? reg.waiting ?? reg.active;
  if (!worker) return Promise.reject(new Error('No service worker in registration'));
  if (worker.state === 'activated') return Promise.resolve(worker);
  return new Promise((resolve, reject) => {
    const onChange = (): void => {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onChange);
        resolve(worker);
      } else if (worker.state === 'redundant') {
        worker.removeEventListener('statechange', onChange);
        reject(new Error('Service worker became redundant'));
      }
    };
    worker.addEventListener('statechange', onChange);
    onChange();
  });
}

function postJob(worker: ServiceWorker, job: DownloadJob, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new NativeDownloadError('TIMEOUT', 'Service worker did not acknowledge the job', { status: 0, downloadId: job.id }));
    }, timeoutMs);
    channel.port1.onmessage = (event: MessageEvent<SwToPage>) => {
      const msg = event.data;
      if (!msg || msg.type !== 'NDL_ACK') {
        // STARTED/ERROR may come over the port when clients.get() is unavailable.
        onSwMessage(event);
        return;
      }
      clearTimeout(timer);
      const ack = msg as AckMessage;
      if (ack.ok) resolve();
      else
        reject(
          new NativeDownloadError(ack.code === 'NOT_ALLOWED' ? 'NOT_ALLOWED' : 'UNSUPPORTED', ack.error ?? 'Job rejected', {
            downloadId: job.id,
          }),
        );
    };
    worker.postMessage({ type: 'NDL_JOB', job }, [channel.port2]);
  });
}

/** Downloads via fetch + Blob + `<a download>`. Buffers in memory: fallback only. */
export async function blobDownload(req: PreparedRequest, timeoutMs: number): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' ? undefined : req.body ?? undefined,
      credentials: req.credentials,
      signal: abort.signal,
    });
  } catch (err) {
    throw abort.signal.aborted
      ? new NativeDownloadError('TIMEOUT', `No response within ${timeoutMs} ms`, { status: 0 })
      : new NativeDownloadError('NETWORK', (err as Error)?.message || 'Network error', { status: 0, cause: err });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new NativeDownloadError('HTTP', `HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''}`, {
      status: res.status,
      statusText: res.statusText,
    });
  }
  const blob = await res.blob();
  const name = req.filename || parseDispositionFilename(res.headers.get('Content-Disposition')) || 'download';
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), REVOKE_MS);
}

export function createNativeDownloader(options: NativeDownloaderOptions = {}): NativeDownloader {
  const swUrl = options.swUrl ?? '/download-sw.js';
  const scope = options.scope ?? '/__download/';
  const startTimeoutMs = options.startTimeoutMs ?? 30_000;
  const fallback = options.fallback ?? 'blob';
  let registration: Promise<ServiceWorkerRegistration> | null = null;

  const ensure = (): Promise<ServiceWorkerRegistration> => {
    if (!swSupported()) {
      return Promise.reject(new NativeDownloadError('UNSUPPORTED', 'Service workers are not available'));
    }
    registration ??= (async () => {
      const container = navigator.serviceWorker;
      listen(container);
      const base = document.baseURI;
      const script = new URL(swUrl, base);
      for (const origin of options.allowedOrigins ?? []) {
        script.searchParams.append('allow', new URL(origin, base).origin);
      }
      const reg = await container.register(script.href, {
        scope: new URL(scope, base).href,
        updateViaCache: 'none',
      });
      await waitActivated(reg);
      return reg;
    })().catch((err: unknown) => {
      registration = null; // allow retry
      throw err instanceof NativeDownloadError
        ? err
        : new NativeDownloadError('REGISTRATION', `Service worker registration failed: ${(err as Error)?.message ?? err}`, { cause: err });
    });
    return registration;
  };

  const viaWorker = async (reg: ServiceWorkerRegistration, req: PreparedRequest): Promise<void> => {
    const worker = reg.active ?? (await waitActivated(reg));
    const id = crypto.randomUUID();
    const job: DownloadJob = { id, ...req };
    const started = new Promise<void>((resolve, reject) => pending.set(id, { resolve, reject }));
    started.catch(() => undefined);
    try {
      await postJob(worker, job, startTimeoutMs);
    } catch (err) {
      pending.delete(id);
      throw err;
    }

    const iframe = document.createElement('iframe');
    iframe.hidden = true;
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.display = 'none';
    iframe.src = new URL(encodeURIComponent(id), reg.scope).href;
    document.body.appendChild(iframe);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        pending.delete(id);
        worker.postMessage({ type: 'NDL_CANCEL', id });
        reject(new NativeDownloadError('TIMEOUT', `Download did not start within ${startTimeoutMs} ms`, { status: 0, downloadId: id }));
      }, startTimeoutMs);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
      setTimeout(() => iframe.remove(), IFRAME_TTL_MS);
    }
  };

  return {
    get isSupported() {
      return swSupported();
    },
    register() {
      return ensure().then(() => undefined);
    },
    async download(req) {
      const prepared = await prepareRequest(req, options, typeof location !== 'undefined' ? location.href : 'http://localhost/');
      if (options.forceFallback) return blobDownload(prepared, startTimeoutMs);
      let reg: ServiceWorkerRegistration;
      try {
        reg = await ensure();
      } catch (err) {
        const e = toNativeDownloadError(err, 'REGISTRATION');
        if (fallback === 'blob' && (e.code === 'UNSUPPORTED' || e.code === 'REGISTRATION') && typeof document !== 'undefined') {
          return blobDownload(prepared, startTimeoutMs);
        }
        throw e;
      }
      return viaWorker(reg, prepared);
    },
  };
}
