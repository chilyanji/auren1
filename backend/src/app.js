import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';

import { env } from './config/env.js';
import apiRoutes from './routes/index.js';
import seoRoutes from './routes/seo.routes.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';
import { requireTrustedOrigin } from './middleware/originCheck.js';
import { rejectUnsafeKeys } from './middleware/sanitizeBody.js';

// ESM has no __dirname. On Windows this matters more than on Linux —
// hand-built paths with '/' mostly work until they suddenly don't.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Signed server-to-server; verified by HMAC, carries no cookie. */
const WEBHOOK_PATH = '/api/payments/webhook';

const app = express();

app.disable('x-powered-by');
/* Phase 12c: from TRUST_PROXY (see config/env.js). Trusting a proxy that
   is not there lets any client pick its own IP and dodge rate limits. */
app.set('trust proxy', env.trustProxy);

/* ---------- Security & parsing ---------- */
/* Helmet defaults, including Cross-Origin-Resource-Policy: same-origin
   for API responses. Product images opt out below, on /uploads only. */
app.use(helmet());

app.use(
  cors({
    origin: env.clientOrigins,
    credentials: true,              // required for the JWT cookie in Phase 7
  }),
);

/* JSON only. Phase 12c removed express.urlencoded(): an ordinary HTML
   <form> on another site can send url-encoded bodies without any CORS
   check, which made cross-site form posts possible. Nothing in this API
   needs them. 100 kB is ample for the largest admin product payload.

   The Razorpay webhook signature is an HMAC over the EXACT raw bytes.
   express.json() consumes the stream, so the raw buffer is captured on
   the way past — scoped to the webhook path. */
app.use(express.json({
  limit: '100kb',
  verify: (req, res, buf) => {
    if (req.originalUrl.startsWith(WEBHOOK_PATH)) req.rawBody = buf;
  },
}));
/* Express 5 leaves req.body undefined when a request has no JSON body,
   and a handler reading req.body.reason then crashes with a 500. An empty
   object restores the Express 4 behaviour every controller was written for. */
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
app.use(cookieParser());
app.use(compression());

if (!env.isProd) app.use(morgan('dev'));

/* ---------- Static uploads ---------- */
app.use(
  '/uploads',
  express.static(path.join(__dirname, '..', 'uploads'), {
    maxAge: '7d',
    index: false,                   // never serve or list a directory
    fallthrough: false,             // a missing file 404s here, not at the catch-all
    /* Product photos are public and may be shown by a storefront on
       another origin, so only they are cross-origin readable. */
    setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
  }),
);

/* ---------- Rate limiting ---------- */
app.use(
  '/api',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: env.isProd ? 300 : 2000,   // a hot-reloading frontend is chatty
    standardHeaders: true,
    legacyHeaders: false,
    // Catalogue reads and safe methods are free. Signed webhooks must never
    // be dropped by a per-IP counter (Razorpay retries from a shared pool).
    skip: (req) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      || req.originalUrl.split('?')[0].startsWith(WEBHOOK_PATH),
    message: { success: false, message: 'Too many requests. Please try again shortly.' },
  }),
);

/* ---------- Request hygiene (Phase 12c) ---------- */
// CSRF: state-changing requests must come from the storefront's own origin.
app.use('/api', requireTrustedOrigin({
  allowedOrigins: env.clientOrigins,
  exemptPaths: [WEBHOOK_PATH],
}));
// No "$operator" or "__proto__" keys anywhere in a JSON body.
app.use('/api', rejectUnsafeKeys);

/* ---------- Routes ---------- */
app.use('/api', apiRoutes);

/* /robots.txt and /sitemap.xml live at the site root, outside /api. */
app.use(seoRoutes);

/* ---------- Tail: order matters ---------- */
app.use(notFound);      // pathless, so it works on Express 4 and 5
app.use(errorHandler);  // must be registered last

export default app;
