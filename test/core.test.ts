import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NativeDownloadError,
  blobDownload,
  buildUrl,
  createNativeDownloader,
  normalizeMethod,
  prepareRequest,
  serializeBody,
  toNativeDownloadError,
} from '../src/core';

const BASE = 'https://app.test/orders/list';

describe('normalizeMethod', () => {
  it('uppercases (fetch does not normalize PATCH)', () => {
    expect(normalizeMethod('patch', false)).toBe('PATCH');
    expect(normalizeMethod('delete', false)).toBe('DELETE');
  });
  it('infers GET without body and POST with body', () => {
    expect(normalizeMethod(undefined, false)).toBe('GET');
    expect(normalizeMethod(undefined, true)).toBe('POST');
  });
  it('rejects GET with a body', () => {
    expect(() => normalizeMethod('GET', true)).toThrow(NativeDownloadError);
    expect(() => normalizeMethod('get', true)).toThrow(/query/);
  });
  it('rejects unsupported methods', () => {
    expect(() => normalizeMethod('HEAD', false)).toThrow(/Unsupported/);
  });
});

describe('buildUrl', () => {
  it('resolves relative URLs against the base', () => {
    expect(buildUrl('../api/x', undefined, BASE)).toBe('https://app.test/api/x');
    expect(buildUrl('/api/x', undefined, BASE)).toBe('https://app.test/api/x');
    expect(buildUrl('https://api.test/x', undefined, BASE)).toBe('https://api.test/x');
  });
  it('appends query params: arrays repeat, null/undefined skipped, existing kept', () => {
    const url = buildUrl('/api/x?a=1', { b: [1, 'two', null], c: true, d: null, e: undefined, f: 0, 'g h': 'é&' }, BASE);
    expect(url).toBe('https://app.test/api/x?a=1&b=1&b=two&c=true&f=0&g+h=%C3%A9%26');
  });
});

describe('serializeBody', () => {
  it('returns null for no body', async () => {
    const h = new Headers();
    expect(await serializeBody(undefined, h)).toBeNull();
    expect(await serializeBody(null, h)).toBeNull();
    expect(h.has('content-type')).toBe(false);
  });
  it('serializes plain objects and arrays as JSON', async () => {
    const h = new Headers();
    expect(await serializeBody({ a: 1, b: ['x'] }, h)).toBe('{"a":1,"b":["x"]}');
    expect(h.get('content-type')).toBe('application/json');
    expect(await serializeBody([1, 2], new Headers())).toBe('[1,2]');
  });
  it('keeps an existing Content-Type (case-insensitive)', async () => {
    const h = new Headers({ 'CONTENT-TYPE': 'application/vnd.api+json' });
    await serializeBody({ a: 1 }, h);
    expect(h.get('content-type')).toBe('application/vnd.api+json');
  });
  it('passes strings, Blobs and ArrayBuffers through', async () => {
    const h = new Headers();
    expect(await serializeBody('raw', h)).toBe('raw');
    const blob = new Blob(['x'], { type: 'text/plain' });
    expect(await serializeBody(blob, h)).toBe(blob);
    const buf = new ArrayBuffer(4);
    expect(await serializeBody(buf, h)).toBe(buf);
    expect(h.has('content-type')).toBe(false);
  });
  it('turns typed arrays into a Blob of exactly the view bytes', async () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    const out = await serializeBody(backing.subarray(1, 4), new Headers());
    expect(out).toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (out as Blob).arrayBuffer())]).toEqual([1, 2, 3]);
    const dv = await serializeBody(new DataView(backing.buffer, 0, 2), new Headers());
    expect([...new Uint8Array(await (dv as Blob).arrayBuffer())]).toEqual([9, 1]);
  });
  it('encodes URLSearchParams with its content type', async () => {
    const h = new Headers();
    const out = await serializeBody(new URLSearchParams({ a: '1', b: 'x y' }), h);
    expect(out).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(out as ArrayBuffer)).toBe('a=1&b=x+y');
    expect(h.get('content-type')).toMatch(/^application\/x-www-form-urlencoded/);
  });
  it('encodes FormData as multipart, keeping the boundary', async () => {
    const fd = new FormData();
    fd.append('name', 'value');
    fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'h.txt');
    const h = new Headers({ 'Content-Type': 'multipart/form-data' }); // no boundary: must be replaced
    const out = await serializeBody(fd, h);
    const type = h.get('content-type')!;
    const boundary = /boundary=(.+)$/.exec(type)?.[1];
    expect(type).toMatch(/^multipart\/form-data; boundary=/);
    const text = new TextDecoder().decode(out as ArrayBuffer);
    expect(text).toContain(`--${boundary}`);
    expect(text).toContain('name="name"');
    expect(text).toContain('hello');
  });
  it('rejects streams', async () => {
    await expect(serializeBody(new ReadableStream(), new Headers())).rejects.toThrow(/ReadableStream/);
  });
});

