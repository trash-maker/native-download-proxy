import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createNativeDownloader,
  toNativeDownloadError,
  type DownloadRequest,
  type NativeDownloadError,
  type NativeDownloader,
  type NativeDownloaderOptions,
} from '../core';

const DownloaderContext = createContext<NativeDownloader | null>(null);

export interface NativeDownloadProviderProps {
  /** Read once, on first render. */
  options?: NativeDownloaderOptions;
  /** Use an existing downloader instead of creating one (tests, sharing). */
  downloader?: NativeDownloader;
  children?: ReactNode;
}

/**
 * Creates one downloader and registers the worker after mount. Safe under
 * StrictMode (creation is side-effect free, register() is idempotent) and
 * during SSR (effects do not run on the server).
 */
export function NativeDownloadProvider(props: NativeDownloadProviderProps) {
  const [downloader] = useState(() => props.downloader ?? createNativeDownloader(props.options));
  useEffect(() => {
    if (downloader.isSupported) downloader.register().catch(() => undefined);
  }, [downloader]);
  return createElement(DownloaderContext.Provider, { value: downloader }, props.children);
}

export interface UseNativeDownload {
  /** Resolves when the download STARTED; rejects with a NativeDownloadError. */
  download(req: DownloadRequest): Promise<void>;
  /** True while at least one download is waiting for the server's response headers. */
  starting: boolean;
  /** Error of the last failed download, cleared when a new one starts. */
  error: NativeDownloadError | null;
}

export function useNativeDownload(): UseNativeDownload {
  const downloader = useContext(DownloaderContext);
  if (!downloader) throw new Error('useNativeDownload() must be used inside <NativeDownloadProvider>');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<NativeDownloadError | null>(null);
  const inflight = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const download = useCallback(
    async (req: DownloadRequest) => {
      inflight.current++;
      setStarting(true);
      setError(null);
      try {
        await downloader.download(req);
      } catch (err) {
        const e = toNativeDownloadError(err);
        if (mounted.current) setError(e);
        throw e;
      } finally {
        if (--inflight.current === 0 && mounted.current) setStarting(false);
      }
    },
    [downloader],
  );

  return useMemo(() => ({ download, starting, error }), [download, starting, error]);
}

export type { DownloadRequest, NativeDownloadError, NativeDownloader, NativeDownloaderOptions } from '../core';
