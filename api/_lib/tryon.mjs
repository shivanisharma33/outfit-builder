// VELL try-on API, written once against Web-standard Request/Response so it runs both as
// Vercel functions (api/tryon/*) and inside the local server (server.mjs).
//
//   GET  /api/tryon/config            -> { available, status, reason, device, gpu, vram_gb, model }
//   POST /api/tryon/generate          multipart/form-data: person, garment (files),
//                                     category (tops|bottoms|one-pieces|saree), photoType (model|flat-lay)
//                                     -> 202 { jobId }
//   GET  /api/tryon/status/:jobId     -> { status: queued|processing|completed|failed, image?, error?, code? }
//   Errors are { error, code } with a matching HTTP status.
//
// It is stateless (serverless functions keep no memory between requests): a jobId is the
// service's job id plus an HMAC signature, so only jobs this app started can be polled.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { selfHostedVton } from './selfhosted.mjs';
import { TryOnError } from './errors.mjs';

const CATEGORIES = ['tops', 'bottoms', 'one-pieces', 'saree'];
const PHOTO_TYPES = ['model', 'flat-lay'];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = 2 * MAX_IMAGE_BYTES + 512 * 1024;
const ON_VERCEL = Boolean(process.env.VERCEL);

const SERVICE_URL = (process.env.TRYON_SERVICE_URL || '').trim().replace(/\/+$/, '');
const SERVICE_TOKEN = (process.env.TRYON_SERVICE_TOKEN || '').trim();
const provider = selfHostedVton({
  url: SERVICE_URL || 'http://127.0.0.1:8001',
  token: SERVICE_TOKEN,
  startHint: ON_VERCEL
    ? 'Set TRYON_SERVICE_URL and TRYON_SERVICE_TOKEN in the Vercel project settings to a GPU server running tryon-service.'
    : 'Start it with:  cd tryon-service  then  .venv\\Scripts\\python app.py',
});
// Signing key for job ids. Without a token (local only) a per-process key is fine.
const SIGN_KEY = SERVICE_TOKEN || randomBytes(32).toString('hex');

const fail = (status, code, message) => new TryOnError(status, code, message);
const sig = (id) => createHmac('sha256', SIGN_KEY).update(id).digest('base64url').slice(0, 32);
const signJob = (id) => `${id}.${sig(id)}`;
function verifyJob(jobId) {
  const m = /^([A-Za-z0-9_-]{6,128})\.([A-Za-z0-9_-]{32})$/.exec(jobId || '');
  if (m) {
    const a = Buffer.from(m[2]);
    const b = Buffer.from(sig(m[1]));
    if (a.length === b.length && timingSafeEqual(a, b)) return m[1];
  }
  throw fail(404, 'not_found', 'This try-on job is unknown or has expired. Please generate it again.');
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// The real file type comes from the bytes, not from the name or the browser's claim.
function sniffImage(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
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

async function generate(request) {
  const ctype = request.headers.get('content-type') || '';
  if (!/^multipart\/form-data;/i.test(ctype)) throw fail(415, 'bad_request', 'Expected a multipart/form-data upload.');
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    throw fail(413, 'too_large', 'The images are too large. Each must be 10 MB or smaller.');
  }
  let form;
  try {
    form = await request.formData();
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

  const id = await provider.start({ person, garment, category, photoType });
  console.log(`[try-on] ${provider.id} accepted job ${id}`);
  return json(202, { jobId: signJob(id) });
}

async function status(jobId) {
  const id = verifyJob(jobId);
  const result = await provider.status(id);
  if (result.status === 'completed' || result.status === 'failed') {
    console.log(`[try-on] job ${id} ${result.status}${result.code ? ` (${result.code})` : result.seconds ? ` in ${result.seconds}s on ${result.device}` : ''}`);
  }
  return json(200, result);
}

async function config() {
  if (ON_VERCEL && !SERVICE_URL) {
    return json(200, {
      available: false,
      status: 'down',
      reason: 'AI try-on is not connected on this deployment. Set TRYON_SERVICE_URL and TRYON_SERVICE_TOKEN in the Vercel project settings to a GPU server running tryon-service.',
      model: provider.label,
    });
  }
  let h;
  try {
    h = await provider.health();
  } catch (err) {
    const known = err instanceof TryOnError;
    return json(200, {
      available: false,
      status: known && err.code === 'service_auth' ? 'auth' : 'down',
      reason: known ? err.message : 'The AI try-on service could not be reached.',
      model: provider.label,
    });
  }
  return json(200, {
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

/** Route one /api/tryon/* request. Always resolves to a Response. */
export async function handle(request) {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === '/api/tryon/config' && request.method === 'GET') return await config();
    if (pathname === '/api/tryon/generate' && request.method === 'POST') return await generate(request);
    const m = /^\/api\/tryon\/status\/([^/]{1,200})$/.exec(pathname);
    if (m && request.method === 'GET') return await status(decodeURIComponent(m[1]));
    return json(404, { error: 'Not found.', code: 'not_found' });
  } catch (err) {
    const known = err instanceof TryOnError;
    if (!known) console.error('[try-on]', err);
    else console.log(`[try-on] error ${err.status} ${err.code}`);
    return json(known ? err.status : 500, known
      ? { error: err.message, code: err.code }
      : { error: 'Something went wrong on the server. Please try again.', code: 'server_error' });
  }
}

/** Startup log line for the local server. */
export async function describeService() {
  try {
    const h = await provider.health();
    return `${h.status}${h.device ? ` on ${h.gpu || h.device}` : ''}${h.reason ? ` - ${h.reason}` : ''}`;
  } catch (err) {
    return `not reachable (${err.message})`;
  }
}
