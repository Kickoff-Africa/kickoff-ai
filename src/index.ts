import './polyfills';
import express from 'express';
import cors from 'cors';
import pinoHttp from 'pino-http';
import { stdSerializers } from 'pino';
import { config } from './config/env';
import { logger } from './config/logger';
import { swaggerSpec, partnerSwaggerSpec } from './config/swagger';
import { generateDocsHtml } from './docs/docsUi';
import { docsClientJs } from './docs/docsClient';
import { pool, query } from './config/database';
import { authRouter } from './routes/auth';
import { accessRouter } from './routes/access';
import { extensionsRouter } from './routes/extensions';
import { conversationsRouter } from './routes/conversations';
import { messagesRouter } from './routes/messages';
import { adminRouter } from './routes/admin';
import { knowledgeBaseRouter } from './routes/knowledgeBase';
import { analyticsRouter } from './routes/analytics';
import { flightsRouter } from './routes/flights';
import { partnerRouter } from './routes/partner';
import { apiKeysRouter } from './routes/apiKeys';
import { partnerAccountRouter } from './routes/partnerAccount';
import { adminPartnersRouter } from './routes/adminPartners';
import { whatsappRouter } from './routes/whatsapp';
import { startDailyDigestJob } from './jobs/dailyDigest';

export const app = express();

// Production sits behind Coolify's reverse proxy, so without this Express
// sees the proxy's own internal address as the client IP on every request
// (confirmed in production logs: remoteAddress was the Docker-internal
// ::ffff:10.0.1.19 on every request) rather than the real client — trusting
// the proxy is what makes `req.ip` resolve from X-Forwarded-For instead.
// Needed for IP-based geolocation (see routes/messages.ts).
app.set('trust proxy', true);

const corsOptions: cors.CorsOptions = {
  origin: '*',
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
  exposedHeaders: [
    'X-Conversation-Id',
    'X-Access-Tokens-Remaining',
    'X-Access-Tokens-Used',
    'X-Access-Total-Allowed',
    'X-Access-Window-Expires-At',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'Retry-After',
  ],
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  optionsSuccessStatus: 204,
};

// Handle preflight for all routes
app.options('/{*path}', cors(corsOptions));
app.use(cors(corsOptions));
app.use(
  express.json({
    // Kept so the WhatsApp webhook can verify Meta's HMAC signature, which
    // is computed over the exact raw bytes, not the re-serialized JSON.
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: Buffer }).rawBody = buf;
    },
  }),
);
app.use(
  pinoHttp({
    logger,
    serializers: {
      // The WhatsApp webhook URL carries a shared secret (?secret=...); keep it out of the logs.
      req: (req) => {
        const serialized = stdSerializers.req(req);
        if (typeof serialized.url === 'string') {
          serialized.url = serialized.url.replace(/([?&]secret=)[^&]*/gi, '$1[redacted]');
        }
        const q = (serialized as { query?: Record<string, unknown> }).query;
        if (q && 'secret' in q) (serialized as { query?: Record<string, unknown> }).query = { ...q, secret: '[redacted]' };
        return serialized;
      },
    },
  }),
);

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Serve OpenAPI spec as JSON
app.get('/docs/spec.json', (_req, res) => {
  res.json(swaggerSpec);
});

// Serve custom API docs UI
app.get('/docs', (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(generateDocsHtml());
});

// Scalar API reference, rendered from the same OpenAPI spec as /docs.
app.get('/reference', (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>KickoffAI API Reference</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="/docs/spec.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`);
});

// Partner API docs: a separate page and spec, listing only /partner/v1.
app.get('/partner/docs/spec.json', (_req, res) => {
  res.json(partnerSwaggerSpec);
});
app.get('/partner/docs', (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>FAAN Assist Partner API</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="/partner/docs/spec.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`);
});

// Serve docs client JS (separate file avoids template literal escaping issues)
app.get('/docs/client.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.send(docsClientJs);
});

app.use('/auth', authRouter);
app.use('/access', accessRouter);
app.use('/extensions', extensionsRouter);
app.use('/conversations', conversationsRouter);
app.use('/conversations', messagesRouter);
app.use('/whatsapp', whatsappRouter);
app.use('/admin', adminRouter);
app.use('/admin/knowledge-base', knowledgeBaseRouter);
app.use('/analytics', analyticsRouter);
app.use('/flights', flightsRouter);
app.use('/partner/v1', partnerRouter);
app.use('/admin/api-keys', apiKeysRouter);
app.use('/admin/partners', adminPartnersRouter);
app.use('/partner/account', partnerAccountRouter);

async function start(): Promise<void> {
  try {
    const result = await pool.query('SELECT NOW()');
    logger.info({ connectedAt: result.rows[0].now }, 'Database connected');
  } catch (err) {
    logger.fatal({ err }, 'Failed to connect to database');
    process.exit(1);
  }

  try {
    const seedResult = await query(
      `INSERT INTO users (email, role) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`,
      [config.adminEmail, 'admin'],
    );
    if (seedResult.rowCount && seedResult.rowCount > 0) {
      logger.info({ email: config.adminEmail }, 'Admin user created');
    } else {
      logger.debug({ email: config.adminEmail }, 'Admin user already exists');
    }
  } catch (err) {
    logger.error({ err }, 'Failed to seed admin user');
  }

  app.listen(config.port, () => {
    logger.info({ port: config.port }, 'KickoffAI server started');
    logger.info({ url: `http://localhost:${config.port}/docs` }, 'API docs available');
  });

  startDailyDigestJob();
}

start();
