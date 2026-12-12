/**
 * Lets the Angular tests run on every supported major (17 → latest):
 * zoneless change detection is public from v20, experimental in v18–19,
 * private in v17.1+, and absent in v17.0 (zone.js is loaded instead, see setup.ts).
 */
import * as ng from '@angular/core';
import type { EnvironmentProviders, Provider } from '@angular/core';

type Factory = () => Provider | EnvironmentProviders;
const api = ng as unknown as Record<string, Factory | undefined>;

const zoneless: Factory | undefined =
  api['provideZonelessChangeDetection'] ??
  api['provideExperimentalZonelessChangeDetection'] ??
  api['ɵprovideZonelessChangeDetection'];

export const hasZoneless = zoneless !== undefined;

export function changeDetection(): (Provider | EnvironmentProviders)[] {
  return zoneless ? [zoneless()] : [];
}

/**
 * Initializes TestBed. Angular 17–19 need the JIT-capable "dynamic" test platform (installed
 * only in the compat job); newer versions use @angular/platform-browser/testing directly.
 * DOCUMENT is listed explicitly because Angular 17's test platform does not provide it.
 */
export async function initAngularTestEnvironment(): Promise<void> {
  const { TestBed } = await import('@angular/core/testing');
  const { DOCUMENT } = await import('@angular/common');
  const extra = [{ provide: DOCUMENT, useFactory: () => document }];
  const dynamicTesting = '@angular/platform-browser-dynamic/testing';
  const dynamic = await import(/* @vite-ignore */ dynamicTesting).catch(() => null);
  if (dynamic) {
    TestBed.initTestEnvironment(dynamic.BrowserDynamicTestingModule, dynamic.platformBrowserDynamicTesting(extra), {
      teardown: { destroyAfterEach: true },
    });
    return;
  }
  const { BrowserTestingModule, platformBrowserTesting } = await import('@angular/platform-browser/testing');
  TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting(extra), { teardown: { destroyAfterEach: true } });
}
