import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

/** Bundles the framework acceptance apps (they import the built dist/ entry points). */
export default async function globalSetup(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const bundle = await rolldown({
    cwd: root,
    input: { 'angular-app': 'e2e/apps/angular-main.ts' },
    platform: 'browser',
    logLevel: 'warn',
  });
  await bundle.write({ dir: join(root, 'e2e', '.build'), format: 'esm', entryFileNames: '[name].js', codeSplitting: false });
  await bundle.close();
}
