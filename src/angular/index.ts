import * as ngCore from '@angular/core';
import {
  InjectionToken,
  Injector,
  PLATFORM_ID,
  inject,
  makeEnvironmentProviders,
  runInInjectionContext,
  type EnvironmentProviders,
  type Provider,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import {
  HttpContext,
  HttpContextToken,
  HttpErrorResponse,
  HttpEventType,
  HttpHeaders,
  HttpResponse,
  type HttpEvent,
  type HttpInterceptorFn,
  type HttpRequest,
} from '@angular/common/http';
import { Observable } from 'rxjs';
import {
  NativeDownloadError,
  createNativeDownloader,
  toNativeDownloadError,
  type DownloadRequest,
  type HttpMethod,
  type NativeDownloader,
  type NativeDownloaderOptions,
} from '../core';

export interface NativeDownloadContext {
  /** Overrides the server's Content-Disposition filename. */
  filename?: string;
}

/** The downloader created by `provideNativeDownload()`. */
export const NATIVE_DOWNLOADER = new InjectionToken<NativeDownloader>('NATIVE_DOWNLOADER');

/** Options passed to `provideNativeDownload()`. */
export const NATIVE_DOWNLOAD_OPTIONS = new InjectionToken<NativeDownloaderOptions>('NATIVE_DOWNLOAD_OPTIONS');

const NATIVE_DOWNLOAD = new HttpContextToken<NativeDownloadContext | null>(() => null);

/**
 * Marks a request as a native download:
 * `http.post<null>(url, body, { context: nativeDownload({ filename }) })`.
 */
export function nativeDownload(opts: NativeDownloadContext = {}, ctx: HttpContext = new HttpContext()): HttpContext {
  return ctx.set(NATIVE_DOWNLOAD, { ...opts });
}

/** True when the request was marked with `nativeDownload()`. Body-reading interceptors should skip these. */
export function isNativeDownload(req: HttpRequest<unknown>): boolean {
  return req.context.get(NATIVE_DOWNLOAD) !== null;
}

function initializer(fn: () => void): Provider | EnvironmentProviders {
  // provideAppInitializer exists from Angular 19; APP_INITIALIZER (deprecated) covers 17–18.
  // Both are read from the namespace so neither is a hard import in any version.
  const ng = ngCore as unknown as {
    provideAppInitializer?: (f: () => void) => EnvironmentProviders;
    APP_INITIALIZER?: unknown;
  };
  if (typeof ng.provideAppInitializer === 'function') return ng.provideAppInitializer(fn);
  // APP_INITIALIZER functions run outside an injection context: capture the injector in the
  // factory (which does run in one) and re-enter it, so `fn` can use inject() as on v19+.
  return {
    provide: ng.APP_INITIALIZER,
    multi: true,
    useFactory: () => {
      const injector = inject(Injector);
      return () => runInInjectionContext(injector, fn);
    },
  };
}

/**
 * Provides the downloader and registers the worker in the browser (never on
 * the server) without blocking bootstrap.
 */
export function provideNativeDownload(options: NativeDownloaderOptions = {}): EnvironmentProviders {
  return makeEnvironmentProviders([
    { provide: NATIVE_DOWNLOAD_OPTIONS, useValue: options },
    { provide: NATIVE_DOWNLOADER, useFactory: () => createNativeDownloader(inject(NATIVE_DOWNLOAD_OPTIONS)) },
    initializer(() => {
      if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
      const downloader = inject(NATIVE_DOWNLOADER);
      // Fire and forget: a failure here is retried by the first download().
      if (downloader.isSupported) downloader.register().catch(() => undefined);
    }),
  ]);
}

/** Converts a marked HttpRequest to a DownloadRequest. */
export function toDownloadRequest(req: HttpRequest<unknown>, ctx: NativeDownloadContext = {}): DownloadRequest {
  const headers: Record<string, string> = {};
  for (const name of req.headers.keys()) {
    const values = req.headers.getAll(name);
    if (values) headers[name] = values.join(', ');
  }
  const body = req.serializeBody();
  // FormData / URLSearchParams: the core derives the type (and multipart boundary) itself.
  const encodedByCore =
    (typeof FormData !== 'undefined' && body instanceof FormData) ||
    (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams);
  if (body !== null && !encodedByCore && !req.headers.has('Content-Type')) {
    const type = req.detectContentTypeHeader();
    if (type) headers['Content-Type'] = type;
  }
  const out: DownloadRequest = {
    url: req.urlWithParams,
    method: req.method as HttpMethod,
    headers,
  };
  if (body !== null) out.body = body;
  if (ctx.filename) out.filename = ctx.filename;
  if (req.withCredentials) out.credentials = 'include';
  return out;
}

/** Converts a download failure to an HttpErrorResponse carrying the real status. */
export function toHttpErrorResponse(err: unknown, url: string): HttpErrorResponse {
  const e = toNativeDownloadError(err);
  return new HttpErrorResponse({
    error: e,
    status: e.status ?? 0,
    statusText: e.statusText || (e.status ? '' : 'Unknown Error'),
    url,
    headers: new HttpHeaders(),
  });
}

/**
 * Turns requests marked with `nativeDownload()` into native browser downloads.
 * Register it as the LAST interceptor: marked requests are not forwarded to
 * `next`, so interceptors after it never see them. Interceptors before it
 * (auth, retry, 401 refresh) work unchanged.
 */
export const nativeDownloadInterceptor: HttpInterceptorFn = (req, next) => {
  const ctx = req.context.get(NATIVE_DOWNLOAD);
  if (!ctx) return next(req);
  const downloader = inject(NATIVE_DOWNLOADER, { optional: true });
  return new Observable<HttpEvent<unknown>>((subscriber) => {
    if (!downloader) {
      subscriber.error(
        toHttpErrorResponse(
          new NativeDownloadError('UNSUPPORTED', 'provideNativeDownload() is missing'),
          req.urlWithParams,
        ),
      );
      return;
    }
    let request: DownloadRequest;
    try {
      request = toDownloadRequest(req, ctx);
    } catch (err) {
      subscriber.error(toHttpErrorResponse(err, req.urlWithParams));
      return;
    }
    subscriber.next({ type: HttpEventType.Sent });
    // Unsubscribing does not cancel: once started, the browser owns the download.
    downloader.download(request).then(
      () => {
        subscriber.next(new HttpResponse<null>({ status: 200, statusText: 'OK', body: null, url: req.urlWithParams }));
        subscriber.complete();
      },
      (err: unknown) => subscriber.error(toHttpErrorResponse(err, req.urlWithParams)),
    );
  });
};
