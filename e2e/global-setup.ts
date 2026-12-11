import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

/** Bundles the framework acceptance apps (they import the built dist/ entry points). */
export default async function globalSetup(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  await build({
    absWorkingDir: root,
    entryPoints: { 'angular-app': 'e2e/apps/angular-main.ts' },
    outdir: 'e2e/.build',
    bundle: true,
    format: 'esm',
    target: 'es2022',
    sourcemap: false,
    logLevel: 'warning',
  });
}
