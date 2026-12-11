// VELL server: serves the studio and proxies AI virtual try-on to the self-hosted
// FASHN VTON v1.5 service (tryon-service/, Python). No paid API and no API key.
// Zero dependencies (Node 20.12+).
//
//   node server.mjs        ->  http://localhost:5173
//
// .env next to this file (optional) is loaded with Node's built-in process.loadEnvFile.
//
// API
//   GET  /api/tryon/config            -> { available, status, reason, device, gpu, vram_gb, model }
//   POST /api/tryon/generate          multipart/form-data: person, garment (files),
//                                     category (tops|bottoms|one-pieces|saree), photoType (model|flat-lay)
//                                     -> 202 { jobId }
//   GET  /api/tryon/status/:jobId     -> { status: queued|processing|completed|failed, image?, error?, code? }
//   Errors are { error, code } with a matching HTTP status.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(ROOT, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const { loadProvider } = await import('./providers/index.mjs');
const { TryOnError } = await import('./providers/errors.mjs');
const provider = loadProvider();
const CATEGORIES = ['tops', 'bottoms', 'one-pieces', 'saree'];
const PHOTO_TYPES = ['model', 'flat-lay'];

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = 2 * MAX_IMAGE_BYTES + 512 * 1024;
const JOB_TTL_MS = 30 * 60 * 1000;

// Only these files are served. .env, server.mjs and providers/ are never reachable.
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/tryon.js': ['tryon.js', 'text/javascript; charset=utf-8'],
  '/tryon.css': ['tryon.css', 'text/css; charset=utf-8'],
};

// The real file type comes from the bytes, not from the name or the browser's claim.
function sniffImage(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Jobs this server started: only these can be polled. Holds no image data.
const jobs = new Map();
setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) if (job.created < cutoff) jobs.delete(id);
}, 60_000).unref();

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
const sendApi = (res, status, body) => send(res, status, body, { 'Cache-Control': 'no-store' });
const fail = (status, code, message) => new TryOnError(status, code, message);

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) {
      req.resume();
      return reject(fail(413, 'too_large', 'The images are too large. Each must be 10 MB or smaller.'));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        reject(fail(413, 'too_large', 'The images are too large. Each must be 10 MB or smaller.'));
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readImage(form, field, label) {
  const file = form.get(field);
  if (!file || typeof file === 'string') throw fail(400, 'missing_image', `${label} is missing. Upload it and try again.`);
  if (file.size > MAX_IMAGE_BYTES) throw fail(413, 'too_large', `${label} is larger than 10 MB.`);
  const bytes = Buffer.from(await file.arrayBuffer());
  const type = sniffImage(bytes);
  if (!type) throw fail(415, 'unsupported_type', `${label} is not a JPG, PNG or WEBP image.`);
  return { bytes, type };
}

async function generate(req, res) {
  const ctype = req.headers['content-type'] || '';
  if (!/^multipart\/form-data;/i.test(ctype)) throw fail(415, 'bad_request', 'Expected a multipart/form-data upload.');
  const body = await readBody(req, MAX_BODY_BYTES);
  let form;
  try {
    form = await new Response(body, { headers: { 'content-type': ctype } }).formData();
  } catch {
    throw fail(400, 'bad_request', 'The upload could not be read. Please try again.');
  }
  const category = String(form.get('category') || '');
  const photoType = String(form.get('photoType') || 'model');
  if (!CATEGORIES.includes(category)) throw fail(422, 'bad_category', 'Choose what kind of outfit this is: top, bottom, full-body or saree.');
  if (!PHOTO_TYPES.includes(photoType)) throw fail(422, 'bad_photo_type', 'Choose whether the outfit photo is worn by a person or a flat product shot.');
  const person = await readImage(form, 'person', 'Your photo');
  const garment = await readImage(form, 'garment', 'The outfit image');
  console.log(`[try-on] received person ${(person.bytes.length / 1024).toFixed(0)} KB ${person.type}, garment ${(garment.bytes.length / 1024).toFixed(0)} KB ${garment.type}, ${category}/${photoType}`);

  const jobId = await provider.start({ person, garment, category, photoType });
  jobs.set(jobId, { created: Date.now() });
  console.log(`[try-on] ${provider.id} accepted job ${jobId}`);
  sendApi(res, 202, { jobId });
}

async function status(res, jobId) {
  if (!jobs.has(jobId)) throw fail(404, 'not_found', 'This try-on job is unknown or has expired. Please generate it again.');
  const result = await provider.status(jobId);
  if (result.status === 'completed' || result.status === 'failed') {
    jobs.delete(jobId);
    console.log(`[try-on] job ${jobId} ${result.status}${result.code ? ` (${result.code})` : result.seconds ? ` in ${result.seconds}s on ${result.device}` : ''}`);
  }
  sendApi(res, 200, result);
}

async function config(res) {
  let h;
  try {
    h = await provider.health();
  } catch (err) {
    const known = err instanceof TryOnError;
    return sendApi(res, 200, { available: false, status: known && err.code === 'service_auth' ? 'auth' : 'down', reason: known ? err.message : 'The AI try-on service could not be reached.', model: provider.label });
  }
  sendApi(res, 200, {
    available: h.status === 'ready',
    status: h.status,
    reason: h.reason || '',
    model: provider.label,
    device: h.device,
    gpu: h.gpu,
    vram_gb: h.vram_gb,
    experimental: h.experimental_categories || [],
  });
}

async function serveStatic(res, pathname) {
  const entry = STATIC_FILES[pathname];
  if (!entry) return send(res, 404, 'Not found');
  const data = await readFile(path.join(ROOT, entry[0]));
  send(res, 200, data, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (pathname === '/api/tryon/config' && req.method === 'GET') return await config(res);
    if (pathname === '/api/tryon/generate' && req.method === 'POST') return await generate(req, res);
    const m = /^\/api\/tryon\/status\/([A-Za-z0-9_-]{6,128})$/.exec(pathname);
    if (m && req.method === 'GET') return await status(res, m[1]);
    if (pathname.startsWith('/api/')) return sendApi(res, 404, { error: 'Not found.', code: 'not_found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return await serveStatic(res, pathname);
  } catch (err) {
    const known = err instanceof TryOnError;
    if (!known) console.error('[server]', err);
    else console.log(`[try-on] error ${err.status} ${err.code}`);
    if (!res.headersSent) {
      sendApi(res, known ? err.status : 500, known
        ? { error: err.message, code: err.code }
        : { error: 'Something went wrong on the server. Please try again.', code: 'server_error' });
    }
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`VELL studio: http://localhost:${PORT}`);
  try {
    const h = await provider.health();
    console.log(`AI try-on service: ${h.status}${h.device ? ` on ${h.gpu || h.device}` : ''}${h.reason ? ` - ${h.reason}` : ''}`);
  } catch (err) {
    console.log(`AI try-on service: not reachable (${err.message})`);
  }
});
