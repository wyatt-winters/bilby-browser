// Runs in an isolated world (invisible to the page's own scripts). Evaluated once per document; the
// result is window.__bilby with the page-side helpers the control API uses.
(() => {
  if (window.__bilby) return 'ready';
  const refOf = new WeakMap();          // element -> "e12"
  const elOf = new Map();               // "e12" -> WeakRef(element)
  let next = 1;
  let mutations = 0;
  try {
    new MutationObserver((recs) => { mutations += recs.length; })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch (_) { /* about:blank */ }

  const INTERACTIVE = 'a[href], button, input:not([type=hidden]), select, textarea, summary, ' +
    '[role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=menuitem], [role=option], ' +
    '[role=switch], [role=combobox], [role=textbox], [role=searchbox], [role=slider], [contenteditable=""], ' +
    '[contenteditable=true], [tabindex]:not([tabindex="-1"]), [onclick]';
  const MONEY = /\b(pay|pay now|buy|buy now|purchase|place (your )?order|check ?out|subscribe|donate|send money|transfer|book now|complete (order|purchase|payment)|confirm (payment|order|purchase)|start (trial|subscription)|upgrade)\b/i;
  const DESTRUCTIVE = /(permanently|delete (my |your |this )?(account|everything|all)|close (my |your )?account|cancel (my |your )?(subscription|account|membership)|erase all|remove account|empty trash)/i;
  const SEND = /^(send|send now|send email|send message|send invite|send invitation|send reply|reply|reply all|forward|post|publish|share|share with|tweet|submit for review|invite)\b/i;
  const OTP_WORDS = /(one[- ]?time|otp|verification|verify code|security code|2fa|two[- ]?factor|passcode|auth(entication)? code|sms code|confirmation code|6-digit|enter (the )?code)/i;
  const CARD = /(card.?number|cardnumber|cc-?num|credit.?card|cvv|cvc|csc|security.?code|expir|exp-?date)/i;
  const CHALLENGE = /(recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|captcha-delivery|geo\.captcha)/i;

  function ref(el) {
    let r = refOf.get(el);
    if (!r) { r = 'e' + next++; refOf.set(el, r); elOf.set(r, new WeakRef(el)); }
    return r;
  }
  function resolve(r) {
    const w = elOf.get(r);
    const el = w && w.deref();
    return el && el.isConnected ? el : null;
  }

  // Every document we can reach: the page, open shadow roots, same-origin iframes.
  function roots(doc = document, out = [], offset = { x: 0, y: 0 }) {
    out.push({ root: doc, offset });
    const walker = doc.createTreeWalker(doc.documentElement || doc, NodeFilter.SHOW_ELEMENT);
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      if (n.shadowRoot) roots(n.shadowRoot, out, offset);
      if (n.tagName === 'IFRAME' || n.tagName === 'FRAME') {
        try {
          const d = n.contentDocument;
          if (d && d.documentElement) {
            const r = n.getBoundingClientRect();
            roots(d, out, { x: offset.x + r.left + n.clientLeft, y: offset.y + r.top + n.clientTop });
          }
        } catch (_) { /* cross-origin: not reachable */ }
      }
    }
    return out;
  }
  function frameOffset(el) {
    let x = 0, y = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window && win.frameElement) {
      const fe = win.frameElement;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft; y += r.top + fe.clientTop;
      win = fe.ownerDocument.defaultView;
    }
    return { x, y };
  }

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.02;
  }
  function inViewport(el) {
    const r = el.getBoundingClientRect(); const o = frameOffset(el);
    return r.bottom + o.y > 0 && r.right + o.x > 0 && r.top + o.y < innerHeight && r.left + o.x < innerWidth;
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(' ')[0];
    const t = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return 'file';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    if (/^h[1-6]$/.test(t)) return 'heading';
    if (t === 'img') return 'img';
    return 'generic';
  }

  function clean(s, n = 120) { return (s || '').replace(/\s+/g, ' ').trim().slice(0, n); }
  function nameOf(el) {
    const doc = el.ownerDocument;
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => doc.getElementById(id)).filter(Boolean).map((e) => e.innerText || e.textContent).join(' ');
      if (clean(t)) return clean(t);
    }
    if (el.id && el.labels === undefined) { /* no-op */ }
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => l.innerText || l.textContent).join(' ');
      if (clean(t)) return clean(t);
    }
    const t = el.tagName;
    if (t === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return clean(el.value || el.type);
    if (t === 'INPUT' && el.type === 'image') return clean(el.alt || 'image button');
    if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
      return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '');
    }
    const img = el.querySelector && el.querySelector('img[alt]');
    const txt = clean(el.innerText || el.textContent);
    if (txt) return txt;
    if (img) return clean(img.getAttribute('alt'));
    return clean(el.getAttribute('title') || '');
  }

  function describe(el) {
    const d = { ref: ref(el), role: roleOf(el), name: nameOf(el) };
    const t = el.tagName.toLowerCase();
    if (t === 'input' || t === 'textarea') {
      d.type = (el.type || 'text').toLowerCase();
      if (d.type === 'password') d.value = el.value ? `(${el.value.length} characters)` : '';
      else if (d.type === 'checkbox' || d.type === 'radio') d.checked = el.checked;
      else if (d.type !== 'file') d.value = clean(el.value, 200);
      if (el.required) d.required = true;
      if (el.getAttribute('autocomplete')) d.autocomplete = el.getAttribute('autocomplete');
    } else if (t === 'select') {
      d.value = Array.from(el.selectedOptions).map((o) => clean(o.text, 80));
      d.options = Array.from(el.options).slice(0, 50).map((o) => clean(o.text, 80));
      if (el.required) d.required = true;
    } else if (el.isContentEditable) {
      d.value = clean(el.innerText, 200);
    }
    if (t === 'a' && el.href) d.href = el.href;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') d.disabled = true;
    const exp = el.getAttribute('aria-expanded'); if (exp) d.expanded = exp === 'true';
    const chk = el.getAttribute('aria-checked'); if (chk) d.checked = chk === 'true';
    const sel = el.getAttribute('aria-selected'); if (sel) d.selected = sel === 'true';
    if (!inViewport(el)) d.offscreen = true;
    return d;
  }

  function interactive() {
    const seen = new Set(); const out = [];
    for (const { root } of roots()) {
      for (const el of root.querySelectorAll(INTERACTIVE)) {
        if (seen.has(el) || !visible(el)) continue;
        seen.add(el); out.push(el);
      }
    }
    return out;
  }

  function otpField() {
    for (const el of interactive()) {
      if (el.tagName !== 'INPUT' || el.value) continue;
      const type = (el.type || 'text').toLowerCase();
      if (!['text', 'tel', 'number', ''].includes(type)) continue;
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const hint = [el.name, el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), nameOf(el)].join(' ');
      const ml = Number(el.getAttribute('maxlength') || 0);
      if (ac === 'one-time-code' || (OTP_WORDS.test(hint) && (!ml || ml <= 10)) || (ml === 1 && /code|digit|otp/i.test(hint))) {
        return { ref: ref(el), label: nameOf(el) || 'code' };
      }
    }
    return null;
  }
  function paymentFields(scope) {
    const base = scope || document;
    for (const el of base.querySelectorAll('input, select')) {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.startsWith('cc-')) return true;
      if (CARD.test([el.name, el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' '))) return true;
    }
    return false;
  }
  function challenge() {
    for (const { root } of roots()) {
      for (const f of root.querySelectorAll('iframe[src], script[src]')) if (CHALLENGE.test(f.src)) return true;
    }
    return /^just a moment/i.test(document.title) || !!document.querySelector('#challenge-form, #cf-challenge-running');
  }

  function state() {
    return { otp: otpField(), challenge: challenge(), paymentForm: paymentFields(), mutations };
  }

  function snapshot(opts = {}) {
    const max = opts.max || 400;
    const els = interactive();
    const list = [];
    for (const el of els) { if (list.length >= max) break; if (opts.viewportOnly && !inViewport(el)) continue; list.push(describe(el)); }
    const headings = [];
    for (const h of document.querySelectorAll('h1, h2, h3')) {
      if (headings.length >= 40) break;
      if (visible(h)) headings.push({ level: Number(h.tagName[1]), text: clean(h.innerText, 160) });
    }
    return { elements: list, total: els.length, truncated: els.length > list.length, headings, ...state() };
  }

  function point(r) {
    const el = resolve(r);
    if (!el) return { error: 'stale_ref' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = el.getBoundingClientRect(); const o = frameOffset(el);
    if (rect.width < 1 || rect.height < 1) return { error: 'not_visible' };
    const x = o.x + rect.left + Math.min(rect.width / 2, Math.max(4, rect.width - 4));
    const y = o.y + rect.top + rect.height / 2;
    let covered = null;
    if (el.ownerDocument === document) {
      const top = document.elementFromPoint(x, y);
      if (top && top !== el && !el.contains(top) && !top.contains(el)) {
        const lab = el.labels && Array.from(el.labels).some((l) => l.contains(top));
        if (!lab) covered = { role: roleOf(top), name: nameOf(top) };
      }
    }
    return { x, y, w: rect.width, h: rect.height, covered, disabled: !!el.disabled };
  }

  function classify(r) {
    const el = resolve(r);
    if (!el) return { error: 'stale_ref' };
    const words = [nameOf(el), el.value, el.getAttribute('title')].join(' ');
    const form = el.form || el.closest('form');
    const isSubmit = (el.tagName === 'BUTTON' && (el.type || 'submit') === 'submit' && !!form) ||
      (el.tagName === 'INPUT' && ['submit', 'image'].includes(el.type));
    return {
      money: MONEY.test(words) || (isSubmit && form && paymentFields(form)),
      destructive: DESTRUCTIVE.test(words),
      send: SEND.test(clean(nameOf(el), 60)) || /^send\b/i.test(clean(el.getAttribute('data-tooltip') || '', 40)),
      text: clean(words, 80),
      host: location.hostname,
    };
  }

  function formOf(r) {
    const el = resolve(r);
    const form = el && (el.form || el.closest('form'));
    if (!form) return null;
    const submit = form.querySelector('button[type=submit], input[type=submit], button:not([type]), input[type=image]');
    return { submitRef: submit ? ref(submit) : null };
  }

  function focusRef(r) {
    const el = resolve(r);
    if (!el) return { error: 'stale_ref' };
    el.focus({ preventScroll: false });
    if (el.select && ['INPUT', 'TEXTAREA'].includes(el.tagName)) { try { el.select(); } catch (_) { /* number inputs */ } }
    return { focused: el.ownerDocument.activeElement === el, password: el.type === 'password', tag: el.tagName };
  }

  function select(r, values) {
    const el = resolve(r);
    if (!el) return { error: 'stale_ref' };
    if (el.tagName !== 'SELECT') return { error: 'not_a_select' };
    const want = (Array.isArray(values) ? values : [values]).map((v) => String(v).toLowerCase());
    let n = 0;
    for (const o of el.options) {
      const hit = want.includes(o.value.toLowerCase()) || want.includes(clean(o.text, 200).toLowerCase());
      if (el.multiple) o.selected = hit; else if (hit && !n) o.selected = true;
      if (hit) n++;
    }
    if (!n) return { error: 'no_such_option', options: Array.from(el.options).map((o) => clean(o.text, 80)) };
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { selected: Array.from(el.selectedOptions).map((o) => clean(o.text, 80)) };
  }


  function textOf(mode, maxChars = 20000) {
    if (mode === 'full') {
      return { title: document.title, text: clean(document.body ? document.body.innerText : '', maxChars) };
    }
    let art = null;
    try { if (typeof Readability === 'function') art = new Readability(document.cloneNode(true), { charThreshold: 300 }).parse(); } catch (_) { art = null; }
    const out = { title: document.title, byline: art && art.byline, headings: [], links: [], readable: !!art };
    let root;
    if (art && art.content) root = new DOMParser().parseFromString(art.content, 'text/html').body;
    else root = document.querySelector('main, article, [role=main]') || document.body;
    const parts = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        const t = c.tagName;
        if (/^(SCRIPT|STYLE|NAV|FOOTER|ASIDE|NOSCRIPT|FORM)$/.test(t) && !art) continue;
        if (/^H[1-6]$/.test(t)) { const s = clean(c.textContent, 200); if (s) { parts.push('#'.repeat(Number(t[1])) + ' ' + s); out.headings.push({ level: Number(t[1]), text: s }); } }
        else if (/^(P|LI|BLOCKQUOTE|PRE|TD|DD|DT|FIGCAPTION)$/.test(t)) { const s = clean(c.textContent, 4000); if (s) parts.push((t === 'LI' ? '- ' : '') + s); }
        else walk(c);
        if (t === 'A' || c.querySelectorAll) {
          for (const a of (t === 'A' ? [c] : [])) {
            if (out.links.length < 150 && a.href && clean(a.textContent)) {
              out.links.push({ text: clean(a.textContent, 100), href: a.href, context: clean(a.parentElement && a.parentElement.textContent, 160) });
            }
          }
        }
      }
    };
    walk(root);
    if (out.links.length === 0) {
      for (const a of root.querySelectorAll('a[href]')) {
        if (out.links.length >= 150) break;
        const s = clean(a.textContent, 100);
        if (s) out.links.push({ text: s, href: a.href, context: clean(a.parentElement && a.parentElement.textContent, 160) });
      }
    }
    let text = parts.join('\n');
    if (!text) text = clean(root.innerText || root.textContent, maxChars);
    out.text = text.slice(0, maxChars);
    out.truncated = text.length > maxChars;
    return out;
  }

  function forms() {
    const out = [];
    const all = Array.from(document.forms);
    const fieldsOf = (scope) => Array.from(scope.querySelectorAll('input:not([type=hidden]), select, textarea'))
      .filter(visible).map((el) => {
        const d = describe(el);
        return { ref: d.ref, label: d.name, type: d.type || el.tagName.toLowerCase(), name: el.name || null,
          required: !!el.required, value: d.value, options: d.options, checked: d.checked, autocomplete: d.autocomplete };
      });
    for (const f of all) {
      if (!visible(f) && !fieldsOf(f).length) continue;
      const buttons = Array.from(f.querySelectorAll('button, input[type=submit], input[type=button], input[type=image]'))
        .filter(visible).map((b) => ({ ref: ref(b), name: nameOf(b), submit: b.type === 'submit' || (b.tagName === 'BUTTON' && !b.getAttribute('type')) }));
      out.push({ ref: ref(f), name: clean(f.getAttribute('aria-label') || f.getAttribute('name') || f.id || ''), action: f.action || null,
        method: (f.method || 'get').toLowerCase(), payment: paymentFields(f), fields: fieldsOf(f), buttons });
    }
    const loose = Array.from(document.querySelectorAll('input:not([type=hidden]), select, textarea')).filter((el) => !el.form && visible(el));
    if (loose.length) out.push({ ref: null, name: '(fields outside a form)', fields: loose.map((el) => { const d = describe(el); return { ref: d.ref, label: d.name, type: d.type || el.tagName.toLowerCase(), required: !!el.required, value: d.value }; }), buttons: [] });
    return out;
  }

  function tables(maxRows = 200) {
    const out = [];
    for (const t of document.querySelectorAll('table')) {
      if (!visible(t) || t.rows.length < 2) continue;
      const rows = Array.from(t.rows).map((r) => Array.from(r.cells).map((c) => clean(c.innerText, 300)));
      let headers = null;
      const thead = t.tHead && t.tHead.rows[0];
      if (thead) headers = Array.from(thead.cells).map((c) => clean(c.innerText, 100));
      else if (t.rows[0].querySelectorAll('th').length === t.rows[0].cells.length) headers = rows[0];
      const body = headers ? rows.slice(1) : rows;
      const data = headers ? body.map((r) => Object.fromEntries(headers.map((h, i) => [h || `col${i + 1}`, r[i] ?? '']))) : body;
      out.push({ caption: t.caption ? clean(t.caption.innerText) : null, headers, rows: data.slice(0, maxRows), totalRows: body.length });
    }
    return out;
  }

  let overlay = null;
  function labels(on) {
    if (overlay) { overlay.remove(); overlay = null; }
    if (!on) return [];
    overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const map = []; let n = 1;
    for (const el of interactive()) {
      if (!inViewport(el)) continue;
      const r = el.getBoundingClientRect(); const o = frameOffset(el);
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${o.x + r.left}px;top:${o.y + r.top}px;width:${r.width}px;height:${r.height}px;` +
        'outline:2px solid #e8590c;outline-offset:-1px;';
      const tag = document.createElement('div');
      tag.textContent = String(n);
      tag.style.cssText = `position:fixed;left:${Math.max(0, o.x + r.left - 2)}px;top:${Math.max(0, o.y + r.top - 14)}px;` +
        'background:#e8590c;color:#fff;font:bold 11px/13px monospace;padding:0 3px;border-radius:3px;';
      overlay.append(box, tag);
      const d = describe(el);
      map.push({ n, ref: d.ref, role: d.role, name: d.name, x: Math.round(o.x + r.left + r.width / 2), y: Math.round(o.y + r.top + r.height / 2) });
      n++;
      if (n > 300) break;
    }
    (document.body || document.documentElement).append(overlay);
    return map;
  }

  function cosmeticInfo() {
    const classes = new Set(); const ids = new Set(); const hrefs = new Set();
    for (const el of document.querySelectorAll('[class]')) { for (const c of el.classList) { if (classes.size < 2000) classes.add(c); } }
    for (const el of document.querySelectorAll('[id]')) { if (ids.size < 1000) ids.add(el.id); }
    for (const a of document.querySelectorAll('a[href]')) { if (hrefs.size < 500) hrefs.add(a.href); }
    return { classes: [...classes], ids: [...ids], hrefs: [...hrefs] };
  }

  function waitProbe(q) {
    if (q.ref) { const el = resolve(q.ref); return !!el && visible(el); }
    if (q.selector) { for (const { root } of roots()) { const el = root.querySelector(q.selector); if (el && visible(el)) return true; } return false; }
    if (q.text) return (document.body && document.body.innerText || '').toLowerCase().includes(String(q.text).toLowerCase());
    return false;
  }

  window.__bilby = { snapshot, point, classify, formOf, focusRef, select, el: resolve, textOf, forms, tables, labels,
    cosmeticInfo, state, waitProbe, describeRef: (r) => { const el = resolve(r); return el ? describe(el) : null; },
    mutations: () => mutations,
    activeRef: () => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      return a && a !== document.body ? ref(a) : null; } };
  return 'ready';
})();
