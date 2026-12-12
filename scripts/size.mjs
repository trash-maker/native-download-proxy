// Bundle-size budgets (min+gzip): core < 3 kB, service worker < 2 kB.
// The core is measured the way an app bundler sees it: bundled and minified by Rolldown.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { rolldown } from 'rolldown';

const ENTRY = '\0size-entry';
const budgets = [
  {
    name: 'core (dist/index.js, all exports)',
    source: "export * from './dist/index.js';",
    limit: 3 * 1024,
  },
  {
    name: 'core (typical import: createNativeDownloader + NativeDownloadError)',
    source: "export { createNativeDownloader, NativeDownloadError } from './dist/index.js';",
    limit: 3 * 1024,
  },
  { name: 'service worker (dist/download-sw.js)', file: 'dist/download-sw.js', limit: 2 * 1024 },
];

async function minified(source) {
  const bundle = await rolldown({
    input: ENTRY,
    platform: 'browser',
    logLevel: 'silent',
    plugins: [
      {
        name: 'size-entry',
        resolveId: (id, importer) =>
          id === ENTRY ? id : importer === ENTRY ? resolve(process.cwd(), id) : null,
        load: (id) => (id === ENTRY ? source : null),
      },
    ],
  });
  const { output } = await bundle.generate({ format: 'esm', minify: true, codeSplitting: false });
  await bundle.close();
  return Buffer.from(output[0].code);
}

let failed = false;
for (const b of budgets) {
  const code = b.file ? readFileSync(b.file) : await minified(b.source);
  const gz = gzipSync(code, { level: 9 }).length;
  const ok = gz <= b.limit;
  failed ||= !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${b.name}: ${code.length} B min, ${gz} B gzip (limit ${b.limit} B)`);
}
process.exit(failed ? 1 : 0);
