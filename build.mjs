// Vercel build: copy the static site into dist/ (the output directory in vercel.json).
// Only these files are published; server.mjs, api/ source and tryon-service/ never are.
import { mkdirSync, copyFileSync, rmSync } from 'node:fs';

const FILES = ['index.html', 'tryon.js', 'tryon.css'];
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
for (const f of FILES) copyFileSync(f, `dist/${f}`);
console.log(`Built dist/: ${FILES.join(', ')}`);
