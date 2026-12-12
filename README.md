# native-download-proxy

Native, streamed browser downloads for HTTP endpoints that need **custom headers**
(`Authorization: Bearer …`) and/or **non-GET methods** (POST, PUT, PATCH, DELETE), without
changing the backend.

- The file appears **immediately** in the browser's download manager and is **streamed to
  disk**. It is never buffered in JS memory: a 2 GB download moves the page and worker heaps by
  under 1 MB in the e2e suite.
- Framework-agnostic core with **zero runtime dependencies** (~2.9 kB min+gzip), plus first-class
  **Angular** (HttpClient interceptor) and **React** (hook) integrations.
- A tiny service worker (~1.7 kB min+gzip) on a **narrow scope** (`/__download/`), so it coexists
  with `@angular/service-worker`, Workbox or MSW at `/`.

```ts
const downloader = createNativeDownloader({ getHeaders: () => ({ Authorization: `Bearer ${token}` }) });
await downloader.download({ url: '/api/reports/export', method: 'POST', body: { year: 2026 } });
// resolved: the browser's download has started
```

## Contents

- [How it works](#how-it-works)
- [Install](#install)
- [Serving the worker](#serving-the-worker)
- [Core API](#core-api)
- [Angular](#angular)
- [React](#react)
- [Cross-origin APIs (CORS)](#cross-origin-apis-cors)
- [Security and threat model](#security-and-threat-model)
- [Browser support](#browser-support)
- [Limitations](#limitations)
- [Development](#development)

## How it works

```
page                                   download-sw.js (scope /__download/)        API
 │ postMessage NDL_JOB {id,url,method,     │                                        │
 │   headers,body,filename} + port ───────▶│ validate, origin allowlist, store      │
 │◀──────────────────────── NDL_ACK {ok} ──│ (memory only, TTL 30 s, one-shot)      │
 │ hidden <iframe src="/__download/<id>">  │                                        │
 │ ─────────── navigation ────────────────▶│ take + delete job, fetch() ───────────▶│
 │                                         │◀──────────────── response headers ─────│
 │◀──────────── NDL_STARTED / NDL_ERROR ───│ 2xx: Response(upstream.body,           │
 │ promise resolves / rejects              │      Content-Disposition: attachment)  │
 │                                         │ else: 204 (iframe does not navigate)   │
 ▼                       browser download manager ◀═══ streamed body ═══════════════│
```

See [DESIGN.md](./DESIGN.md) for the reasoning behind each choice.

## Install

```sh
npm i native-download-proxy
```

ESM only. Optional peer dependencies (install only what your framework already has):

| Peer | Supported | Tested in CI |
| --- | --- | --- |
| `@angular/core`, `@angular/common` | 17 – 22 | 17.0.0 and 22.x |
| `rxjs` | `^7.4.0` | 7.x |
| `react` | 18 – 19 | 18.3 and 19.x |

| Import                                 | Contents                                                  |
| -------------------------------------- | --------------------------------------------------------- |
| `native-download-proxy`                | `createNativeDownloader`, `NativeDownloadError`, types    |
| `native-download-proxy/angular`        | `provideNativeDownload`, `nativeDownload`, interceptor    |
| `native-download-proxy/react`          | `NativeDownloadProvider`, `useNativeDownload`             |
| `native-download-proxy/download-sw.js` | the worker script (serve it as a static file)             |

## Serving the worker

The worker must be served **from your origin**. By default the library registers
`/download-sw.js` with scope `/__download/`.

**Angular** (`angular.json` → `architect.build.options.assets`):

```json
{ "glob": "download-sw.js", "input": "node_modules/native-download-proxy/dist", "output": "/" }
```

**Vite / Create React App / anything with a `public/` folder:** copy it on install.

```json
{ "scripts": { "postinstall": "native-download-proxy public" } }
```

(`native-download-proxy <destDir>` copies `download-sw.js` into `<destDir>`.)

**Non-root `<base href>`** (app served under `/app/`): `swUrl` and `scope` are resolved against
`document.baseURI`, so relative values follow the base href. The scope must be inside the
worker script's directory (or the server must send `Service-Worker-Allowed`).

```ts
createNativeDownloader({ swUrl: 'download-sw.js', scope: '__download/' });
// with <base href="/app/"> → /app/download-sw.js, scope /app/__download/
```

Serve the worker with a JavaScript content type and without long-lived caching (the library
registers it with `updateViaCache: 'none'`).

## Core API

```ts
import { createNativeDownloader, NativeDownloadError } from 'native-download-proxy';

const downloader = createNativeDownloader({
  swUrl: '/download-sw.js',            // default
  scope: '/__download/',               // default
  allowedOrigins: ['https://api.example.com'], // cross-origin APIs; same-origin is always allowed
  getHeaders: async () => ({ Authorization: `Bearer ${await auth.token()}` }), // per download
  startTimeoutMs: 30_000,              // default: max time until response headers
  fallback: 'blob',                    // default: see "Fallback" below
  forceFallback: false,                // true: always use the blob fallback (e.g. a browser where worker downloads fail)
});

await downloader.register(); // optional: download() registers on demand. Idempotent, retries after failure.

try {
  await downloader.download({
    url: '/api/orders/export',          // relative URLs resolve against location.href
    method: 'patch',                     // normalized to PATCH; default GET without body, POST with body
    query: { status: ['open', 'late'], since: '2026-01-01', page: null }, // arrays repeat, null skipped
    body: { columns: ['id', 'total'] },  // object → JSON + Content-Type: application/json
    headers: { Accept: 'text/csv' },     // override getHeaders() (case-insensitive)
    filename: 'commandes été.csv',       // overrides the server's Content-Disposition
    credentials: 'include',              // default 'same-origin'
  });
} catch (e) {
  if (e instanceof NativeDownloadError && e.status === 401) await auth.refresh();
}
```

**Bodies:** plain objects/arrays/numbers → JSON (`Content-Type: application/json` unless already
set); `string`, `Blob`, `ArrayBuffer` as is; typed arrays / `DataView` → `Blob`; `FormData` and
`URLSearchParams` are encoded up front with their own Content-Type (multipart boundary kept).
`ReadableStream` bodies are rejected. A GET with a body rejects: use `query`.

**`NativeDownloadError`** has `code`, `status`, `statusText` and `downloadId`:

| `code`         | When                                                                 | `status`      |
| -------------- | -------------------------------------------------------------------- | ------------- |
| `HTTP`         | upstream answered non-2xx                                            | real status   |
| `NETWORK`      | DNS/connection/CORS failure                                          | `0`           |
| `TIMEOUT`      | no response headers within `startTimeoutMs` (upstream is aborted)    | `0`           |
| `NOT_ALLOWED`  | URL origin is not same-origin nor in `allowedOrigins`                | —             |
| `UNSUPPORTED`  | invalid request (GET+body, bad method) or no SW and `fallback: 'none'` | —           |
| `REGISTRATION` | the worker could not be registered/activated and `fallback: 'none'` | —             |

**The promise resolves when the download STARTS** (response headers received), not when it
completes. Progress, pause and cancel belong to the browser's download manager.

**Fallback.** When service workers are unavailable (insecure context, Firefox private windows,
disabled by policy) or registration fails, `fallback: 'blob'` (default) performs the same request
with `fetch`, buffers it into a `Blob` and clicks an `<a download>` (filename: `filename` →
`Content-Disposition` `filename*`/`filename` → `download`; the object URL is revoked after 30 s).
This path **does buffer in memory** and resolves only when the body is complete. Use
`fallback: 'none'` to get an `UNSUPPORTED`/`REGISTRATION` error instead. `downloader.isSupported`
tells you which path will be used.

**SSR.** Importing any entry point touches no `window`/`navigator`; `createNativeDownloader()` is
side-effect free and `isSupported` is `false` on the server.

## Angular

```ts
// app.config.ts
import { ApplicationConfig } from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { nativeDownloadInterceptor, provideNativeDownload } from 'native-download-proxy/angular';
import { authInterceptor } from './auth.interceptor';

export const appConfig: ApplicationConfig = {
  providers: [
    provideHttpClient(withInterceptors([authInterceptor, nativeDownloadInterceptor])), // LAST
    provideNativeDownload({ allowedOrigins: ['https://api.example.com'] }),
  ],
};
```

```ts
// reports.service.ts
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { nativeDownload } from 'native-download-proxy/angular';

@Injectable({ providedIn: 'root' })
export class ReportsService {
  private http = inject(HttpClient);

  exportCsv(year: number) {
    // GET: params become the query string
    return this.http.get<null>('/api/reports/export', { params: { year }, context: nativeDownload() });
  }
  exportFiltered(filter: ReportFilter) {
    // POST with a JSON body and an explicit filename
    return this.http.post<null>('/api/reports/export', filter, { context: nativeDownload({ filename: 'report.xlsx' }) });
  }
  regenerate(id: string, patch: Partial<Report>) {
    // PATCH: compose with an existing HttpContext
    return this.http.patch<null>(`/api/reports/${id}/pdf`, patch, { context: nativeDownload({}, myContext) });
  }
}

// component
this.reports.exportCsv(2026).subscribe({
  next: () => this.toast('Download started'),
  error: (e: HttpErrorResponse) => this.toast(`Failed (${e.status})`),
});
```

How it behaves:

- `provideNativeDownload(options?)` provides the downloader (`NATIVE_DOWNLOADER` token) and
  registers the worker with an app initializer **only in the browser**, without blocking bootstrap.
  No `getHeaders` is needed: headers come from your own interceptors.
- `nativeDownloadInterceptor` must be the **last** interceptor. Marked requests are **not forwarded**
  to `next`: they are converted (`urlWithParams`, method, every header value joined with `, `,
  `serializeBody()`, detected Content-Type, `withCredentials` → `credentials: 'include'`) and handed
  to the worker. Interceptors placed after it would never see them.
- On start it emits `HttpResponse<null>({ status: 200, body: null })`. On failure it throws an
  `HttpErrorResponse` with the **real status**, so an auth interceptor that does
  `401 → refresh → retry via next` works unchanged (covered by the e2e suite).
- **Interceptors that read or transform response bodies must skip marked requests** (the body is
  `null`); use `isNativeDownload(req)`:

  ```ts
  export const unwrapInterceptor: HttpInterceptorFn = (req, next) =>
    isNativeDownload(req) ? next(req) : next(req).pipe(map(unwrapEnvelope));
  ```

- The Observable completes at **start**, not completion. **Unsubscribing does not cancel** a started
  download; `retry()` / re-subscribing starts a new one.
- Works alongside `@angular/service-worker` at `/` (tested): the download worker only owns
  `/__download/`.

## React

```tsx
// main.tsx
import { NativeDownloadProvider } from 'native-download-proxy/react';

root.render(
  <NativeDownloadProvider options={{ getHeaders: () => ({ Authorization: `Bearer ${getToken()}` }) }}>
    <App />
  </NativeDownloadProvider>,
);
```

```tsx
import { useNativeDownload } from 'native-download-proxy/react';

function ExportButtons({ year }: { year: number }) {
  const { download, starting, error } = useNativeDownload();

  return (
    <>
      <button disabled={starting} onClick={() => download({ url: '/api/reports/export', query: { year } })}>
        CSV (GET)
      </button>
      <button
        disabled={starting}
        onClick={() => download({ url: '/api/reports/export', body: { year, format: 'xlsx' }, filename: `report-${year}.xlsx` })}
      >
        Excel (POST)
      </button>
      <button disabled={starting} onClick={() => download({ url: `/api/reports/${year}/pdf`, method: 'PATCH', body: { regenerate: true } }).catch(() => {})}>
        Regenerate PDF (PATCH)
      </button>
      {error && <p role="alert">Download failed ({error.status ?? error.code})</p>}
    </>
  );
}
```

- `options` are read once, on first render. Pass `downloader` to share an existing instance.
- `download()` resolves at start and **rejects** with a `NativeDownloadError` (also exposed as
  `error`, cleared on the next call); add a `.catch` when you rely on `error` only.
- StrictMode-safe (creating the downloader has no side effects, `register()` is idempotent) and
  SSR-safe (registration runs in `useEffect`).

## Cross-origin APIs (CORS)

Add the API origin to `allowedOrigins`. The worker's `fetch` is a normal CORS request, so the API
must answer the preflight and expose the filename header:

```
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Headers: Authorization, Content-Type
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE      (PUT/PATCH/DELETE need it)
Access-Control-Expose-Headers: Content-Disposition
Access-Control-Allow-Credentials: true                            (only with credentials: 'include')
```

Without `Expose-Headers: Content-Disposition` the server's filename is invisible and the file is
named `download` (pass `filename` to override). For cross-origin responses `Content-Length` is not
forwarded, so the download manager may show an unknown total size.

## Security and threat model

- **Jobs are one-shot and short-lived:** ids are `crypto.randomUUID()`, jobs live only in the
  worker's memory, expire after 30 s, are purged on each registration and deleted on first use.
  Navigating to a used or unknown id returns `204`.
- **Tokens stay transient:** headers live in worker memory for at most one request; nothing is
  written to IndexedDB or the Cache API and headers are never logged.
- **The origin allowlist is enforced in the worker.** Any script running on your origin can
  `postMessage` the worker, exactly as it could call `fetch` with your token itself, so the worker
  does not add capability for same-origin code. The allowlist prevents the worker from becoming an
  **open proxy** that turns a navigation to `/__download/<id>` into a credentialed request to an
  arbitrary origin. Allowed origins are baked into the worker script URL (`?allow=`), so they cannot
  be changed by messages.
- Only `http(s)` URLs and `GET/POST/PUT/PATCH/DELETE` are accepted. Responses are
  `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, and always `attachment`, so
  upstream content is never rendered in your origin.
- XSS is still XSS: an attacker running script on your origin can read your tokens with or without
  this library.

## Browser support

Evergreen browsers (latest 2 versions), secure contexts only (HTTPS or `localhost`).

| Browser      | Service worker path | Blob fallback | Notes |
| ------------ | ------------------- | ------------- | ----- |
| Chromium     | ✅ e2e-tested (27 cases, incl. 2 GB memory test and `@angular/service-worker`) | ✅ e2e-tested | |
| Firefox      | ⚠️ not yet run (expected to work) | ⚠️ not yet run | Private windows have no service workers → blob fallback. |
| Safari/WebKit | ⚠️ not yet run | ⚠️ not yet run | WebKit has historically not always turned service-worker-generated `attachment` responses in iframes into downloads. If that happens the promise rejects with `TIMEOUT` and no file appears; set `forceFallback: true` for those browsers (blob path, buffered). |

The Playwright config defines Chromium, Firefox and WebKit projects; select them with
`npm run test:e2e -- --project=chromium` (works in every shell). The 0.1.0 suite was run on
**Chromium only**: the build container had no Firefox/WebKit binaries and could not download them.
Run `npx playwright install firefox webkit` and `npm run test:e2e` locally to cover them; please
report results.

## Limitations

- The promise/Observable resolves at **start**, not completion, and has no progress or cancel API
  (v0.1): the browser's download manager owns both. Unsubscribing does not cancel.
- `HEAD`, `OPTIONS` and `ReadableStream` request bodies are not supported. Request bodies are fully
  serialized in memory before sending (uploads are not streamed; response bodies are).
- A hard reload (Shift+Reload) leaves the page uncontrolled by **all** service workers for that
  page load, and some browsers then bypass workers for its iframes: the download times out. A normal
  reload fixes it.
- Redirects are followed by the worker; a cross-origin redirect target must pass CORS.
- Response headers other than `Content-Type`, `Content-Disposition` and (same-origin, uncompressed)
  `Content-Length` are not forwarded.
- Requires a secure context and a same-origin worker script. Sandboxed iframes without
  `allow-downloads` cannot host the downloader.

## Development

```sh
npm run build       # tsdown (Rolldown): ESM entries + .d.ts + dist/download-sw.js (minified IIFE)
npm run typecheck   # tsconfig.json (DOM), tsconfig.sw.json (WebWorker), tests
npm test            # Vitest + happy-dom (core, worker flow, Angular TestBed, React, SSR)
npm run test:e2e    # Playwright against e2e/server.mjs; one browser: npm run test:e2e -- --project=chromium
npm run lint
npm run size        # budgets: core < 3 kB, worker < 2 kB (min+gzip)
npm run lint:package # publint + arethetypeswrong on the packed tarball
npm run release     # SemVer bump + CHANGELOG from Conventional Commits, tag vX.Y.Z
```

All scripts run unchanged on Windows, macOS and Linux. The e2e options are environment
variables, whose syntax depends on the shell:

| Variable | Default | bash / zsh | PowerShell | cmd.exe |
| --- | --- | --- | --- | --- |
| `LARGE_FILE_MB` (size of the memory test file) | `2048` | `LARGE_FILE_MB=256 npm run test:e2e` | `$env:LARGE_FILE_MB=256; npm run test:e2e` | `set LARGE_FILE_MB=256&& npm run test:e2e` |
| `E2E_BROWSERS` (alternative to `--project`) | all three | `E2E_BROWSERS=chromium npm run test:e2e` | `$env:E2E_BROWSERS='chromium'; npm run test:e2e` | `set E2E_BROWSERS=chromium&& npm run test:e2e` |
| `OVERHEAD_BUDGET_MS` (start-overhead budget) | `150` | as above | as above | as above |

In PowerShell and cmd the variable stays set for the rest of the session.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (enforced by a
commitlint hook and in CI); versions and [CHANGELOG.md](./CHANGELOG.md) are generated from them.
See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT
