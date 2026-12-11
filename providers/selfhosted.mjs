// Self-hosted FASHN VTON v1.5 (open source, Apache-2.0) via the Python service in tryon-service/.
// Node never runs inference itself: it forwards uploads over an internal HTTP call and polls,
// so long generations never block the Node event loop.

import { TryOnError } from './errors.mjs';

const START_HINT = 'Start it with:  cd tryon-service  then  .venv\\Scripts\\python app.py';

export function selfHostedVton({ url, token }) {
  async function call(path, init = {}, timeoutMs = 15_000) {
    let res;
    try {
      res = await fetch(url + path, {
        ...init,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError') throw new TryOnError(504, 'service_timeout', 'The AI try-on service did not respond in time.');
      throw new TryOnError(503, 'service_down', `The AI try-on service is not running. ${START_HINT}`);
    }
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) {
      if (res.status === 401) {
        throw new TryOnError(502, 'service_auth', 'VELL could not authenticate with the AI try-on service. TRYON_SERVICE_TOKEN must be the same in both .env files.');
      }
      const d = body?.detail;
      if (d && typeof d === 'object' && d.message) throw new TryOnError(res.status, d.code || 'service_error', d.message);
      throw new TryOnError(502, 'service_error', 'The AI try-on service returned an unexpected error.');
    }
    return body;
  }

  return {
    id: 'fashn-vton-1.5',
    label: 'FASHN VTON v1.5 (open source, self-hosted)',

    async health() {
      return call('/health', {}, 4_000);
    },

    async start({ person, garment, category, photoType }) {
      const form = new FormData();
      form.append('person_image', new Blob([person.bytes], { type: person.type }), 'person');
      form.append('garment_image', new Blob([garment.bytes], { type: garment.type }), 'garment');
      form.append('category', category);
      form.append('garment_photo_type', photoType);
      const r = await call('/jobs', { method: 'POST', body: form }, 60_000);
      if (!r?.job_id) throw new TryOnError(502, 'service_error', 'The AI try-on service did not return a job id.');
      return r.job_id;
    },

    async status(id) {
      const r = await call(`/jobs/${encodeURIComponent(id)}`);
      if (r.status === 'completed') {
        if (!r.image_base64) throw new TryOnError(502, 'no_result', 'The AI finished but returned no image.');
        return {
          status: 'completed',
          image: `data:${r.mime || 'image/png'};base64,${r.image_base64}`,
          experimental: Boolean(r.experimental),
          seconds: r.seconds,
          device: r.device,
        };
      }
      if (r.status === 'failed') return { status: 'failed', code: r.code || 'generation_failed', error: r.message || 'The try-on generation failed.' };
      if (r.status === 'queued') return { status: 'queued', position: r.position };
      return { status: 'processing', elapsed: r.elapsed };
    },
  };
}
