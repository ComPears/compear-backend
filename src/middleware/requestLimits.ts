import { rateLimit } from 'express-rate-limit';
import type { RequestHandler } from 'express';

// Keep probes bounded even when the public API has exhausted its own quota.
// Match only the two safe GET routes, never metrics, vitals or a prefix.
export function requestLimits(apiMax = 300, probeMax = 60): RequestHandler {
  const options = { standardHeaders: true, legacyHeaders: false };
  const api = rateLimit({ ...options, windowMs: 15 * 60_000, max: apiMax });
  const probes = rateLimit({ ...options, windowMs: 60_000, max: probeMax });
  return (req, res, next) => {
    const probe = req.method === 'GET' && /^\/health\/(live|ready)\/?$/i.test(req.path);
    return (probe ? probes : api)(req, res, next);
  };
}
