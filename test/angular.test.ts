import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApplicationInitStatus, PLATFORM_ID, inject, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';
import {
  HttpClient,
  HttpContext,
  HttpContextToken,
  HttpErrorResponse,
  HttpHeaders,
  HttpParams,
  HttpRequest,
  provideHttpClient,
  withInterceptors,
  type HttpInterceptorFn,
} from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { catchError, firstValueFrom, from as fromPromise, switchMap, throwError } from 'rxjs';
import {
  NATIVE_DOWNLOADER,
  isNativeDownload,
  nativeDownload,
  nativeDownloadInterceptor,
  provideNativeDownload,
  toDownloadRequest,
  toHttpErrorResponse,
} from '../src/angular';
import { NativeDownloadError, type DownloadRequest, type NativeDownloader } from '../src/core';

TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting(), { teardown: { destroyAfterEach: true } });

function fakeDownloader(impl?: (req: DownloadRequest) => Promise<void>) {
  const calls: DownloadRequest[] = [];
  const d: NativeDownloader & { calls: DownloadRequest[]; register: ReturnType<typeof vi.fn> } = {
    isSupported: true,
    calls,
    register: vi.fn(async () => undefined),
    download: vi.fn(async (req: DownloadRequest) => {
      calls.push(req);
      if (impl) await impl(req);
    }),
  };
  return d;
}

function configure(downloader: NativeDownloader, interceptors: HttpInterceptorFn[] = []) {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(withInterceptors([...interceptors, nativeDownloadInterceptor])),
      provideHttpClientTesting(),
      provideNativeDownload(),
      { provide: NATIVE_DOWNLOADER, useValue: downloader },
    ],
  });
  return { http: TestBed.inject(HttpClient), ctrl: TestBed.inject(HttpTestingController) };
}

afterEach(() => TestBed.resetTestingModule());

describe('nativeDownload context', () => {
  it('marks requests and composes with an existing context', () => {
    const other = new HttpContextToken(() => 0);
    const ctx = nativeDownload({ filename: 'a.pdf' }, new HttpContext().set(other, 7));
    const marked = new HttpRequest('GET', '/x', { context: ctx });
    expect(isNativeDownload(marked)).toBe(true);
    expect(marked.context.get(other)).toBe(7);
    expect(isNativeDownload(new HttpRequest('GET', '/x'))).toBe(false);
  });
});

describe('toDownloadRequest', () => {
  it('maps url with params, method, all header values, JSON body + detected Content-Type, credentials', () => {
    const req = new HttpRequest('PATCH', '/api/orders/1', { a: 1 }, {
      params: new HttpParams({ fromObject: { q: 'x', list: ['1', '2'] } }),
      headers: new HttpHeaders({ Authorization: 'Bearer t' }).append('Accept', 'text/csv').append('Accept', 'application/json'),
      withCredentials: true,
    });
    expect(toDownloadRequest(req, { filename: 'o.csv' })).toEqual({
      url: '/api/orders/1?q=x&list=1&list=2',
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', Accept: 'text/csv, application/json', 'Content-Type': 'application/json' },
      body: '{"a":1}',
      filename: 'o.csv',
      credentials: 'include',
    });
  });
  it('keeps an explicit Content-Type and omits body for GET', () => {
    const post = new HttpRequest('POST', '/x', 'a,b', { headers: new HttpHeaders({ 'content-type': 'text/csv' }) });
    expect(toDownloadRequest(post).headers).toEqual({ 'content-type': 'text/csv' });
    const get = toDownloadRequest(new HttpRequest('GET', '/x'));
    expect(get).toEqual({ url: '/x', method: 'GET', headers: {} });
  });
  it('passes FormData/URLSearchParams/Blob through for the core to serialize', () => {
    const fd = new FormData();
    fd.append('a', '1');
    const r1 = toDownloadRequest(new HttpRequest('POST', '/x', fd));
    expect(r1.body).toBe(fd);
    expect(r1.headers).toEqual({});
    const blob = new Blob(['x'], { type: 'text/plain' });
    expect(toDownloadRequest(new HttpRequest('PUT', '/x', blob)).headers).toEqual({ 'Content-Type': 'text/plain' });
    const params = toDownloadRequest(new HttpRequest('POST', '/x', new URLSearchParams('a=1')));
    // Angular passes URLSearchParams through (older versions stringify it); the core encodes either.
    expect(String(params.body)).toBe('a=1');
  });
});

describe('toHttpErrorResponse', () => {
  it('keeps the real status', () => {
    const e = toHttpErrorResponse(new NativeDownloadError('HTTP', 'HTTP 403', { status: 403, statusText: 'Forbidden' }), '/x');
    expect(e).toBeInstanceOf(HttpErrorResponse);
    expect(e.status).toBe(403);
    expect(e.statusText).toBe('Forbidden');
    expect(e.url).toBe('/x');
    expect(e.error).toBeInstanceOf(NativeDownloadError);
  });
  it('uses status 0 for network errors and unknown failures', () => {
    expect(toHttpErrorResponse(new NativeDownloadError('NETWORK', 'down', { status: 0 }), '/x').status).toBe(0);
    const e = toHttpErrorResponse(new Error('boom'), '/x');
    expect(e.status).toBe(0);
    expect(e.error.code).toBe('NETWORK');
  });
});

