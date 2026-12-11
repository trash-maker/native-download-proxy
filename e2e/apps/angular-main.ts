// Angular acceptance app: real HttpClient + functional interceptors + @angular/service-worker at "/".
import '@angular/compiler'; // partial-compiled packages, JIT in this harness
import { provideZonelessChangeDetection } from '@angular/core';
import { createApplication } from '@angular/platform-browser';
import {
  HttpClient,
  HttpErrorResponse,
  provideHttpClient,
  withInterceptors,
  type HttpInterceptorFn,
} from '@angular/common/http';
import { provideServiceWorker } from '@angular/service-worker';
import { catchError, firstValueFrom, from, switchMap, throwError } from 'rxjs';
import { nativeDownload, nativeDownloadInterceptor, provideNativeDownload } from '../../dist/angular/index.js';

const state = { token: 'expired', refreshes: 0 };

/** Adds the bearer token; on 401 "refreshes" it and retries through `next`. */
const auth: HttpInterceptorFn = (req, next) => {
  const send = () => next(req.clone({ setHeaders: { Authorization: `Bearer ${state.token}` } }));
  return send().pipe(
    catchError((err: unknown) => {
      if (!(err instanceof HttpErrorResponse) || err.status !== 401 || state.refreshes > 0) return throwError(() => err);
      return from(
        new Promise<void>((r) => {
          state.refreshes++;
          state.token = 'test-token';
          r();
        }),
      ).pipe(switchMap(() => send()));
    }),
  );
};

const app = await createApplication({
  providers: [
    provideZonelessChangeDetection(),
    provideHttpClient(withInterceptors([auth, nativeDownloadInterceptor])),
    provideNativeDownload({ allowedOrigins: ['http://localhost:4311'] }),
    provideServiceWorker('ngsw-worker.js', { enabled: true, registrationStrategy: 'registerImmediately' }),
  ],
});
const http = app.injector.get(HttpClient);

type Outcome = { ok: true; status: number; body: unknown } | { ok: false; status: number; name: string };
const settle = async (p: Promise<{ status: number; body: unknown }>): Promise<Outcome> => {
  try {
    const r = await p;
    return { ok: true, status: r.status, body: r.body };
  } catch (e) {
    return { ok: false, status: (e as HttpErrorResponse).status, name: (e as Error).name };
  }
};

Object.assign(window, {
  ngState: state,
  ngPatch: (body: unknown, filename?: string) =>
    settle(firstValueFrom(http.patch<null>('/api/echo', body, { context: nativeDownload({ filename }), observe: 'response', params: { v: 1 } }))),
  ngGet: (url: string) => settle(firstValueFrom(http.get<null>(url, { context: nativeDownload(), observe: 'response' }))),
  ngPlain: () => settle(firstValueFrom(http.get('/api/echo', { observe: 'response' }))),
  ngReady: (async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    }
    return 'ready';
  })(),
});
