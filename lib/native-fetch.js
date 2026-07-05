// Drop-in fetch() replacement using Node built-in https/http
// Required on SiteGround: undici (the fetch backend) needs WebAssembly which is blocked.
const https = require('https');
const http  = require('http');

function nativeFetch(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch(e) { return reject(e); }
    const lib  = parsed.protocol === 'https:' ? https : http;
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    const reqOpts = {
      hostname: parsed.hostname,
      port,
      path: (parsed.pathname || '/') + (parsed.search || ''),
      method: (opts.method || 'GET').toUpperCase(),
      headers: Object.assign({}, opts.headers || {}),
    };
    const body = opts.body != null
      ? (typeof opts.body === 'string' ? Buffer.from(opts.body) : opts.body)
      : null;
    if (body) reqOpts.headers['Content-Length'] = body.length;

    const req = lib.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const sc = res.headers['set-cookie'];
        resolve({
          ok:      res.statusCode >= 200 && res.statusCode < 300,
          status:  res.statusCode,
          // Raw Set-Cookie values (array), since the joined get() form is lossy.
          setCookie: Array.isArray(sc) ? sc : (sc ? [sc] : []),
          headers: {
            get: (n) => {
              const v = res.headers[n.toLowerCase()];
              return Array.isArray(v) ? v.join(', ') : (v ?? null);
            },
          },
          text: () => Promise.resolve(buf.toString('utf8')),
          json: () => { try { return Promise.resolve(JSON.parse(buf.toString('utf8'))); } catch(e) { return Promise.reject(e); } },
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

module.exports = nativeFetch;
