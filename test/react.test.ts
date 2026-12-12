import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, createElement, useEffect, type ReactNode } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { NativeDownloadProvider, useNativeDownload } from '../src/react';
import { NativeDownloadError, type DownloadRequest, type NativeDownloader } from '../src/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function fake(impl?: (r: DownloadRequest) => Promise<void>) {
  return {
    isSupported: true,
    register: vi.fn(async () => undefined),
    download: vi.fn(async (r: DownloadRequest) => impl?.(r)),
  } satisfies NativeDownloader;
}

const wrap = (downloader: NativeDownloader, strict = false) =>
  function Wrapper({ children }: { children: ReactNode }) {
    const tree = createElement(NativeDownloadProvider, { downloader }, children);
    return strict ? createElement(StrictMode, null, tree) : tree;
  };

afterEach(cleanup);

describe('NativeDownloadProvider', () => {
  it('registers after mount; StrictMode double effects reuse one downloader', () => {
    const d = fake();
    render(createElement(StrictMode, null, createElement(NativeDownloadProvider, { downloader: d }, 'x')));
    expect(d.register.mock.calls.length).toBeGreaterThanOrEqual(1);
    // register() is idempotent in the real downloader; the same instance is reused:
    expect(new Set(d.register.mock.contexts).size).toBe(1);
  });

  it('keeps one real downloader across StrictMode renders', () => {
    const seen = new Set<unknown>();
    function Probe() {
      const { download } = useNativeDownload();
      // Committed values only: React 18 StrictMode discards the first render's hooks.
      useEffect(() => {
        seen.add(download);
      });
      return null;
    }
    const { rerender } = render(
      createElement(StrictMode, null, createElement(NativeDownloadProvider, { options: { fallback: 'none' } }, createElement(Probe))),
    );
    rerender(createElement(StrictMode, null, createElement(NativeDownloadProvider, { options: { fallback: 'none' } }, createElement(Probe))));
    expect(seen.size).toBe(1); // stable callback ⇒ stable downloader instance
  });

  it('skips registration when unsupported', () => {
    const d = { ...fake(), isSupported: false };
    render(createElement(NativeDownloadProvider, { downloader: d }));
    expect(d.register).not.toHaveBeenCalled();
  });
});

describe('useNativeDownload', () => {
  it('throws outside the provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => renderHook(() => useNativeDownload())).toThrow(/NativeDownloadProvider/);
  });

  it('tracks starting and resolves at start', async () => {
    let release!: () => void;
    const d = fake(() => new Promise<void>((r) => (release = r)));
    const { result } = renderHook(() => useNativeDownload(), { wrapper: wrap(d, true) });
    expect(result.current.starting).toBe(false);
    let p!: Promise<void>;
    act(() => {
      p = result.current.download({ url: '/x', method: 'post', body: { a: 1 } });
    });
    expect(result.current.starting).toBe(true);
    await act(async () => {
      release();
      await p;
    });
    expect(result.current.starting).toBe(false);
    expect(result.current.error).toBeNull();
    expect(d.download).toHaveBeenCalledWith({ url: '/x', method: 'post', body: { a: 1 } });
  });

  it('exposes and rethrows NativeDownloadError, clears it on the next download', async () => {
    let fail = true;
    const d = fake(async () => {
      if (fail) throw new NativeDownloadError('HTTP', 'HTTP 401', { status: 401 });
    });
    const { result } = renderHook(() => useNativeDownload(), { wrapper: wrap(d) });
    await act(async () => {
      await expect(result.current.download({ url: '/x' })).rejects.toMatchObject({ status: 401 });
    });
    expect(result.current.error).toMatchObject({ code: 'HTTP', status: 401 });
    expect(result.current.starting).toBe(false);
    fail = false;
    await act(async () => {
      await result.current.download({ url: '/x' });
    });
    expect(result.current.error).toBeNull();
  });

  it('wraps unknown errors', async () => {
    const d = fake(async () => {
      throw new TypeError('boom');
    });
    const { result } = renderHook(() => useNativeDownload(), { wrapper: wrap(d) });
    await act(async () => {
      await result.current.download({ url: '/x' }).catch(() => undefined);
    });
    expect(result.current.error).toBeInstanceOf(NativeDownloadError);
  });
});
