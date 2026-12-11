import { defineConfig } from 'tsup';

const external = ['@angular/core', '@angular/common', '@angular/common/http', 'react', 'rxjs'];

export default defineConfig([
  {
    entry: {
      index: 'src/core/index.ts',
      'angular/index': 'src/angular/index.ts',
      'react/index': 'src/react/index.ts',
    },
    format: ['esm'],
    target: 'es2020',
    platform: 'browser',
    dts: { compilerOptions: { composite: false } },
    splitting: true, // core is shared as one chunk: one message listener, one pending map
    treeshake: true,
    sourcemap: true,
    clean: false,
    external,
    tsconfig: 'tsconfig.json',
  },
  {
    entry: { 'download-sw': 'src/sw.ts' },
    format: ['iife'],
    target: 'es2020',
    platform: 'browser',
    minify: true,
    sourcemap: false,
    clean: false,
    dts: false,
    tsconfig: 'tsconfig.sw.json',
    outExtension: () => ({ js: '.js' }),
  },
]);
