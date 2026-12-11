#!/usr/bin/env node
// Usage: native-download-proxy <destDir>
// Copies dist/download-sw.js into destDir (e.g. `public` for Vite / CRA).
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === '-h' || args[0] === '--help') {
  console.log('Usage: native-download-proxy <destDir>\nCopies download-sw.js into <destDir>.');
  process.exit(args.length === 1 ? 0 : 1);
}
const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'download-sw.js');
if (!existsSync(src)) {
  console.error(`native-download-proxy: ${src} not found (is the package built?)`);
  process.exit(1);
}
const destDir = resolve(process.cwd(), args[0]);
mkdirSync(destDir, { recursive: true });
const dest = join(destDir, 'download-sw.js');
copyFileSync(src, dest);
console.log(`native-download-proxy: copied download-sw.js to ${dest}`);