describe('prepareRequest', () => {
  it('merges getHeaders under request headers (case-insensitive) and infers method', async () => {
    const getHeaders = vi.fn(async () => ({ Authorization: 'Bearer a', 'X-Trace': '1' }));
    const out = await prepareRequest(
      { url: 'export', body: { q: 1 }, headers: { authorization: 'Bearer b' }, query: { f: 'csv' }, filename: 'x.csv' },
      { getHeaders },
      BASE,
    );
    expect(getHeaders).toHaveBeenCalledOnce();
    expect(out).toEqual({
      url: 'https://app.test/orders/export?f=csv',
      method: 'POST',
      headers: { authorization: 'Bearer b', 'x-trace': '1', 'content-type': 'application/json' },
      body: '{"q":1}',
      filename: 'x.csv',
      credentials: 'same-origin',
    });
  });
  it('keeps explicit credentials', async () => {
    const out = await prepareRequest({ url: '/x', credentials: 'include', method: 'delete' }, {}, BASE);
    expect(out.credentials).toBe('include');
    expect(out.method).toBe('DELETE');
    expect(out.body).toBeNull();
  });
  it('rejects a missing url and GET with body', async () => {
    await expect(prepareRequest({ url: '' }, {}, BASE)).rejects.toBeInstanceOf(NativeDownloadError);
    await expect(prepareRequest({ url: '/x', method: 'GET', body: 'x' }, {}, BASE)).rejects.toThrow(/query/);
  });
});

describe('errors', () => {
  it('maps unknown errors', () => {
    const e = toNativeDownloadError(new TypeError('boom'));
    expect(e).toBeInstanceOf(NativeDownloadError);
    expect(e.code).toBe('NETWORK');
    expect(e.message).toBe('boom');
    expect((e as { cause?: unknown }).cause).toBeInstanceOf(TypeError);
    expect(toNativeDownloadError('x', 'REGISTRATION').code).toBe('REGISTRATION');
  });
  it('keeps NativeDownloadError instances', () => {
    const e = new NativeDownloadError('HTTP', 'HTTP 401', { status: 401, downloadId: 'id' });
    expect(toNativeDownloadError(e)).toBe(e);
    expect(e.name).toBe('NativeDownloadError');
    expect(e.status).toBe(401);
  });
});

describe('blob fallback', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('downloads via <a download> with the Content-Disposition filename', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('data', { status: 200, headers: { 'Content-Disposition': "attachment; filename*=UTF-8''%C3%A9.txt" } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const clicks: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    });
    await blobDownload(
      { url: 'https://app.test/f', method: 'POST', headers: { a: 'b' }, body: 'x', credentials: 'include' },
      1000,
    );
    expect(fetchMock).toHaveBeenCalledWith('https://app.test/f', expect.objectContaining({ method: 'POST', body: 'x', credentials: 'include' }));
    expect(created).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(clicks).toEqual(['é.txt']);
  });

  it('prefers the explicit filename, then "download"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('d')));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    await blobDownload({ url: 'https://a/f', method: 'GET', headers: {}, body: null, filename: 'mine.bin', credentials: 'same-origin' }, 1000);
    await blobDownload({ url: 'https://a/f', method: 'GET', headers: {}, body: null, credentials: 'same-origin' }, 1000);
    expect(names).toEqual(['mine.bin', 'download']);
  });

  it('maps HTTP and network errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 401, statusText: 'Unauthorized' })));
    const req = { url: 'https://a/f', method: 'GET' as const, headers: {}, body: null, credentials: 'same-origin' as const };
    await expect(blobDownload(req, 1000)).rejects.toMatchObject({ code: 'HTTP', status: 401, statusText: 'Unauthorized' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(blobDownload(req, 1000)).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
  });

  it('times out waiting for headers', async () => {
    vi.stubGlobal('fetch', vi.fn((_: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })));
    const req = { url: 'https://a/f', method: 'GET' as const, headers: {}, body: null, credentials: 'same-origin' as const };
    await expect(blobDownload(req, 20)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('createNativeDownloader', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not throw when service workers are unavailable and reports isSupported=false', async () => {
    vi.stubGlobal('navigator', {});
    const d = createNativeDownloader({ fallback: 'none' });
    expect(d.isSupported).toBe(false);
    await expect(d.register()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(d.download({ url: '/x' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('falls back to blob when unsupported', async () => {
    vi.stubGlobal('navigator', {});
    const fetchMock = vi.fn(async () => new Response('d'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await createNativeDownloader().download({ url: '/x', method: 'patch', body: { a: 1 } });
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/x$/), expect.objectContaining({ method: 'PATCH', body: '{"a":1}' }));
  });

  it('validates the request before anything else', async () => {
    vi.stubGlobal('navigator', {});
    await expect(createNativeDownloader().download({ url: '/x', method: 'GET', body: {} })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
