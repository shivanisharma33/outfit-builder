// VELL local server: serves the studio and runs the same /api/tryon/* handler that Vercel
// runs as functions (api/tryon/*). Zero dependencies (Node 20.12+).
//
//   node server.mjs        ->  http://localhost:5173
//
// .env next to this file (optional) is loaded with Node's built-in process.loadEnvFile.
// The API itself is documented in api/_lib/tryon.mjs.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(ROOT, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

// Imported after .env is loaded, because the handler reads its settings at import time.
const { handle, describeService } = await import('./api/_lib/tryon.mjs');

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 21 * 1024 * 1024;

// Only these files are served. .env, server.mjs and api/ source are never reachable.
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/tryon.js': ['tryon.js', 'text/javascript; charset=utf-8'],
  '/tryon.css': ['tryon.css', 'text/css; charset=utf-8'],
};
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('too large'), { tooLarge: true }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function api(req, res) {
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      body = await readBody(req);
    } catch (err) {
      res.writeHead(err.tooLarge ? 413 : 400, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(err.tooLarge
        ? { error: 'The images are too large. Each must be 10 MB or smaller.', code: 'too_large' }
        : { error: 'The upload could not be read. Please try again.', code: 'bad_request' }));
    }
  }
  const request = new Request(`http://${req.headers.host || 'localhost'}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body,
  });
  const response = await handle(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body).pipe(res);
  else res.end();
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (pathname.startsWith('/api/')) return await api(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, BASE_HEADERS);
      return res.end('Method not allowed');
    }
    const entry = STATIC_FILES[pathname];
    if (!entry) {
      res.writeHead(404, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const data = await readFile(path.join(ROOT, 'public', entry[0]));
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) {
      res.writeHead(500, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Something went wrong on the server. Please try again.', code: 'server_error' }));
    }
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`VELL studio: http://localhost:${PORT}`);
  console.log(`AI try-on service: ${await describeService()}`);
});
