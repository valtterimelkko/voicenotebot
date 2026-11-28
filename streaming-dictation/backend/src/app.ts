import express from 'express';
import path from 'path';
import './types'; // ambient Request.requestId augmentation
import type { DB } from './db';
import { sessionMiddleware, requireAuth, requireAuthOrServiceToken } from './middleware/auth';
import { requestId } from './middleware/requestId';
import { requestLogger } from './middleware/requestLogger';
import { errorHandler } from './middleware/errorHandler';
import { authRouter } from './routes/auth';
import { transcriptsRouter } from './routes/transcripts';
import { settingsRouter } from './routes/settings';
import { recordingsRouter } from './routes/recordings';
import { healthRouter } from './routes/health';
import { config } from './config';

export interface CreateAppOptions {
  /** Serve the built frontend (static + SPA fallback). Production only. */
  serveStatic?: boolean;
}

/**
 * Single source of truth for the Express stack.
 *
 * Production (`index.ts`) and integration tests share this so that
 * middleware ordering, error handling, and routing are exercised
 * identically in both. Listens/signal-handling/retention stay in index.ts.
 */
export function createApp(db: DB, opts: CreateAppOptions = {}): express.Application {
  const app = express();

  app.set('trust proxy', 1);

  // Observability: tag every request with a correlatable id and a finish log
  // line. Registered first so even body-parse / session errors are covered.
  app.use(requestId());
  app.use(requestLogger());

  // The session comes before any body parser: an anonymous request must be answered 401 without the service
  // allocating and parsing its body first (audit finding 5 — the old stack parsed 50 MB before authorising).
  app.use(sessionMiddleware(db));
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.locals.db = db;

  // Per-route body limits: the API's JSON is a password or a settings row, so a small cap is ample. Audio is the only
  // large body, it is raw octet-stream, and it is parsed only on the authenticated recording routes.
  const jsonBody = express.json({ limit: config.jsonBodyLimit });
  const rawAudioBody = express.raw({ type: 'application/octet-stream', limit: config.maxChunkBytes });
  /**
   * The audio body parser, with a refusal that names the limit.
   *
   * body-parser's own over-limit error is a generic "request entity too large"; the route's own check (which this
   * backstops) answers "Audio chunk is too large". Both are 413, and the documented body should be the honest one.
   */
  const audioBody: express.RequestHandler = (req, res, next) => {
    rawAudioBody(req, res, (err?: unknown) => {
      if (err && typeof err === 'object' && (err as { type?: string }).type === 'entity.too.large') {
        return res.status(413).json({ error: 'Audio chunk is too large' });
      }
      return next(err);
    });
  };

  app.use('/auth', jsonBody, authRouter(db));
  app.use('/api/recordings', requireAuthOrServiceToken, audioBody, recordingsRouter(db));
  app.use('/api/transcripts', requireAuth, jsonBody, transcriptsRouter(db));
  app.use('/api/settings', requireAuth, jsonBody, settingsRouter(db));
  app.use('/', healthRouter(db));

  if (opts.serveStatic) {
    const frontendDist = path.join(__dirname, '..', '..', 'frontend', 'dist');
    app.use(express.static(frontendDist));
    app.get('*', (req, res, next) => {
      if (req.accepts('html') || req.path.includes('.')) {
        res.sendFile(path.join(frontendDist, 'index.html'), (err) => {
          if (err) next(err);
        });
      } else {
        next();
      }
    });
  }

  // Last-resort error handler — MUST be registered after all routes/middleware.
  app.use(errorHandler());

  return app;
}
