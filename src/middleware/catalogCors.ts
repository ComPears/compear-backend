import cors from 'cors';
import type { RequestHandler } from 'express';

// Only numbered deploy previews for this Netlify site, never arbitrary subdomains.
const preview = /^https:\/\/deploy-preview-[1-9]\d*--compear\.netlify\.app$/;
const publicRead = /^\/(?:products(?:\/(?:slug\/)?[^/]+)?|stores(?:\/locations)?|compare\/[^/]+|deals(?:\/digest)?|shopping\/guides(?:\/[^/]+)?|insights\/(?:features|history\/[^/]+))\/?$/;

export function catalogCors(allowedOrigins: readonly string[]): RequestHandler {
  const trusted = cors({ origin: true });
  const catalog = cors({ origin: preview, methods: ['GET'], allowedHeaders: ['Content-Type'] });
  return (req, res, next) => {
    const origin = req.get('Origin');
    if (!origin || allowedOrigins.includes(origin)) return trusted(req, res, next);
    const read = req.method === 'GET' ||
      (req.method === 'OPTIONS' && req.get('Access-Control-Request-Method') === 'GET');
    if (read && preview.test(origin) && publicRead.test(req.path)) {
      return catalog(req, res, next);
    }
    res.vary('Origin');
    res.status(403).json({ error: 'Origin not allowed' });
  };
}
