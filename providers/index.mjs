// Virtual try-on provider registry. The frontend only talks to /api/tryon/*, so changing the
// AI backend is a server setting, not a frontend change.
//
// A provider is { id, label, health(), start({ person, garment, category, photoType }) -> jobId, status(jobId) }.
// person/garment are { bytes: Buffer, type: 'image/jpeg' | 'image/png' | 'image/webp' }.

import { selfHostedVton } from './selfhosted.mjs';

export function loadProvider(env = process.env) {
  return selfHostedVton({
    url: (env.TRYON_SERVICE_URL || 'http://127.0.0.1:8001').replace(/\/+$/, ''),
    token: (env.TRYON_SERVICE_TOKEN || '').trim(),
  });
}