describe('nativeDownloadInterceptor', () => {
  it('forwards unmarked requests', async () => {
    const d = fakeDownloader();
    const { http, ctrl } = configure(d);
    const p = firstValueFrom(http.get<{ ok: boolean }>('/api/data'));
    ctrl.expectOne('/api/data').flush({ ok: true });
    await expect(p).resolves.toEqual({ ok: true });
    expect(d.download).not.toHaveBeenCalled();
    ctrl.verify();
  });

  it('converts marked requests, carries auth headers from earlier interceptors, emits a null 200', async () => {
    const auth: HttpInterceptorFn = (req, next) => next(req.clone({ setHeaders: { Authorization: 'Bearer abc' } }));
    const d = fakeDownloader();
    const { http, ctrl } = configure(d, [auth]);
    const res = await firstValueFrom(
      http.patch<null>('/api/report', { from: 1 }, { context: nativeDownload({ filename: 'r.pdf' }), observe: 'response', params: { v: 2 } }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.url).toBe('/api/report?v=2');
    expect(d.calls[0]).toMatchObject({
      url: '/api/report?v=2',
      method: 'PATCH',
      body: '{"from":1}',
      filename: 'r.pdf',
      headers: { Authorization: 'Bearer abc', 'Content-Type': 'application/json' },
    });
    ctrl.verify(); // nothing reached the backend
  });

  it('is lazy: nothing happens until subscribe', () => {
    const d = fakeDownloader();
    const { http } = configure(d);
    http.get('/x', { context: nativeDownload() });
    expect(d.download).not.toHaveBeenCalled();
  });

  it('surfaces a 401 as HttpErrorResponse and lets an auth-refresh interceptor retry', async () => {
    let token = 'expired';
    const refresh = vi.fn(async () => {
      token = 'fresh';
    });
    const authRefresh: HttpInterceptorFn = (req, next) => {
      const send = () => next(req.clone({ setHeaders: { Authorization: `Bearer ${token}` } }));
      return send().pipe(
        catchError((err: unknown) =>
          err instanceof HttpErrorResponse && err.status === 401
            ? fromPromise(refresh()).pipe(switchMap(() => send()))
            : throwError(() => err),
        ),
      );
    };
    const d = fakeDownloader(async (req) => {
      if (req.headers!['Authorization'] !== 'Bearer fresh') {
        throw new NativeDownloadError('HTTP', 'HTTP 401 Unauthorized', { status: 401, statusText: 'Unauthorized' });
      }
    });
    const { http } = configure(d, [authRefresh]);
    await expect(firstValueFrom(http.get<null>('/api/file', { context: nativeDownload() }))).resolves.toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
    expect(d.calls.map((c) => c.headers!['Authorization'])).toEqual(['Bearer expired', 'Bearer fresh']);
  });

  it('errors with the real status when the download fails', async () => {
    const d = fakeDownloader(async () => {
      throw new NativeDownloadError('HTTP', 'HTTP 500', { status: 500, statusText: 'Internal Server Error' });
    });
    const { http } = configure(d);
    const err = await firstValueFrom(http.delete('/api/x', { context: nativeDownload() })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpErrorResponse);
    expect((err as HttpErrorResponse).status).toBe(500);
  });

  it('errors clearly when provideNativeDownload() is missing', async () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(withInterceptors([nativeDownloadInterceptor])), provideHttpClientTesting()],
    });
    const http = TestBed.inject(HttpClient);
    const err = await firstValueFrom(http.get('/x', { context: nativeDownload() })).catch((e: unknown) => e);
    expect((err as HttpErrorResponse).error.message).toMatch(/provideNativeDownload/);
  });
});

describe('provideNativeDownload', () => {
  it('registers the worker in the browser without blocking bootstrap', async () => {
    const d = fakeDownloader();
    d.register.mockReturnValue(new Promise(() => undefined)); // never settles
    configure(d);
    const status = TestBed.inject(ApplicationInitStatus);
    await status.donePromise;
    expect(d.register).toHaveBeenCalledOnce();
  });

  it('does nothing on the server', async () => {
    const d = fakeDownloader();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideNativeDownload(),
        { provide: NATIVE_DOWNLOADER, useValue: d },
        { provide: PLATFORM_ID, useValue: 'server' },
      ],
    });
    await TestBed.inject(ApplicationInitStatus).donePromise;
    expect(d.register).not.toHaveBeenCalled();
  });

  it('creates a real downloader from options', () => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection(), provideNativeDownload({ scope: '/dl/' })] });
    const d = TestBed.runInInjectionContext(() => inject(NATIVE_DOWNLOADER));
    expect(typeof d.download).toBe('function');
  });
});

