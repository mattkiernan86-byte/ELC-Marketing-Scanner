// ─── CORS ─────────────────────────────────────────────────────────────────────
// Same shape as Jack's cors.js: reflect only known app origins; unknown origins
// get the canonical production origin back so third-party sites can't read API
// responses through visitors' browsers. Extra origins (e.g. a custom domain)
// come in via the CORS_EXTRA_ORIGINS secret without a code change.
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const PROD_ORIGIN = "https://elcapp-cs.netlify.app";

const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/elcapp-cs\.netlify\.app$/,                // production console
  /^https:\/\/[a-z0-9-]+--elcapp-cs\.netlify\.app$/,    // staging + deploy previews
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,         // local dev / e2e
];

export function corsFor(origin, env) {
  let allowed = null;
  if (origin) {
    if (ALLOWED_ORIGIN_PATTERNS.some(re => re.test(origin))) allowed = origin;
    else if (env && typeof env.CORS_EXTRA_ORIGINS === 'string' &&
             env.CORS_EXTRA_ORIGINS.split(',').map(s => s.trim()).includes(origin)) allowed = origin;
  }
  return { ...CORS, "Access-Control-Allow-Origin": allowed || PROD_ORIGIN, "Vary": "Origin" };
}
