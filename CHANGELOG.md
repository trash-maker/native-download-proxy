# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Entries are generated from
[Conventional Commits](https://www.conventionalcommits.org/) by `npm run release`.

## 0.1.0 (2026-12-11)

### Added

- Core: `createNativeDownloader()` with `register()` / `download()`, `NativeDownloadError`
  (`UNSUPPORTED`, `NOT_ALLOWED`, `HTTP`, `NETWORK`, `TIMEOUT`, `REGISTRATION`), method
  normalization and inference, query building, body serialization (JSON, string, Blob,
  ArrayBuffer, typed arrays, FormData, URLSearchParams), `getHeaders`, start timeout with upstream
  cancellation, blob fallback (`fallback`, `forceFallback`). Zero runtime dependencies, SSR-safe.
- Service worker `download-sw.js` (narrow scope `/__download/`): one-shot in-memory jobs with 30 s
  TTL, origin allowlist via `?allow=`, streamed responses, Content-Disposition rewriting, safe
  Content-Length forwarding, `NDL_`-namespaced protocol.
- Angular: `provideNativeDownload()`, `nativeDownload()`, `isNativeDownload()`,
  `nativeDownloadInterceptor`, `toDownloadRequest()`, `toHttpErrorResponse()`.
- React: `<NativeDownloadProvider>`, `useNativeDownload()`.
- CLI `native-download-proxy <destDir>` to copy the worker into a public folder.
- Unit tests (Vitest + happy-dom) and Playwright e2e tests, including a 2 GB streaming memory test
  and an Angular app with `@angular/service-worker`.
