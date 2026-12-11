// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

describe('SSR (no window, no navigator)', () => {
  it('imports and creates downloaders without touching browser globals', async () => {
    expect(typeof window).toBe('undefined');
    const core = await import('../src/core');
    const d = core.createNativeDownloader();
    expect(d.isSupported).toBe(false);
    await expect(d.register()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('server-renders the React provider', async () => {
    const { NativeDownloadProvider, useNativeDownload } = await import('../src/react');
    function Button() {
      const { starting } = useNativeDownload();
      return createElement('button', null, starting ? 'Starting…' : 'Download');
    }
    const html = renderToString(createElement(NativeDownloadProvider, null, createElement(Button)));
    expect(html).toBe('<button>Download</button>');
  });

  it('imports the Angular entry point', async () => {
    await import('@angular/compiler');
    const ng = await import('../src/angular');
    expect(typeof ng.provideNativeDownload).toBe('function');
  });
});
