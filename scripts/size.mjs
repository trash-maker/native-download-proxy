// Bundle-size budgets (min+gzip): core < 3 kB, service worker < 2 kB.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const budgets = [
  { name: 'core (dist/index.js, all exports)', file: 'dist/index.js', limit: 3 * 1024, bundle: true },
  {
    name: 'core (typical import: createNativeDownloader + NativeDownloadError)',
    stdin: "export { createNativeDownloader, NativeDownloadError } from './dist/index.js';",
    limit: 3 * 1024,
    bundle: true,
  },
  { name: 'service worker (dist/download-sw.js)', file: 'dist/download-sw.js', limit: 2 * 1024, bundle: false },
];

let failed = false;
for (const b of budgets) {
  let code;
  if (b.bundle) {
    const out = await build({
      ...(b.stdin ? { stdin: { contents: b.stdin, resolveDir: process.cwd() } } : { entryPoints: [b.file] }),
      bundle: true,
      minify: true,
      format: 'esm',
      write: false,
      target: 'es2020',
      logLevel: 'silent',
    });
    code = out.outputFiles[0].contents;
  } else {
    code = readFileSync(b.file);
  }
  const gz = gzipSync(code, { level: 9 }).length;
  const ok = gz <= b.limit;
  failed ||= !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${b.name}: ${code.length} B min, ${gz} B gzip (limit ${b.limit} B)`);
}
process.exit(failed ? 1 : 0);
