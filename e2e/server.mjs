// Small test server for the e2e suite. Three origins:
//   APP     http://localhost:4310  app page, dist/, worker, same-origin API
//   API     http://localhost:4311  cross-origin API (allow-listed in the page)
//   BLOCKED http://localhost:4312  cross-origin API (not allow-listed)
// Every /api/* route requires `Authorization: Bearer test-token`.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
export const PORTS = { app: 4310, api: 4311, blocked: 4312 };
const TOKEN = 'Bearer test-token';
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.map': 'application/json' };

const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>native-download-proxy e2e</title></head>
<body>
<script type="module">
  import { createNativeDownloader } from '/dist/index.js';
  const params = new URLSearchParams(location.search);
  if (params.has('nosw')) Object.defineProperty(navigator, 'serviceWorker', { value: undefined });
  window.token = 'test-token';
  async function setup() {
    if (params.has('rootsw')) {
      await navigator.serviceWorker.register('/root-sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    }
    window.ndl = createNativeDownloader({
      allowedOrigins: ['http://localhost:${PORTS.api}'],
      getHeaders: () => (window.token ? { Authorization: 'Bearer ' + window.token } : {}),
      startTimeoutMs: Number(params.get('timeout')) || 30000,
    });
    if (window.ndl.isSupported) await window.ndl.register();
  }
  window.ready = setup().then(() => 'ready');
  window.run = async (req) => {
    if (req.formData) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(req.formData)) fd.append(k, v);
      fd.append('file', new Blob(['file-contents'], { type: 'text/plain' }), 'up.txt');
      req = { ...req, body: fd };
      delete req.formData;
    }
    const t0 = performance.now();
    try {
      await window.ndl.download(req);
      return { ok: true, ms: performance.now() - t0 };
    } catch (e) {
      return { ok: false, name: e.name, code: e.code, status: e.status, message: e.message };
    }
  };
</script>
</body></html>`;

// Root-scope worker that intercepts everything (worst case for coexistence).
const rootSw = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => { e.respondWith(fetch(e.request)); });`;

function cors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.setHeader('Vary', 'Origin');
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

async function api(req, res, url) {
  cors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }
  if (req.headers.authorization !== TOKEN) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
    return res.end('{"error":"unauthorized"}');
  }
  const route = url.pathname.replace(/^\/api\//, '');
  switch (route) {
    case 'echo': {
      const body = await readBody(req);
      const payload = JSON.stringify({
        method: req.method,
        query: [...url.searchParams],
        contentType: req.headers['content-type'] ?? null,
        authorization: req.headers.authorization,
        body: body.toString('utf8'),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="echo.json"',
        'Content-Length': Buffer.byteLength(payload),
      });
      return res.end(payload);
    }
    case 'noname':
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('no disposition');
    case 'inline':
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'inline; filename="inline-report.txt"' });
      return res.end('inline body');
    case 'error500':
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('boom');
    case 'network-error':
      return req.socket.destroy();
    case 'slow': {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="slow.txt"' });
        res.end('slow');
      }, Number(url.searchParams.get('ms') ?? 3000));
      req.on('close', () => clearTimeout(timer));
      return;
    }
    case 'gzip': {
      const text = 'gzip-line\n'.repeat(5000);
      const gz = gzipSync(text);
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length, // compressed length
        'Content-Disposition': 'attachment; filename="gzip.txt"',
      });
      return res.end(gz);
    }
    case 'large': {
      const mb = Number(url.searchParams.get('mb') ?? 64);
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': mb * chunk.length,
        'Content-Disposition': 'attachment; filename="large.bin"',
      });
      let sent = 0;
      const pump = () => {
        while (sent < mb) {
          sent++;
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        res.end();
      };
      return pump();
    }
    case 'trickle': {
      // Sends 1 KB, then the rest only after /api/trickle-release: proves streaming.
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="trickle.txt"' });
      res.write('first-chunk\n'.padEnd(1024, '.'));
      trickleWaiters.push(() => res.end('last-chunk\n'));
      return;
    }
    default:
      res.writeHead(404);
      return res.end();
  }
}
const trickleWaiters = [];

async function serveStatic(res, file, type) {
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
}

function handler(kind) {
  return async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/health') return res.end('ok');
    if (url.pathname === '/trickle-release') {
      trickleWaiters.splice(0).forEach((f) => f());
      return res.end('released');
    }
    if (url.pathname.startsWith('/api/')) return api(req, res, url);
    if (kind !== 'app') return res.writeHead(404).end();
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(page);
    }
    if (url.pathname === '/angular.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><html><head><meta charset="utf-8"><base href="/"></head><body><script type="module" src="/e2e-build/angular-app.js"></script></body></html>');
    }
    if (url.pathname.startsWith('/e2e-build/')) {
      const file = normalize(join(root, 'e2e/.build', url.pathname.slice('/e2e-build/'.length)));
      if (!file.startsWith(join(root, 'e2e/.build'))) return res.writeHead(403).end();
      return serveStatic(res, file, 'text/javascript');
    }
    if (url.pathname === '/ngsw-worker.js') {
      return serveStatic(res, join(root, 'node_modules/@angular/service-worker/ngsw-worker.js'), 'text/javascript');
    }
    if (url.pathname === '/ngsw.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        configVersion: 1,
        timestamp: 1,
        index: '/angular.html',
        assetGroups: [],
        dataGroups: [],
        hashTable: {},
        navigationUrls: [{ positive: true, regex: '^\\/.*$' }],
        navigationRequestStrategy: 'performance',
      }));
    }
    if (url.pathname === '/download-sw.js') return serveStatic(res, join(root, 'dist/download-sw.js'), 'text/javascript');
    if (url.pathname === '/root-sw.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(rootSw);
    }
    if (url.pathname.startsWith('/dist/')) {
      const file = normalize(join(root, url.pathname));
      if (!file.startsWith(join(root, 'dist'))) return res.writeHead(403).end();
      return serveStatic(res, file, TYPES[extname(file)] ?? 'application/octet-stream');
    }
    res.writeHead(404);
    res.end();
  };
}

export function start() {
  return Promise.all(
    Object.entries(PORTS).map(
      ([kind, port]) => new Promise((resolve) => {
        const server = createServer(handler(kind)).listen(port, 'localhost', () => resolve(server));
      }),
    ),
  );
}

// import.meta.main, not an argv/path comparison: on Windows the drive-letter case may differ.
if (import.meta.main) {
  start().then(() => console.log(`e2e server on ${Object.values(PORTS).join(', ')}`));
}
