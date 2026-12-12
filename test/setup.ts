// Angular packages ship partially compiled; tests run them in JIT mode.
import '@angular/compiler';
import { hasZoneless } from './angular-compat';

// Angular 17.0 has no zoneless mode: TestBed needs zone.js (installed only in the compat job).
if (!hasZoneless) {
  const zone = 'zone.js';
  const zoneTesting = 'zone.js/testing';
  await import(/* @vite-ignore */ zone);
  await import(/* @vite-ignore */ zoneTesting);
}
