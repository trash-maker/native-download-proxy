# Design notes

## Problem

The browser only shows a native, streamed download when a **navigation** (or `<a download>` to a
URL) receives a response it decides to save. A navigation cannot carry custom headers or a
method/body other than form posts, and the backend cannot change (no signed URLs, no cookie
auth). `fetch` + `Blob` + `<a download>` can carry headers, but buffers the whole file in JS memory
and shows nothing in the download manager until it is complete.

## Architecture (§3): a narrow-scope service worker as a proxy

A service worker sees navigations inside its scope and can answer them with any `Response`,
including one whose body is another `fetch`'s stream. So:

1. **Job over postMessage + MessageChannel.** The page sends `{ id, url, method, headers, body,
   filename, credentials }` to the active worker with a dedicated port, and waits for an
   `NDL_ACK`. Validation and the origin allowlist run *in the worker*, before any navigation, so a
   refused job fails fast (`NOT_ALLOWED`) instead of timing out. Bodies are made
   structured-cloneable on the page (`FormData`/`URLSearchParams` are encoded through
   `new Response(body)` to keep the multipart boundary).
2. **Hidden iframe navigates to `<scope><id>`.** An iframe, unlike `location.href = …` or a
   `target=_self` link, never triggers `beforeunload` and never risks replacing the app if the
   response is not a download. Its URL is built from `registration.scope`, so non-root deployments
   work. It is removed 60 s after start/error (removing it immediately can cancel the download in
   some browsers).
3. **The worker consumes the job** (deleted on first read: one-shot), performs the real `fetch`
   and returns `new Response(upstream.body, { headers })` with `Content-Disposition: attachment`.
   The body is never awaited: bytes flow from the network to the download manager through the
   worker's stream with constant memory.
4. **Status back to the page.** As soon as headers arrive the worker posts `NDL_STARTED` or
   `NDL_ERROR { status, statusText }` to the originating client (`clients.get(sourceId)`; the job's
   port is the fallback), so the page never parses statuses from strings. On error the worker
   answers the navigation with **204**: the iframe stays on `about:blank` and no error page or
   empty file is produced. This is what lets the Angular adapter surface a real
   `HttpErrorResponse(401)` that existing refresh-and-retry interceptors understand.

**Why a narrow scope (`/__download/`).** A page can be controlled by only one worker, but
navigations are routed by the *longest matching scope*. Owning only `/__download/` means the
library never controls the app's pages and coexists with `@angular/service-worker`, Workbox or
MSW at `/` (tested with ngsw controlling the page). It also means the library does not need the
page to be controlled at all: the page talks to `registration.active` directly.

**Why not MSW / a root worker.** MSW's worker deliberately ignores navigation requests and is a
dev/test tool; a root-scope worker would fight with the app's own worker.

**Lifecycle.** `skipWaiting()` on install and `clients.claim()` on activate make a new worker
version usable immediately; `register()` waits for `activated` and rejects on `redundant`. The
worker script URL carries `?allow=` params, so changing `allowedOrigins` installs a new version.
`updateViaCache: 'none'` avoids stale workers behind HTTP caches.

**Timeouts.** `startTimeoutMs` bounds the time to *response headers*, not the transfer. On timeout
the page sends `NDL_CANCEL`: the worker forgets the job and aborts the in-flight upstream request,
so a late response cannot start a surprise download after the promise rejected.

**Fallback.** Without service workers (insecure context, private windows, policies) or if
registration fails, the same prepared request goes through `fetch` + Blob + `<a download>`.
It buffers, so it is a fallback, not the primary path; `forceFallback` selects it explicitly for
browsers where worker-generated downloads are known not to work.

## Worker behaviour (§6)

- **In-memory job store**, TTL 30 s, purged on every registration, deleted on first use.
  Missing/expired jobs → 204.
- **Intercepts only URLs starting with `registration.scope`.** Everything else falls through to
  the network untouched (it would not be routed here anyway, but this keeps the worker inert if the
  scope is ever widened).
- **Upstream fetch** uses the job's method, headers, credentials, `mode: 'cors'`,
  `cache: 'no-store'`; never a body for GET (HEAD is not accepted at all). Non-2xx →
  `NDL_ERROR` with status and statusText; the upstream body is cancelled.
- **Response headers.** `Content-Type` is copied. `Content-Length` is copied only for same-origin
  (`type === 'basic'`) responses without `Content-Encoding`: `fetch` hands the worker a *decoded*
  body, so forwarding a gzip length truncates or fails the download, and cross-origin lengths may
  be hidden or unreliable. `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` are
  always set.
- **Content-Disposition** is always `attachment`: explicit filename →
  `attachment; filename*=UTF-8''<RFC 5987>`; upstream `attachment…` kept; upstream `inline…`
  rewritten to `attachment` keeping its parameters; nothing → `attachment; filename="download"`.
  A disposition without any filename also gets `filename="download"`, otherwise browsers would
  name the file after the job id in the URL.
- **Namespaced protocol** (`NDL_JOB`, `NDL_ACK`, `NDL_CANCEL`, `NDL_STARTED`, `NDL_ERROR`), so the
  worker ignores other libraries' messages and vice versa.

## Security (§10)

- **Threat model.** Same-origin scripts can always message the worker, but they can also call
  `fetch` with the token directly; the worker grants them nothing new. The risk the worker *could*
  add is being an open proxy: turning a crafted job into a credentialed request to an arbitrary
  origin. The allowlist (same origin + `?allow=` origins fixed in the script URL at registration)
  is enforced in the worker, where page code cannot bypass it, together with `http(s)`-only URLs
  and a fixed method list.
- **Unguessable, one-shot, short-lived jobs.** `crypto.randomUUID()` ids, 30 s TTL, deleted on first
  navigation; a replayed URL yields 204.
- **Tokens are transient.** Headers exist in worker memory for one request at most; nothing goes to
  IndexedDB/Cache Storage; headers are never logged.
- **No rendering in the app origin.** Responses are always `attachment` with `nosniff`, and error
  responses are 204, so upstream content is never rendered as a document of your origin.
