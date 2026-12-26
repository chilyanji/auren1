import 'dotenv/config';

/* Keys without a safe default. Missing any of these is a configuration
   error, not a runtime condition — so we exit rather than limp along. */
const REQUIRED = ['MONGO_URI', 'JWT_SECRET'];

const missing = REQUIRED.filter((k) => !process.env[k]?.trim());
if (missing.length) {
  console.error('\n[config] Missing required environment variables:');
  missing.forEach((k) => console.error(`  - ${k}`));
  console.error('\nCheck backend/.env exists, has no BOM, and defines these.\n');
  process.exit(1);
}

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

/* ---- JWT secret strength (Phase 12c) ----
   Anyone who knows the secret can mint an admin token. A short or
   example secret is tolerated in development (with a warning) but
   refused in production. */
const GENERATE_HINT = '  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"';
const KNOWN_PLACEHOLDERS = ['replace_with_a_long_random_string', 'secret', 'changeme', 'your_jwt_secret'];
const jwtSecretWeak = process.env.JWT_SECRET.length < 32
  || KNOWN_PLACEHOLDERS.includes(process.env.JWT_SECRET.trim().toLowerCase());

if (jwtSecretWeak && isProd) {
  console.error('\n[config] JWT_SECRET is too weak for production (needs 32+ random characters).');
  console.error(`Generate one with:\n${GENERATE_HINT}\n`);
  process.exit(1);
}
if (jwtSecretWeak) {
  console.warn('[config] JWT_SECRET is short or a placeholder. Fine for development only. Generate one with:');
  console.warn(GENERATE_HINT);
}

/* ---- trust proxy (Phase 12c) ----
   Express derives req.ip — which every rate limiter keys on — from
   X-Forwarded-For only if told how many proxies sit in front of it.
   Trusting a proxy that is not there lets any client choose its own IP
   with a header and walk past every limit.
     TRUST_PROXY=false  nothing in front (development, direct VPS)
     TRUST_PROXY=1      one reverse proxy / platform router (typical PaaS)
   Default: 1 in production, false otherwise. */
function parseTrustProxy(raw) {
  if (raw == null || raw.trim() === '') return isProd ? 1 : false;
  const v = raw.trim().toLowerCase();
  if (v === 'false' || v === '0') return false;
  if (v === 'true') return 1;                 // never "trust everything"
  if (/^\d+$/.test(v)) return Number(v);
  return raw.trim();                          // e.g. 'loopback', a subnet list
}

/* ---- Auth cookie SameSite (Phase 12c) ----
   'lax' (default) is right when the shop and the API share a site —
   www.sillage.in and api.sillage.in count as the same site. Use 'none'
   only if they live on unrelated domains; it requires HTTPS, and the
   Origin check in middleware/originCheck.js is then the CSRF defence. */
function parseSameSite(raw) {
  const v = (raw ?? 'lax').trim().toLowerCase();
  if (!['lax', 'strict', 'none'].includes(v)) {
    console.warn(`[config] COOKIE_SAMESITE="${raw}" is not lax|strict|none — using lax.`);
    return 'lax';
  }
  if (v === 'none' && !isProd) {
    // Browsers drop SameSite=None cookies that are not Secure, and
    // development runs on plain http.
    console.warn('[config] COOKIE_SAMESITE=none needs HTTPS — using lax in development.');
    return 'lax';
  }
  return v;
}

export const env = {
  nodeEnv,
  isProd,
  port: Number(process.env.PORT) || 5000,

  mongoUri: process.env.MONGO_URI,

  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',

  // Comma-separated so staging and production origins can be added later.
  // Also the allow-list for the CSRF Origin check — list EVERY origin the
  // storefront is served from.
  clientOrigins: (process.env.CLIENT_URL ?? 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),

  /* The public storefront address, used for absolute URLs in sitemap.xml
     and robots.txt. Search engines reject relative URLs there. Defaults to
     the first CLIENT_URL; set it explicitly in production
     (e.g. SITE_URL=https://www.sillage.in). No trailing slash. */
  siteUrl: (process.env.SITE_URL
    ?? (process.env.CLIENT_URL ?? 'http://localhost:5173').split(',')[0])
    .trim()
    .replace(/\/+$/, ''),

  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  cookieSameSite: parseSameSite(process.env.COOKIE_SAMESITE),

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID ?? '',
    keySecret: process.env.RAZORPAY_KEY_SECRET ?? '',
    /* Set in the Razorpay dashboard when you create the webhook. It is
       a DIFFERENT secret from the API key secret — using the key secret
       here is why webhook verification usually fails first time. */
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? '',
  },
};
