/* ===== VELL · Personal AI Try-On =====
   Upload a photo of yourself and any outfit, and the server sends both to the
   FASHN try-on model. Nothing here composites images: the result shown is the
   image the AI service returned. Talks only to this app's own /api/tryon endpoints. */
(() => {
  'use strict';

  const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  const EXT_RE = /\.(jpe?g|png|webp)$/i;
  const MAX_BYTES = 10 * 1024 * 1024;
  const MIN_SIDE = 256;
  const MAX_SIDE = 1536; // long side sent to the provider (the model outputs 576x864; keeps both photos under hosting upload limits)
  const POLL_TIMEOUT_MS = 10 * 60 * 1000; // GPU
  const CPU_POLL_TIMEOUT_MS = 6 * 60 * 60 * 1000; // CPU inference can genuinely take hours

  const SVG = {
    upload: '<path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    sparkle: '<path d="M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8z"/><path d="M19 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
    download: '<path d="M12 4v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    hanger: '<path d="M10 5a2 2 0 1 1 2 2v1.5"/><path d="M12 8.5L3.4 15c-.8.6-.4 1.9.6 1.9h16c1 0 1.4-1.3.6-1.9L12 8.5"/>',
    user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
    reset: '<path d="M4 12a8 8 0 1 0 2.4-5.7L4 8.5"/><path d="M4 4v4.5h4.5"/>',
    arrows: '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  };
  const ic = (n, s = 20) =>
    `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[n]}</svg>`;

  const SLOTS = {
    person: {
      num: '01', label: 'YOUR PHOTO', title: 'Upload Your Photo', pick: 'Choose photo', name: 'Your photo',
      text: 'Upload a clear photograph to see how different outfits look on you.',
      tips: ['Full body in frame', 'Facing the camera', 'Good, even light', 'Just you in the photo'],
    },
    garment: {
      num: '02', label: 'OUTFIT', title: 'Upload Outfit', pick: 'Choose outfit', name: 'The outfit image',
      text: 'Choose any outfit you want to try on.',
      tips: ['Shop product photos work', 'Flat-lay or worn', 'Whole garment visible', 'No collage or text'],
    },
  };

  const state = {
    person: null, garment: null, result: null,
    server: 'checking', // checking | down | unconfigured | ready
    svc: null, // last /api/tryon/config response
    category: null, // tops | bottoms | one-pieces | saree
    photoType: 'model', // model | flat-lay
    busy: false, token: 0, open: false,
  };

  /* ---------- DOM ---------- */
  const slotHtml = (key) => {
    const s = SLOTS[key];
    return `
    <article class="to-slot to-card" data-slot="${key}">
      <div class="to-slot-head"><span class="to-num">${s.num}</span><span class="to-lbl">${s.label}</span><span class="to-meta"></span></div>
      <div class="to-area" tabindex="0" role="button" aria-label="${s.title}">
        <div class="to-empty">
          <span class="to-up">${ic('upload', 28)}</span>
          <h3>${s.title}</h3>
          <p>${s.text}</p>
          <span class="to-pick">${s.pick}</span>
          <small>JPG, PNG or WEBP · up to 10 MB · or drop it here</small>
        </div>
        <img alt="${key === 'person' ? 'Your uploaded photo' : 'Your uploaded outfit'}" hidden>
      </div>
      <input type="file" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" hidden>
      <div class="to-slot-foot">
        <ul class="to-tips">${s.tips.map((t) => `<li>${t}</li>`).join('')}</ul>
        <div class="to-actions" hidden>
          <button class="to-btn" data-act="replace">${ic('upload', 16)}Replace</button>
          <button class="to-btn" data-act="remove">${ic('close', 16)}Remove</button>
        </div>
      </div>
      <div class="to-warn" hidden></div>
      <div class="to-err" role="alert" hidden></div>
    </article>`;
  };

  const root = document.createElement('div');
  root.id = 'to';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'VELL personal AI try-on');
  root.innerHTML = `
  <div class="to-shell">
    <header class="to-head">
      <button class="to-back" data-act="close" aria-label="Back to the studio">${ic('back', 18)}<span>Studio</span></button>
      <div class="to-brand"><span class="to-wm">VELL</span><span class="to-sub">PERSONAL TRY-ON</span></div>
      <ol class="to-steps" aria-label="Progress">
        <li data-step="1"><b>1</b>Photo</li><li data-step="2"><b>2</b>Outfit</li><li data-step="3"><b>3</b>Generate</li><li data-step="4"><b>4</b>Result</li>
      </ol>
    </header>

    <div class="to-intro">
      <h1>See any outfit on <em>you</em>.</h1>
      <p>Upload a photo of yourself and a photo of any outfit, from a shop, a magazine or your own wardrobe. The AI dresses you in it and keeps your face, body, skin tone and pose.</p>
    </div>

    <div class="to-banner" role="status" hidden></div>

    <div data-view="upload">
      <section class="to-upload">${slotHtml('person')}${slotHtml('garment')}</section>
      <section class="to-gen to-card">
        <div class="to-gen-left">
          <div class="to-field"><span class="to-flabel">What is the outfit?</span>
            <div class="to-chips" data-group="category" role="radiogroup" aria-label="Outfit type">
              <button type="button" role="radio" data-val="tops">Top <small>shirt · kurti · blazer</small></button>
              <button type="button" role="radio" data-val="bottoms">Bottom <small>trousers · skirt</small></button>
              <button type="button" role="radio" data-val="one-pieces">Full-body <small>dress · jumpsuit</small></button>
              <button type="button" role="radio" data-val="saree">Saree <small>experimental</small></button>
            </div>
          </div>
          <p class="to-warn to-exp" hidden>Saree support is experimental. FASHN VTON v1.5 has no saree category, so VELL sends it as a full-body garment. The drape, pleats, border and pallu may not come out accurately.</p>
          <div class="to-field"><span class="to-flabel">The outfit photo shows it…</span>
            <div class="to-chips" data-group="photoType" role="radiogroup" aria-label="Outfit photo type">
              <button type="button" role="radio" data-val="model" class="on" aria-checked="true">Worn by a person</button>
              <button type="button" role="radio" data-val="flat-lay">On its own <small>flat-lay · product shot</small></button>
            </div>
          </div>
          <label class="to-note"><span>Styling note <i>(optional, not used by the AI)</i></span>
            <input type="text" maxlength="200" placeholder="e.g. for a wedding next month"></label>
          <label class="to-consent"><input type="checkbox">
            <span>I agree that both photos are processed by VELL's own AI try-on service. They are held in memory only while the image is generated, are not written to disk, and are not sent to any outside company.</span></label>
        </div>
        <div class="to-cta-wrap">
          <button class="to-cta" disabled>TRY THIS OUTFIT ON ME</button>
          <p class="to-hint" aria-live="polite"></p>
        </div>
        <div class="to-err" role="alert" hidden></div>
      </section>
    </div>

    <section class="to-loading to-card" data-view="loading" hidden aria-live="polite">
      <div class="to-lprev"><img alt=""><div class="to-lgarment"><img alt=""></div><div class="to-scan"></div></div>
      <div class="to-ltext">
        <h2>Tailoring the outfit to you</h2>
        <p>The AI reads your pose and proportions, then fits the garment's fabric, colour and drape to your body. <span class="to-eta"></span></p>
        <ol class="to-phases">
          <li data-ph="upload"><i></i>Preparing your photos...</li>
          <li data-ph="queue"><i></i>Understanding the outfit...</li>
          <li data-ph="processing"><i></i>Creating your virtual try-on...</li>
          <li data-ph="final"><i></i>Finalizing your look...</li>
        </ol>
        <div class="to-bar"><span></span></div>
        <div class="to-lmeta"><span><span class="to-elapsed">0s elapsed</span><span class="to-qpos"></span></span><button class="to-btn" data-act="cancel">Cancel</button></div>
      </div>
    </section>

    <section class="to-result to-card" data-view="result" hidden>
      <div class="to-cmp">
        <img class="to-after" alt="AI try-on result">
        <div class="to-before"><img alt="Your original photo"></div>
        <span class="to-tag b">BEFORE</span><span class="to-tag a">AFTER</span>
        <div class="to-line"></div><div class="to-knob">${ic('arrows', 20)}</div>
        <input type="range" min="0" max="100" value="50" step="0.1" aria-label="Before and after comparison">
      </div>
      <aside class="to-side">
        <span class="to-expbadge" hidden>EXPERIMENTAL · SAREE</span>
        <h2>Here's you in it.</h2>
        <p>Drag the slider to compare your original photo with the AI try-on.</p>
        <div class="to-trio">
          <button data-lb="person"><span data-thumb="person"></span>Original</button>
          <button data-lb="garment"><span data-thumb="garment"></span>Outfit</button>
          <button data-lb="result"><span data-thumb="result"></span>Try-on</button>
        </div>
        <div class="to-acts">
          <button class="to-btn primary" data-act="download">${ic('download', 18)}Download result</button>
          <button class="to-btn" data-act="full">${ic('expand', 18)}View full size</button>
          <div class="row2">
            <button class="to-btn" data-act="another">${ic('hanger', 18)}Try another outfit</button>
            <button class="to-btn" data-act="change-photo">${ic('user', 18)}Change my photo</button>
          </div>
          <button class="to-btn" data-act="start-over">${ic('reset', 18)}Start over</button>
        </div>
        <p class="to-fine">Generated by FASHN VTON v1.5, an open-source model (Apache-2.0) running on VELL's own server, at 576×864. AI results can differ from how a garment really fits.</p>
      </aside>
    </section>
  </div>

  <div class="to-lb" hidden>
    <button class="to-lb-close" data-act="lb-close" aria-label="Close preview">${ic('close', 20)}</button>
    <img alt="">
    <div class="to-lb-bar">
      <button class="to-btn" data-lbset="person">Original</button>
      <button class="to-btn" data-lbset="garment">Outfit</button>
      <button class="to-btn" data-lbset="result">Try-on</button>
    </div>
  </div>
  <div class="to-toast" role="status">${ic('check', 18)}<span></span></div>`;
  document.body.appendChild(root);

  const q = (s, r = root) => r.querySelector(s);
  const qa = (s, r = root) => [...r.querySelectorAll(s)];
  const slotEls = Object.fromEntries(
    Object.keys(SLOTS).map((k) => {
      const el = q(`[data-slot="${k}"]`);
      return [k, { el, area: q('.to-area', el), img: q('.to-area img', el), empty: q('.to-empty', el), input: q('input[type=file]', el),
        meta: q('.to-meta', el), tips: q('.to-tips', el), actions: q('.to-actions', el), err: q('.to-err', el), warn: q('.to-warn', el) }];
    })
  );
  const cta = q('.to-cta'), hint = q('.to-hint'), consent = q('.to-consent input'), note = q('.to-note input');
  const genErr = q('.to-gen .to-err'), banner = q('.to-banner');
  const cmp = q('.to-cmp'), cmpRange = q('.to-cmp input');
  const lb = q('.to-lb'), lbImg = q('.to-lb img');
  const stage = document.getElementById('stage');

  /* entry points: a pill in the studio's top bar and a floating button on small screens */
  if (stage) {
    const openBtn = document.createElement('button');
    openBtn.id = 'toOpen';
    openBtn.className = 'glass';
    openBtn.innerHTML = `${ic('sparkle', 18)}TRY ON ME`;
    openBtn.addEventListener('click', open);
    stage.appendChild(openBtn);
  }
  const fab = document.createElement('button');
  fab.id = 'toFab';
  fab.innerHTML = `${ic('sparkle', 18)}TRY ON ME`;
  fab.addEventListener('click', open);
  document.body.appendChild(fab);

  /* ---------- helpers ---------- */
  let toastT;
  function toast(msg) {
    const t = q('.to-toast');
    q('span', t).textContent = msg;
    t.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => t.classList.remove('show'), 2200);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const show = (el, on) => { el.hidden = !on; };
  const setMsg = (el, msg) => { el.textContent = msg || ''; show(el, Boolean(msg)); };

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('This image could not be opened. It may be damaged or in an unsupported format.'));
      img.src = src;
    });
  }

  // Validates the file, then downsizes it for upload. The pixels are only re-encoded, never altered.
  async function prepare(file, key) {
    const typeOk = TYPES.includes(file.type) || (!file.type && EXT_RE.test(file.name));
    if (!typeOk) {
      const ext = (file.name.split('.').pop() || '').toUpperCase();
      throw new Error(`${ext ? ext + ' files are' : 'This file type is'} not supported. Use a JPG, PNG or WEBP image.`);
    }
    if (file.size > MAX_BYTES) throw new Error(`This image is ${(file.size / 1048576).toFixed(1)} MB. The limit is 10 MB.`);
    if (file.size === 0) throw new Error('This file is empty.');

    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      const w = img.naturalWidth, h = img.naturalHeight;
      if (Math.min(w, h) < MIN_SIDE) throw new Error(`This image is too small (${w}×${h}). Use one that is at least ${MIN_SIDE} px on its shorter side.`);
      if (Math.max(w, h) / Math.min(w, h) > 16) throw new Error('This image is too long and narrow. Crop it closer to a normal photo shape.');

      const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
      const cw = Math.round(w * scale), ch = Math.round(h * scale);
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // transparent product cut-outs become white, not black
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, cw, ch);
      const dataURL = canvas.toDataURL('image/jpeg', 0.92);
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('This image could not be prepared for upload.'))), 'image/jpeg', 0.92));

      const warnings = [];
      if (key === 'person' && w > h * 1.15) warnings.push('This is a landscape photo. A portrait, full-body photo gives the most accurate fit.');
      if (Math.min(w, h) < 512) warnings.push('This image is low resolution, so the result may look soft.');
      return { dataURL, blob, w, h, sentW: cw, sentH: ch, name: file.name, warning: warnings.join(' ') };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /* ---------- slots ---------- */
  function renderSlot(key) {
    const s = slotEls[key], data = state[key];
    s.area.classList.toggle('filled', Boolean(data));
    show(s.empty, !data);
    show(s.img, Boolean(data));
    show(s.actions, Boolean(data));
    show(s.tips, !data);
    s.area.setAttribute('aria-label', data ? `${SLOTS[key].name} uploaded` : SLOTS[key].title);
    s.area.tabIndex = data ? -1 : 0;
    if (data) {
      s.img.src = data.dataURL;
      s.img.classList.remove('in');
      void s.img.offsetWidth;
      s.img.classList.add('in');
      s.meta.textContent = `${data.name} · ${data.w}×${data.h}`;
      s.meta.title = data.name;
    } else {
      s.img.removeAttribute('src');
      s.meta.textContent = '';
    }
    setMsg(s.warn, data?.warning);
  }

  async function handleFile(key, file) {
    const s = slotEls[key];
    setMsg(s.err, '');
    if (!file) return;
    try {
      state[key] = await prepare(file, key);
      state.result = null;
      renderSlot(key);
      setMsg(genErr, '');
    } catch (e) {
      setMsg(s.err, e.message);
    }
    update();
  }

  function clearSlot(key) {
    state[key] = null;
    setMsg(slotEls[key].err, '');
    renderSlot(key);
    update();
  }

  for (const key of Object.keys(SLOTS)) {
    const s = slotEls[key];
    const pickFile = () => { if (!state.busy) s.input.click(); };
    s.area.addEventListener('click', () => { if (!state[key]) pickFile(); });
    s.area.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !state[key]) { e.preventDefault(); pickFile(); }
    });
    s.input.addEventListener('change', () => {
      handleFile(key, s.input.files[0]);
      s.input.value = ''; // allow picking the same file again
    });
    q('[data-act="replace"]', s.el).addEventListener('click', pickFile);
    q('[data-act="remove"]', s.el).addEventListener('click', () => clearSlot(key));

    let depth = 0;
    s.area.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; s.area.classList.add('drag'); });
    s.area.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    s.area.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; s.area.classList.remove('drag'); } });
    s.area.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      s.area.classList.remove('drag');
      if (state.busy) return;
      const file = e.dataTransfer.files[0];
      if (file) handleFile(key, file);
      else setMsg(s.err, 'Drop an image file from your device. Images dragged from web pages are not supported, so save the image first.');
    });
  }
  // A file dropped outside a slot should not make the browser navigate away from the app.
  root.addEventListener('dragover', (e) => e.preventDefault());
  root.addEventListener('drop', (e) => e.preventDefault());

  /* ---------- state → UI ---------- */
  function update() {
    const view = state.busy ? 'loading' : state.result ? 'result' : 'upload';
    qa('[data-view]').forEach((v) => show(v, v.dataset.view === view));

    const steps = { 1: Boolean(state.person), 2: Boolean(state.garment), 3: Boolean(state.result), 4: false };
    const current = state.result ? 4 : state.busy || (state.person && state.garment) ? 3 : state.person ? 2 : 1;
    qa('.to-steps li').forEach((li) => {
      const n = +li.dataset.step;
      li.classList.toggle('done', steps[n] && n !== current);
      li.classList.toggle('on', n === current);
    });

    // The button depends only on what the user controls. Server problems are not guessed here:
    // the server's real reason is shown when the request is made.
    let reason = '';
    if (!state.person && !state.garment) reason = 'Upload your photo and an outfit to continue.';
    else if (!state.person) reason = 'Now upload your photo.';
    else if (!state.garment) reason = 'Now upload the outfit you want to try.';
    else if (!state.category) reason = 'Choose what kind of outfit it is.';
    else if (!consent.checked) reason = 'Tick the box to agree to your photos being processed.';
    cta.disabled = Boolean(reason) || state.busy;
    const svc = state.svc || {};
    hint.textContent = reason || (state.server !== 'ready'
      ? 'Ready to send. The AI service will confirm it can run.'
      : svc.device === 'cpu' ? 'Ready. Running on CPU, so this can take a very long time.' : 'Ready. On a GPU this usually takes under a minute.');
    show(q('.to-exp'), state.category === 'saree');

    const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const msg = {
      'web-down': `<b>The VELL server isn't running.</b> In the project folder run <code>node server.mjs</code>, then open <code>http://localhost:5173</code>.`,
      down: `<b>The AI try-on service isn't running.</b> It runs the open-source FASHN VTON v1.5 model next to VELL. In the <code>tryon-service</code> folder run <code>.venv\\Scripts\\python app.py</code>. Setup steps are in <code>README.md</code>.`,
      auth: `<b>VELL can't authenticate with the AI service.</b> ${esc(svc.reason)}`,
      starting: '<b>The AI model is starting…</b> This page will update when it is ready.',
      loading: '<b>The AI model is loading…</b> This takes a minute or two after the service starts. This page will update when it is ready.',
      unavailable: `<b>AI try-on can't run on this machine yet.</b> ${esc(svc.reason)}`,
      error: `<b>The AI model failed to start.</b> ${esc(svc.reason)}`,
    }[state.server];
    if (msg) {
      banner.innerHTML = `${ic('info', 18)}<div>${msg}</div>`;
      show(banner, true);
    } else if (state.server === 'ready' && svc.device === 'cpu') {
      banner.innerHTML = `${ic('info', 18)}<div><b>Running on CPU.</b> No compatible GPU, so one try-on can take hours. A GPU with about 8 GB of VRAM brings this down to seconds.</div>`;
      show(banner, true);
    } else show(banner, false);
  }

  let recheckT;
  async function checkServer() {
    clearTimeout(recheckT);
    try {
      const r = await fetch('/api/tryon/config', { cache: 'no-store' });
      if (!r.ok) throw new Error();
      state.svc = await r.json();
      state.server = state.svc.status === 'ready' ? 'ready' : state.svc.status;
    } catch {
      state.svc = null;
      state.server = 'web-down';
    }
    update();
    // Keep the banner honest while the screen is open: the service may start or finish loading.
    if (state.open && state.server !== 'ready') recheckT = setTimeout(checkServer, 5000);
  }

  /* ---------- generation ---------- */
  async function api(url, init = {}) {
    let res;
    try {
      res = await fetch(url, { cache: 'no-store', ...init });
    } catch {
      throw new Error('Could not reach the VELL server. Check that it is still running and try again.');
    }
    let body = {};
    try { body = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      if (res.status === 413 && !body.error) throw new Error('The photos are too large to upload. Try smaller images.');
      throw new Error(body.error || `The request failed (HTTP ${res.status}).`);
    }
    return body;
  }

  // Phases follow what the server actually reports. There is no invented percentage.
  let timer, t0;
  const PH = ['upload', 'queue', 'processing', 'final'];
  function setPhase(ph) {
    const idx = PH.indexOf(ph);
    qa('.to-phases li').forEach((li, i) => {
      li.classList.toggle('done', i < idx);
      li.classList.toggle('on', i === idx);
    });
  }
  function startTimer() {
    t0 = Date.now();
    const el = q('.to-elapsed');
    el.textContent = '0s elapsed';
    clearInterval(timer);
    timer = setInterval(() => { el.textContent = `${Math.floor((Date.now() - t0) / 1000)}s elapsed`; }, 500);
  }
  function stopTimer() { clearInterval(timer); }

  async function poll(jobId, token) {
    const started = Date.now();
    let delay = 1500;
    for (;;) {
      await sleep(delay);
      if (token !== state.token) return null;
      const j = await api(`/api/tryon/status/${encodeURIComponent(jobId)}`);
      if (token !== state.token) return null;
      if (j.status === 'completed') return j;
      if (j.status === 'failed') throw new Error(j.error || 'The try-on generation failed. Please try again.');
      setPhase(j.status === 'processing' ? 'processing' : 'queue');
      q('.to-qpos').textContent = j.status === 'queued' && j.position > 1 ? ` · ${j.position - 1} ahead of you` : '';
      const limit = state.svc?.device === 'cpu' ? CPU_POLL_TIMEOUT_MS : POLL_TIMEOUT_MS;
      if (Date.now() - started > limit) throw new Error('The try-on is taking much longer than expected. The AI service may be overloaded. Please try again later.');
      delay = Math.min(delay + 500, 3000);
    }
  }

  async function generate() {
    if (cta.disabled) return;
    const token = ++state.token;
    state.busy = true;
    setMsg(genErr, '');
    q('.to-lprev > img').src = state.person.dataURL;
    q('.to-lgarment img').src = state.garment.dataURL;
    setPhase('upload');
    startTimer();
    q('.to-qpos').textContent = '';
    q('.to-eta').textContent = state.svc?.device === 'cpu'
      ? 'This machine has no compatible GPU, so this will take a very long time (possibly hours). You can leave this screen open.'
      : 'On a GPU this usually takes under a minute.';
    update();
    root.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const form = new FormData();
      form.append('person', state.person.blob, 'person.jpg');
      form.append('garment', state.garment.blob, 'outfit.jpg');
      form.append('category', state.category);
      form.append('photoType', state.photoType);
      const { jobId } = await api('/api/tryon/generate', { method: 'POST', body: form });
      if (token !== state.token) return;
      setPhase('queue');
      const done = await poll(jobId, token);
      if (!done || token !== state.token) return;
      setPhase('final');
      const img = await loadImage(done.image);
      if (token !== state.token) return;
      state.result = { dataURL: done.image, w: img.naturalWidth, h: img.naturalHeight, experimental: Boolean(done.experimental) };
      state.busy = false;
      stopTimer();
      renderResult();
      update();
      toast('Your try-on is ready');
    } catch (e) {
      if (token !== state.token) return;
      state.busy = false;
      stopTimer();
      update();
      setMsg(genErr, e.message);
      genErr.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  function cancel() {
    state.token++;
    state.busy = false;
    stopTimer();
    update();
    toast('Stopped waiting for this try-on');
  }

  /* ---------- result ---------- */
  function setCmp(v) { cmp.style.setProperty('--x', `${v}%`); }
  function renderResult() {
    const r = state.result;
    show(q('.to-expbadge'), r.experimental);
    q('.to-after', cmp).src = r.dataURL;
    q('.to-before img', cmp).src = state.person.dataURL;
    const ratio = r.w / r.h;
    cmp.style.aspectRatio = `${r.w} / ${r.h}`;
    cmp.style.maxWidth = `min(100%, calc(76vh * ${ratio.toFixed(4)}))`;
    cmpRange.value = 50;
    setCmp(50);
    q('[data-thumb="person"]').style.backgroundImage = `url("${state.person.dataURL}")`;
    q('[data-thumb="garment"]').style.backgroundImage = `url("${state.garment.dataURL}")`;
    q('[data-thumb="result"]').style.backgroundImage = `url("${r.dataURL}")`;
    root.scrollTo({ top: 0, behavior: 'smooth' });
  }
  cmpRange.addEventListener('input', () => setCmp(cmpRange.value));

  async function download() {
    if (!state.result) return;
    try {
      const blob = await (await fetch(state.result.dataURL)).blob();
      const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vell-try-on-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Download started');
    } catch {
      toast('The download could not be started');
    }
  }

  /* ---------- lightbox ---------- */
  function lbSet(which) {
    const src = which === 'result' ? state.result?.dataURL : state[which]?.dataURL;
    if (!src) return;
    lbImg.src = src;
    lbImg.alt = { person: 'Your original photo', garment: 'The outfit', result: 'AI try-on result' }[which];
    qa('[data-lbset]').forEach((b) => b.classList.toggle('on', b.dataset.lbset === which));
  }
  function lbOpen(which) { lbSet(which); show(lb, true); q('.to-lb-close').focus(); }
  function lbClose() { show(lb, false); }
  lb.addEventListener('click', (e) => { if (e.target === lb) lbClose(); });

  /* ---------- open / close ---------- */
  let lastFocus = null;
  function open() {
    if (state.open) return;
    state.open = true;
    lastFocus = document.activeElement;
    root.classList.add('open');
    if (stage) stage.inert = true;
    fab.hidden = true;
    if (location.hash !== '#try-on') history.pushState(null, '', '#try-on');
    checkServer();
    setTimeout(() => q('.to-back').focus(), 50);
  }
  function close() {
    if (!state.open) return;
    state.open = false;
    clearTimeout(recheckT);
    lbClose();
    root.classList.remove('open');
    if (stage) stage.inert = false;
    fab.hidden = false;
    if (location.hash === '#try-on') history.replaceState(null, '', location.pathname + location.search);
    lastFocus?.focus?.();
  }
  addEventListener('popstate', () => { if (location.hash === '#try-on') open(); else close(); });
  if (location.hash === '#try-on') open();

  /* ---------- actions ---------- */
  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act],[data-lb],[data-lbset]');
    if (!t || !root.contains(t)) return;
    if (t.dataset.lb) return lbOpen(t.dataset.lb);
    if (t.dataset.lbset) return lbSet(t.dataset.lbset);
    switch (t.dataset.act) {
      case 'close': return close();
      case 'cancel': return cancel();
      case 'download': return download();
      case 'full': return lbOpen('result');
      case 'lb-close': return lbClose();
      case 'another':
        state.result = null;
        setChoice('category', null);
        clearSlot('garment');
        slotEls.garment.input.click();
        return;
      case 'change-photo':
        state.result = null;
        clearSlot('person');
        slotEls.person.input.click();
        return;
      case 'start-over':
        state.result = null;
        note.value = '';
        setChoice('category', null);
        setChoice('photoType', 'model');
        clearSlot('person');
        clearSlot('garment');
        root.scrollTo({ top: 0, behavior: 'smooth' });
        return;
    }
  });
  cta.addEventListener('click', generate);
  consent.addEventListener('change', update);

  // Outfit type / photo type chips (single choice each).
  function setChoice(group, value) {
    state[group] = value;
    qa(`[data-group="${group}"] button`).forEach((b) => {
      const on = b.dataset.val === value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    update();
  }
  qa('.to-chips').forEach((g) => g.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-val]');
    if (b && !state.busy) setChoice(g.dataset.group, b.dataset.val);
  }));

  // While the try-on is open, keep the studio's shortcuts (arrows to switch looks, Ctrl/Cmd+Z)
  // from acting on the studio behind it. Escape closes the preview, then the try-on screen.
  addEventListener('keydown', (e) => {
    if (!state.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!lb.hidden) lbClose(); else close();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z')) {
      e.stopPropagation();
    }
  }, true);

  update();
})();
