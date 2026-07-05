// Visitors: fire N plain HTTP visits at a URL to simulate raw traffic.
// Server-side hits (origin logs + server-side analytics). No browser, so
// client-side JS analytics like GA4 do NOT fire - this is raw request traffic.
const nativeFetch = require('./native-fetch');

const UAS = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
];
const REFERERS = [
  'direct', 'direct',
  'https://www.google.com/',
  'https://www.bing.com/',
  'https://www.facebook.com/',
  'https://www.instagram.com/',
  'https://l.instagram.com/',
  'https://t.co/',
  'https://www.tiktok.com/',
];
function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function bust(u) { return u + (u.includes('?') ? '&' : '?') + '_v=' + Date.now() + Math.floor(Math.random() * 1000); }

function baseHeaders() {
  const ref = pick(REFERERS);
  const h = {
    'User-Agent': pick(UAS),
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
  };
  if (ref !== 'direct') h['Referer'] = ref;
  return h;
}
// Tiny cookie jar: name -> value, rebuilt into a Cookie header per request.
function absorb(jar, res) {
  (res.setCookie || []).forEach(c => {
    const kv = String(c).split(';')[0];
    const i = kv.indexOf('=');
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
}
function withJar(headers, jar) {
  const c = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  return c ? { ...headers, Cookie: c } : headers;
}

// Fetch that follows redirects (carrying cookies), since nativeFetch does not.
// Mirrors browser behaviour: 303 and 301/302-on-POST switch to GET and drop the
// body; 307/308 keep method + body. Returns the final response.
async function req(url, opts = {}, jar = {}, depth = 0) {
  let method = (opts.method || 'GET').toUpperCase();
  let headers = withJar(opts.headers || baseHeaders(), jar);
  let body = opts.body;
  const res = await nativeFetch(url, { method, headers, body });
  absorb(jar, res);
  const loc = res.headers.get('location');
  if ([301, 302, 303, 307, 308].includes(res.status) && loc && depth < 5) {
    let next; try { next = new URL(loc, url).href; } catch { res.finalUrl = url; return res; }
    const keepBody = res.status === 307 || res.status === 308;
    const nextMethod = keepBody ? method : 'GET';
    const nextOpts = { method: nextMethod, headers: opts.headers, body: keepBody ? body : undefined };
    return req(next, nextOpts, jar, depth + 1);
  }
  res.finalUrl = url;
  return res;
}

// Resolve the canonical origin (follow www/https redirects once) so later
// requests don't keep bouncing through 301s.
async function canonicalOrigin(origin) {
  try {
    const r = await req(bust(origin + '/'), { headers: baseHeaders() }, {});
    if (r.finalUrl) return new URL(r.finalUrl).origin;
  } catch {}
  return origin;
}

// Find what to add to cart, detecting the platform. Returns
// { platform:'woo'|'shopify'|'none', items:[...] }. For Woo items are product
// IDs (?add-to-cart=ID); for Shopify they are variant IDs (/cart/add.js).
async function discoverAddTargets(origin) {
  // 1. WooCommerce Store API (clean JSON, purchasable + in-stock only)
  try {
    const r = await nativeFetch(bust(origin + '/wp-json/wc/store/v1/products?per_page=30'),
      { headers: { ...baseHeaders(), Accept: 'application/json' } });
    if (r.status < 400) {
      const list = await r.json();
      const ids = (Array.isArray(list) ? list : [])
        .filter(p => p && p.id && p.is_purchasable !== false && p.is_in_stock !== false)
        .map(p => String(p.id));
      if (ids.length) return { platform: 'woo', items: ids };
    }
  } catch {}

  // 2. Shopify products.json (public). Add needs a VARIANT id, not product id.
  try {
    const r = await nativeFetch(bust(origin + '/products.json?limit=50'),
      { headers: { ...baseHeaders(), Accept: 'application/json' } });
    if (r.status < 400) {
      const j = await r.json();
      const prods = j && Array.isArray(j.products) ? j.products : [];
      const variants = [];
      prods.forEach(p => (p.variants || []).forEach(v => {
        if (v && v.id && v.available !== false) variants.push(String(v.id));
      }));
      if (variants.length) return { platform: 'shopify', items: variants };
    }
  } catch {}

  // 3. Fallback: scrape Woo add-to-cart markup from HTML
  const ids = new Set();
  for (const p of ['', '/shop/', '/?post_type=product']) {
    try {
      const r = await nativeFetch(bust(origin + p), { headers: baseHeaders() });
      const html = await r.text();
      let m;
      const re1 = /add-to-cart=(\d+)/g;
      while ((m = re1.exec(html))) ids.add(m[1]);
      const re2 = /data-product_id=["'](\d+)["']/g;
      while ((m = re2.exec(html))) ids.add(m[1]);
      if (ids.size >= 8) break;
    } catch {}
  }
  return { platform: ids.size ? 'woo' : 'none', items: [...ids] };
}

// ---- Form filling ----
const FIRST = ['Emma', 'Liam', 'Olivia', 'Noah', 'Ava', 'James', 'Sophia', 'Lucas', 'Mia', 'Ethan'];
const LAST  = ['Smith', 'Johnson', 'Brown', 'Garcia', 'Miller', 'Davis', 'Wilson', 'Taylor', 'Lee', 'Clark'];

function rnd(n) { return Math.floor(Math.random() * n); }
// Pick believable dummy data from a field's name + type. Hidden fields keep
// their existing value (nonces, form ids) so the submission is accepted.
function dummyValue(name, type, existing) {
  const n = (name || '').toLowerCase();
  if (type === 'hidden') return existing != null ? existing : '';
  if (type === 'email' || /e-?mail/.test(n)) return `test.user${rnd(99999)}@example.com`;
  if (type === 'tel' || /phone|tel|mobile/.test(n)) return '416555' + (1000 + rnd(8999));
  if (/first|fname|f_name|given/.test(n)) return pick(FIRST);
  if (/last|lname|l_name|surname|family/.test(n)) return pick(LAST);
  if (/name/.test(n)) return pick(FIRST) + ' ' + pick(LAST);
  if (/company|business|organi/.test(n)) return 'Test Co';
  if (/subject/.test(n)) return 'Test inquiry';
  if (type === 'textarea' || /message|comment|enquiry|inquiry|body|content|note/.test(n))
    return 'Hi, this is a test message. Please ignore.';
  if (/url|website/.test(n)) return 'https://example.com';
  if (/zip|postal/.test(n)) return 'M5H 2M9';
  if (/city/.test(n)) return 'Toronto';
  if (/address|street/.test(n)) return '100 Queen St W';
  if (type === 'number' || /qty|quantity|age/.test(n)) return String(1 + rnd(5));
  if (type === 'checkbox' || type === 'radio') return existing || 'on';
  return 'Test';
}

// Parse <form> blocks out of HTML. Skips login forms (password field) and
// pure search forms so we never attempt auth or spam site search.
function parseForms(html, baseUrl) {
  const forms = [];
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm;
  while ((fm = formRe.exec(html))) {
    const tag = fm[1], inner = fm[2];
    if (/type=["']password["']/i.test(inner)) continue;                  // login - skip
    const action = (tag.match(/action=["']([^"']*)["']/i) || [])[1] || baseUrl;
    const method = ((tag.match(/method=["']([^"']*)["']/i) || [])[1] || 'get').toLowerCase();
    // fixed = values to keep as-is (hidden nonces, checkbox/radio defaults).
    // fill  = fields to fill with FRESH dummy data on every submission.
    const fixed = {};
    const fill = [];
    const inRe = /<(input|textarea|select)\b([^>]*)>/gi;
    let im;
    while ((im = inRe.exec(inner))) {
      const attrs = im[2];
      const name = (attrs.match(/name=["']([^"']*)["']/i) || [])[1];
      if (!name) continue;
      let type = ((attrs.match(/type=["']([^"']*)["']/i) || [])[1] || (im[1].toLowerCase() === 'textarea' ? 'textarea' : 'text')).toLowerCase();
      if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
      const val = (attrs.match(/value=["']([^"']*)["']/i) || [])[1];
      if (type === 'hidden') { fixed[name] = val != null ? val : ''; continue; }
      if (type === 'checkbox' || type === 'radio') { fixed[name] = val || 'on'; continue; }
      fill.push({ name, type });
    }
    if (!fill.length) continue;
    if (fill.length === 1 && /^(s|q|search)$/i.test(fill[0].name)) continue;  // search - skip
    let actionUrl;
    try { actionUrl = new URL(action, baseUrl).href; } catch { actionUrl = baseUrl; }
    forms.push({ actionUrl, method, fixed, fill });
  }
  return forms;
}

// Embedded form providers we can recognise inside an <iframe>.
const FORM_IFRAME_RE = /<iframe[^>]+src=["']([^"']*(?:leadconnectorhq\.com\/widget\/form|webinarjam\.com|everwebinar\.com|jotform\.com|typeform\.com|hsforms\.|forms\.hubspot|docs\.google\.com\/forms)[^"']*)["']/gi;
function detectCaptcha(html) { return /recaptcha|grecaptcha|g-recaptcha|hcaptcha|cf-turnstile|captchaV3/i.test(html); }
function providerOf(u) {
  if (/leadconnectorhq/.test(u)) return 'GoHighLevel';
  if (/webinarjam|everwebinar/.test(u)) return 'WebinarJam';
  if (/jotform/.test(u)) return 'Jotform';
  if (/typeform/.test(u)) return 'Typeform';
  if (/hubspot|hsforms/.test(u)) return 'HubSpot';
  if (/google\.com\/forms/.test(u)) return 'Google Forms';
  return 'embedded';
}

// Pull forms embedded via iframe (the page's <form> is often a stub; the real
// signup lives in a third-party iframe). We fetch each iframe, parse its fields
// and flag whether it is CAPTCHA-protected (which blocks server-side submit).
async function discoverIframeForms(html) {
  const out = [];
  const srcs = [...new Set([...html.matchAll(FORM_IFRAME_RE)].map(m => m[1].startsWith('//') ? 'https:' + m[1] : m[1]))];
  for (const src of srcs.slice(0, 4)) {
    try {
      const r = await req(bust(src), { headers: baseHeaders() }, {});
      if (r.status >= 400) continue;
      const fhtml = await r.text();
      const parsed = parseForms(fhtml, r.finalUrl || src);
      const captcha = detectCaptcha(fhtml);
      const provider = providerOf(src);
      if (parsed.length) {
        parsed.forEach(f => out.push({ ...f, embedded: true, provider, captcha }));
      } else {
        // No native <form> (JS-rendered). Still record it so we can report it.
        out.push({ actionUrl: src, method: 'post', fixed: {}, fill: [], embedded: true, provider, captcha, unparseable: true });
      }
    } catch {}
  }
  return out;
}

async function discoverForms(origin) {
  const forms = [];
  for (const p of ['/', '/contact/', '/contact-us/', '/contacts/']) {
    try {
      const r = await req(bust(origin + p), { headers: baseHeaders() }, {});
      if (r.status >= 400) continue;
      const html = await r.text();
      parseForms(html, r.finalUrl || (origin + p)).forEach(f => forms.push(f));
      const iframeForms = await discoverIframeForms(html);
      iframeForms.forEach(f => forms.push(f));
      if (forms.length >= 6) break;
    } catch {}
  }
  return forms;
}

// One form submission with dummy data, in a fresh session (follows redirects).
async function formVisit(origin, forms) {
  if (!forms.length) return false;
  const jar = {};
  const r0 = await req(bust(origin + '/'), { headers: baseHeaders() }, jar);
  await r0.text().catch(() => {});

  const form = pick(forms);
  // Generate FRESH dummy values for every submission so each lead is unique.
  const values = { ...form.fixed };
  form.fill.forEach(fd => { values[fd.name] = dummyValue(fd.name, fd.type); });
  const enc = Object.entries(values).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  let r;
  if (form.method === 'post') {
    const headers = { ...baseHeaders(), 'Content-Type': 'application/x-www-form-urlencoded', Referer: origin + '/' };
    r = await req(form.actionUrl, { method: 'POST', headers, body: enc }, jar);
  } else {
    const u = form.actionUrl + (form.actionUrl.includes('?') ? '&' : '?') + enc;
    r = await req(u, { headers: baseHeaders() }, jar);
  }
  await r.text().catch(() => {});
  const ok = r.status < 400;   // after following redirects, final status decides
  if (ok) {
    _state.submitted++;
    // Record what we submitted so the run is traceable.
    const get = (re) => { const k = Object.keys(values).find(k => re.test(k)); return k ? values[k] : ''; };
    _state.leads = _state.leads || [];
    _state.leads.push({
      name: get(/(^|\[)name/i) || `${get(/first/i)} ${get(/last/i)}`.trim(),
      email: get(/email/i),
      phone: get(/phone/i),
      status: r.status,
    });
    if (_state.leads.length > 100) _state.leads = _state.leads.slice(-100);
  }
  return ok;
}

let _state = { running: false, mode: 'browse', total: 0, sent: 0, failed: 0, carted: 0, submitted: 0, url: '', startedAt: null };
function getStatus() { return { ..._state }; }
function stop() { _state.running = false; }

// A single browse visit: one page load (following redirects).
async function browseVisit(url) {
  const res = await req(bust(url), { headers: baseHeaders() }, {});
  await res.text().catch(() => {});
  return res.status < 400;
}

// A single shopper session: land -> add a product to cart. Per-bot cookie jar
// so the cart holds. Branches by platform (Woo GET vs Shopify /cart/add.js).
async function cartVisit(origin, target) {
  const jar = {};
  // 1. land on the site (establishes the cart/session cookie)
  const r = await req(bust(origin + '/'), { headers: baseHeaders() }, jar);
  await r.text().catch(() => {});

  if (!target.items.length) return r.status < 400;   // nothing to add, count as a visit
  const id = pick(target.items);

  // 2. add to cart
  let r2;
  if (target.platform === 'shopify') {
    const headers = { ...baseHeaders(), 'Content-Type': 'application/json', Accept: 'application/json', Referer: origin + '/' };
    r2 = await req(origin + '/cart/add.js', { method: 'POST', headers, body: JSON.stringify({ id: Number(id) || id, quantity: 1 }) }, jar);
  } else {
    r2 = await req(`${origin}/?add-to-cart=${id}&quantity=1`, { headers: baseHeaders() }, jar);
  }
  await r2.text().catch(() => {});
  const ok = r2.status < 400;
  if (ok) _state.carted++;
  return ok;
}

// Live-ads / CAPI stores that must NEVER receive synthetic cart/visit/form
// traffic, since server-side events would pollute real ad optimization.
const PROTECTED_DOMAINS = (process.env.VISITORS_BLOCKLIST || 'dalmend.com')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// Kick off the run in the background and return immediately. Poll getStatus().
function start(rawUrl, count, opts = {}) {
  let url = String(rawUrl || '').trim();
  if (!url) throw new Error('URL required');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let origin, host;
  try { const u = new URL(url); origin = u.origin; host = u.hostname.toLowerCase().replace(/^www\./, ''); }
  catch { throw new Error('Invalid URL'); }

  if (PROTECTED_DOMAINS.some(d => host === d || host.endsWith('.' + d))) {
    throw new Error(`${host} is on the protected list (live ads / CAPI). Refusing to send synthetic traffic. Edit VISITORS_BLOCKLIST in .env to change.`);
  }

  count = Math.max(1, Math.min(parseInt(count) || 1, 10000));
  // Scale concurrency with volume so a 10k run does not take all day, capped at 24.
  const autoConc = count > 2000 ? 24 : count > 500 ? 16 : count > 100 ? 8 : 4;
  const concurrency = Math.max(1, Math.min(opts.concurrency || autoConc, 24));
  const mode = ['cart', 'forms'].includes(opts.mode) ? opts.mode : 'browse';

  _state = { running: true, preparing: true, mode, total: count, sent: 0, failed: 0, carted: 0, submitted: 0, leads: [], url, startedAt: new Date().toISOString() };

  (async () => {
    // Resolve www/https redirects once so every later request lands cleanly.
    origin = await canonicalOrigin(origin);
    if (mode === 'browse') url = origin + new URL(url).pathname + new URL(url).search;

    let target = { platform: 'none', items: [] }, forms = [];
    if (mode === 'cart') {
      target = await discoverAddTargets(origin);
      _state.platform = target.platform;
      _state.productsFound = target.items.length;
      if (!target.items.length) { _state.running = false; _state.error = 'No products found to add'; return; }
    } else if (mode === 'forms') {
      const all = await discoverForms(origin);
      _state.formsFound = all.length;
      _state.captchaForms = all.filter(f => f.captcha).length;
      const providers = [...new Set(all.filter(f => f.provider).map(f => f.provider))];
      // Submittable = has fillable fields and is not CAPTCHA-protected.
      forms = all.filter(f => !f.captcha && !f.unparseable && f.fill && f.fill.length);
      if (!forms.length) {
        _state.running = false;
        if (all.some(f => f.captcha)) {
          _state.error = `Form found (${providers.join(', ') || 'embedded'}) but reCAPTCHA-protected - cannot submit without a real browser`;
        } else if (all.some(f => f.unparseable)) {
          _state.error = `Embedded form (${providers.join(', ') || 'iframe'}) is JS-rendered - cannot submit server-side`;
        } else {
          _state.error = 'No fillable forms found';
        }
        return;
      }
    }

    _state.preparing = false;   // discovery done, workers begin now
    let dispatched = 0;
    async function worker() {
      while (_state.running && dispatched < count) {
        dispatched++;
        try {
          const ok = mode === 'cart'  ? await cartVisit(origin, target)
                   : mode === 'forms' ? await formVisit(origin, forms)
                   :                    await browseVisit(url);
          if (ok) _state.sent++; else _state.failed++;
        } catch { _state.failed++; }
        await sleep(400 + Math.floor(Math.random() * 1100));   // human-ish jitter
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
    _state.running = false;
  })();

  return getStatus();
}

module.exports = { start, stop, getStatus, discoverForms, parseForms, formVisit };
