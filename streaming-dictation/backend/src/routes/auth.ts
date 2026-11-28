import { Router, Request, Response } from 'express';
import { DB } from '../db';
import { verifyPassword } from '../services/auth';
import { config } from '../config';
import { LoginThrottle } from '../services/login-throttle';

/**
 * The process-wide login limiter (audit finding 3). It is created once so every request shares one budget;
 * a limiter per request would throttle nothing.
 */
export const defaultLoginThrottle = new LoginThrottle({
  maxAttempts: config.loginMaxAttempts,
  windowMs: config.loginWindowMs,
  globalMaxAttempts: config.loginGlobalMaxAttempts,
});

export function authRouter(_db: DB, throttle: LoginThrottle = defaultLoginThrottle): Router {
  const router = Router();

  router.post('/login', async (req: Request, res: Response) => {
    // `req.ip` honours the app's `trust proxy` setting, so behind Caddy this is the client, not the proxy.
    const address = req.ip ?? 'unknown';

    const { password } = req.body;
    if (!password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Password is required' });
    }

    // Take the slot *before* awaiting bcrypt: a burst of parallel requests cannot all pass a check that is only
    // updated after the first comparison finishes.
    const reservation = throttle.reserve(address);
    if (reservation === null) {
      res.set('Retry-After', String(throttle.retryAfterSeconds(address)));
      return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
    }

    const valid = await verifyPassword(password);
    if (!valid) {
      // The reservation stays in place: it is this failure.
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    throttle.release(address, reservation);
    req.session.userId = 'user';
    res.json({ ok: true });
  });

  router.post('/logout', (req: Request, res: Response) => {
    req.session.destroy(() => {
      res.json({ ok: true });
    });
  });

  router.get('/session', (req: Request, res: Response) => {
    if (req.session.userId) {
      res.json({ authenticated: true });
    } else {
      res.json({ authenticated: false });
    }
  });

  return router;
}
