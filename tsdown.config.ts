import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    // Library entry points. Shared code (the core) lands in one chunk, so the
    // three entries share a single message listener and pending-download map.
    entry: {
      index: 'src/core/index.ts',
      'angular/index': 'src/angular/index.ts',
      'react/index': 'src/react/index.ts',
    },
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    tsconfig: 'tsconfig.json',
    dts: true,
    sourcemap: true,
    fixedExtension: false, // .js / .d.ts (the package is "type": "module")
    deps: { neverBundle: true }, // zero runtime deps: frameworks stay external
    clean: false, // `npm run build` cleans dist/ once for both configs
  },
  {
    // The service worker: one standalone, minified classic script.
    entry: { 'download-sw': 'src/sw.ts' },
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    tsconfig: 'tsconfig.sw.json',
    minify: true,
    dts: false,
    sourcemap: false,
    clean: false,
    outputOptions: { entryFileNames: '[name].js' },
  },
]);
