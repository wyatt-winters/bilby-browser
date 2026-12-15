// Main world, before any page script. Two jobs:
//  1. Normalize common fingerprint surfaces (screen, CPU, memory, WebGL strings, canvas read-back noise).
//  2. Notice passkey (WebAuthn) requests and tell the browser (it can't show WebAuthn UI on Linux).
// SEED and NORMALIZE below are filled in by the browser (seed: per profile, per day).
(() => {
  const SEED = __SEED__;
  const NORMALIZE = __NORMALIZE__;
  const nativeToString = Function.prototype.toString;
  const fakes = new WeakMap();
  const looksNative = (fn, name) => { fakes.set(fn, `function ${name}() { [native code] }`); return fn; };
  try {
    Function.prototype.toString = looksNative(function toString() {
      return fakes.has(this) ? fakes.get(this) : nativeToString.call(this);
    }, 'toString');
  } catch (_) { /* frozen */ }
  const getter = (obj, prop, value) => {
    try {
      Object.defineProperty(obj, prop, { get: looksNative(function () { return value; }, `get ${prop}`), configurable: true });
    } catch (_) { /* not configurable */ }
  };

  if (NORMALIZE) {
    getter(Navigator.prototype, 'hardwareConcurrency', 8);
    getter(Navigator.prototype, 'deviceMemory', 8);
    getter(Navigator.prototype, 'webdriver', false);
    const S = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 };
    for (const [k, v] of Object.entries(S)) getter(Screen.prototype, k, v);

    // WebGL: report a common, generic GPU.
    const VENDOR = 'Google Inc. (Intel)';
    const RENDERER = 'ANGLE (Intel, Mesa Intel(R) UHD Graphics (CML GT2), OpenGL 4.6)';
    for (const Ctx of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
      if (!Ctx) continue;
      const orig = Ctx.prototype.getParameter;
      Ctx.prototype.getParameter = looksNative(function getParameter(p) {
        if (p === 0x9245) return VENDOR;      // UNMASKED_VENDOR_WEBGL
        if (p === 0x9246) return RENDERER;    // UNMASKED_RENDERER_WEBGL
        return orig.call(this, p);
      }, 'getParameter');
    }

    // Canvas read-back: flip the lowest bit of a few pixels, chosen by the daily seed. Invisible, but the
    // canvas hash differs per profile per day, so it can't be used to follow Bilby around.
    let s = SEED >>> 0;
    const rand = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
    const farble = (img) => {
      const d = img.data;
      if (!d || d.length < 16) return img;
      const n = Math.min(10, d.length / 4);
      for (let i = 0; i < n; i++) { const px = Math.floor(rand() * (d.length / 4)) * 4; d[px] ^= 1; }
      return img;
    };
    const C2D = window.CanvasRenderingContext2D;
    if (C2D) {
      const getImageData = C2D.prototype.getImageData;
      // (the originals are called through these consts; a named function expression would call itself)
      C2D.prototype.getImageData = looksNative(function (...a) { return farble(getImageData.apply(this, a)); }, 'getImageData');
      const toDataURL = HTMLCanvasElement.prototype.toDataURL;
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      const noisyCopy = (canvas) => {
        if (!canvas.width || !canvas.height || canvas.width * canvas.height > 4000000) return canvas;
        const c = document.createElement('canvas');
        c.width = canvas.width; c.height = canvas.height;
        const ctx = c.getContext('2d');
        try { ctx.drawImage(canvas, 0, 0); ctx.putImageData(farble(getImageData.call(ctx, 0, 0, c.width, c.height)), 0, 0); } catch (_) { return canvas; }
        return c;
      };
      HTMLCanvasElement.prototype.toDataURL = looksNative(function (...a) { return toDataURL.apply(noisyCopy(this), a); }, 'toDataURL');
      HTMLCanvasElement.prototype.toBlob = looksNative(function (...a) { return toBlob.apply(noisyCopy(this), a); }, 'toBlob');
    }
  }

  // Passkeys: report the request (the browser shows "Waiting for you" and tells the agent).
  try {
    const creds = navigator.credentials;
    if (creds && window.CredentialsContainer) {
      for (const m of ['create', 'get']) {
        const orig = CredentialsContainer.prototype[m];
        CredentialsContainer.prototype[m] = looksNative(function (opts) {
          if (opts && opts.publicKey) console.debug('__bilby_passkey__', m, location.hostname);
          return orig.call(this, opts);
        }, m);
      }
    }
  } catch (_) { /* no credentials API */ }

  // Camera / microphone permission state, the way Chrome reports it. Electron can only answer "granted" or
  // "denied", so before you've decided, sites saw "denied" and showed their "blocked" help; and after you clicked
  // Allow they were never told it changed (Meet sat on its prompt until a reload). Here, "denied" before any
  // decision in this page reads as "prompt", and a successful (or refused) camera/mic request updates it and
  // fires "change", as Chrome does.
  try {
    const perms = navigator.permissions;
    const md = navigator.mediaDevices;

    if (perms && md && window.PermissionStatus && md.getUserMedia) {
      const query = Permissions.prototype.query;
      const gum = MediaDevices.prototype.getUserMedia;
      const decided = {};
      const live = { camera: new Set(), microphone: new Set() };
      const mark = (constraints, state) => {
        const names = [];
        if (constraints && constraints.audio) names.push('microphone');
        if (constraints && constraints.video) names.push('camera');
        for (const n of names) { decided[n] = state; for (const st of live[n]) st.__bilbySet(state); }
      };
      Permissions.prototype.query = looksNative(function (desc) {
        const name = desc && desc.name;
        return query.call(this, desc).then((real) => {
          if (!live[name] || real.state !== 'denied') return real;
          const st = new EventTarget();
          let state = decided[name] || 'prompt';
          let onchange = null;
          Object.setPrototypeOf(st, PermissionStatus.prototype);
          Object.defineProperty(st, 'state', { get: () => state });
          Object.defineProperty(st, 'name', { get: () => name });
          Object.defineProperty(st, 'onchange', { get: () => onchange, set: (f) => { onchange = f; } });
          Object.defineProperty(st, '__bilbySet', { value: (v) => {
            if (v === state) return;
            state = v;
            const ev = new Event('change');
            st.dispatchEvent(ev);
            if (typeof onchange === 'function') { try { onchange.call(st, ev); } catch (_) { /* theirs */ } }
          } });
          live[name].add(st);
          return st;
        });
      }, 'query');
      MediaDevices.prototype.getUserMedia = looksNative(function (constraints) {
        return gum.call(this, constraints).then((stream) => { mark(constraints, 'granted'); return stream; },
          (err) => { if (err && err.name === 'NotAllowedError') mark(constraints, 'denied'); throw err; });
      }, 'getUserMedia');
    }
  } catch (_) { /* leave the page's own APIs alone */ }
})();
