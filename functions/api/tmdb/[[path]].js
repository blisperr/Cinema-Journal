// Cloudflare Pages Function: /api/tmdb/*  ->  https://api.themoviedb.org/3/*
// The shared TMDB key lives only in the TMDB_KEY secret and is never sent to the browser.

const PATHS = [
  /^search\/multi$/,
  /^(movie|tv)\/\d{1,9}$/,
  /^tv\/\d{1,9}\/season\/\d{1,3}$/,
];
const PARAMS = {
  query: (v) => v.length <= 200,
  include_adult: (v) => /^(true|false)$/.test(v),
  append_to_response: (v) => /^[a-z_,]{1,80}$/.test(v),
  language: (v) => /^[a-zA-Z-]{2,10}$/.test(v),
  page: (v) => /^\d{1,3}$/.test(v),
};

const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });

export async function onRequest({ request, env, params, waitUntil }) {
  if (request.method !== 'GET') return json(405, { error: 'Method not allowed' }, { Allow: 'GET' });
  if (!env.TMDB_KEY) return json(503, { error: 'Shared key not configured' });

  const url = new URL(request.url);

  // Browsers only: the request must come from this same site.
  const site = request.headers.get('Sec-Fetch-Site');
  const origin = request.headers.get('Origin');
  if (site !== 'same-origin' && origin !== url.origin) return json(403, { error: 'Forbidden' });

  // Path allowlist.
  const path = [].concat(params.path || []).join('/');
  if (!PATHS.some((re) => re.test(path))) return json(403, { error: 'Path not allowed' });

  // Parameter allowlist; the client's own api_key / Authorization is never forwarded.
  const clean = new URLSearchParams();
  for (const [k, v] of [...url.searchParams].sort(([a], [b]) => a.localeCompare(b))) {
    if (!PARAMS[k] || !PARAMS[k](v)) return json(400, { error: 'Bad parameter: ' + k });
    clean.set(k, v);
  }

  // Edge cache (key contains no secret).
  const ttl = path.startsWith('search') ? 3600 : 86400;
  const cacheKey = new Request(`${url.origin}/__tmdb_cache/${path}?${clean}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const upstream = new URL('https://api.themoviedb.org/3/' + path);
  const headers = { Accept: 'application/json' };
  if (env.TMDB_KEY.length > 40) headers.Authorization = 'Bearer ' + env.TMDB_KEY; // v4 token
  else clean.set('api_key', env.TMDB_KEY); // v3 key
  upstream.search = clean.toString();

  let r;
  try {
    r = await fetch(upstream, { headers });
  } catch {
    return json(502, { error: 'Upstream unreachable' });
  }

  if (r.status === 429) return json(429, { error: 'Busy' }, { 'Retry-After': r.headers.get('Retry-After') || '2' });
  if (!r.ok) return json(r.status === 404 ? 404 : 502, { error: 'Upstream error' });

  const res = new Response(r.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=600, s-maxage=${ttl}`,
    },
  });
  waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}
