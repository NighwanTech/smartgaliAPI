import express from 'express';
import { randomUUID } from 'node:crypto';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import routes from './routes/index.js';
import registry from './monitoring/metrics.js';
import { httpMetricsMiddleware } from './monitoring/httpMetrics.middleware.js';
import healthRoutes from './monitoring/health.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { setupSwagger } from './swagger.js';
import env from './config/env.js';
import { secureProviderDocuments, secureBusinessDocuments } from './middleware/secureKycFiles.middleware.js';

// Initialize express app
const app = express();
app.set('trust proxy', env.trustProxy);

// Global Middlewares
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  crossOriginEmbedderPolicy: false,
  frameguard: false,
})); // Security headers
const corsMiddleware = cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman, curl) or file:// origin ('null')
    if (!origin || origin === 'null') {
      return callback(null, true);
    }
    
    // In development mode, allow all origins (Live Server, Flutter Web, local file / dev origins)
    if (!env.isProduction) {
      return callback(null, true);
    }

    const normalizedOrigin = origin.replace(/\/+$/, '');
    const isLoopbackOrLocal =
      /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(normalizedOrigin) ||
      /^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(normalizedOrigin);

    if (
      env.corsOrigins.includes('*') ||
      isLoopbackOrLocal ||
      env.corsOrigins.includes(normalizedOrigin)
    ) {
      return callback(null, true);
    }

    const error = new Error('Origin is not allowed by CORS.');
    error.statusCode = 403;
    callback(error);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'x-society-id',
    'X-Society-Id',
    'x-simulated-role',
    'X-Simulated-Role',
    'x-request-id',
    'X-Request-Id',
  ],
  credentials: true,
});
app.use(corsMiddleware); // Enable CORS
app.options('*', corsMiddleware); // Explicitly handle all preflight OPTIONS requests
// Skip JSON / urlencoded parsers for multipart requests (file uploads).
// If these parsers run on a multipart body they interfere with multer's
// stream reader, leaving req.file undefined even when the file was sent.
const isMultipart = (req) => (req.headers['content-type'] || '').startsWith('multipart/');
app.use((req, res, next) => isMultipart(req) ? next() : express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
})(req, res, next));
app.use((req, res, next) => isMultipart(req) ? next() : express.urlencoded({ extended: true })(req, res, next));
app.use(morgan(env.isProduction ? 'combined' : 'dev')); // HTTP request logger

// ── Phase 7: HTTP metrics middleware (correlation ID + Prometheus tracking) ──
app.use(httpMetricsMiddleware);

// ── Phase 7: Health endpoints (excluded from rate limiter and metrics) ────────
// GET /health/live  — liveness probe
// GET /health/ready — readiness probe (DB + Redis + Queue)
app.use('/health', healthRoutes);

// ── Phase 7: Prometheus /metrics endpoint ─────────────────────────────────────
// Security safeguards:
//  1. Metrics token check in production (METRICS_TOKEN env var)
//  2. Only bind to localhost in production if running behind a proxy
//  3. Excluded from general API rate limiter (mounted before /api/v1)
app.get('/metrics', async (req, res) => {
  // In production, require a bearer token to prevent public metric exposure.
  if (env.isProduction) {
    const metricsToken = process.env.METRICS_TOKEN;
    if (metricsToken && metricsToken.length >= 16) {
      const authHeader = req.headers['authorization'] || '';
      const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      if (provided !== metricsToken) {
        return res.status(401).end('Unauthorized');
      }
    }
    // If METRICS_TOKEN is not set in production, block the endpoint entirely
    // to prevent accidental public exposure.
    if (!metricsToken) {
      return res.status(403).end('Forbidden: set METRICS_TOKEN to enable this endpoint');
    }
  }
  try {
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
  } catch (err) {
    res.status(500).end(String(err));
  }
});

// Setup Swagger UI Documentation
setupSwagger(app);

// Secure private KYC provider & business documents: requires authentication & ownership/admin authorization
app.use('/uploads/provider-documents', secureProviderDocuments);
app.use('/uploads/business-documents', secureBusinessDocuments);

// UPLOADS_PATH must point to persistent storage in production.
app.use('/uploads', express.static(env.uploadsPath, {
  dotfiles: 'deny',
  fallthrough: !env.isProduction,
  index: false,
  maxAge: env.isProduction ? '1d' : 0,
  setHeaders: (res, filePath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.m4a') {
      res.setHeader('Content-Type', 'audio/mp4');
    } else if (ext === '.webm') {
      res.setHeader('Content-Type', 'audio/webm');
    }
    const origin = res.req?.headers?.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(filePath)}"`);
  },
}));

// In local dev mode, seamlessly proxy missing public /uploads/* files from canonical live media origin
if (!env.isProduction) {
  app.use('/uploads', async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', req.headers?.origin || '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
      return res.status(204).end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const cleanRel = (req.path || '').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('business-documents/') || cleanRel.startsWith('provider-documents/')) {
      return res.status(404).json({ success: false, message: 'Media file not found' });
    }
    try {
      const origin = (env.publicMediaOrigin || '').replace(/\/+$/, '');
      if (!origin || /localhost|127\.0\.0\.1/.test(origin)) {
        return res.status(404).json({ success: false, message: 'Media file not found' });
      }
      const remoteUrl = `${origin}/uploads/${cleanRel}`;
      const fetchHeaders = {};
      if (req.headers?.range) {
        fetchHeaders.range = req.headers.range;
      }
      const upstream = await fetch(remoteUrl, {
        method: req.method,
        headers: fetchHeaders,
      });
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(404).json({ success: false, message: 'Media file not found' });
      }
      const reqOrigin = req.headers?.origin;
      res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
      if (reqOrigin) res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const contentType = upstream.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (req.method === 'HEAD') {
        return res.status(upstream.status === 206 ? 206 : 200).end();
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.status(upstream.status === 206 ? 206 : 200).send(buf);
    } catch (_) {
      return res.status(404).json({ success: false, message: 'Media file not found' });
    }
  });
}

// Health Check Route (Stops Render's 404 logs on GET /)
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', message: 'SmartGali API is running' });
});

// API Routes
app.use('/api/v1', routes);

// 404 Route Handler
app.use(notFoundHandler);

// Global Error Handler (must be the last middleware)
app.use(errorHandler);

export default app;

