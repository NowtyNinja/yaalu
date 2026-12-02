import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { config } from './config';
import { securityHeaders, hppProtection, inputSanitizer } from './middlewares/security';
import { globalRateLimiter } from './middlewares/rateLimiter';
import { errorHandler } from './middlewares/errorHandler';
import apiRoutes from './routes';
import { resolveApkAsset } from './utils/releaseInfo';
import { db } from './database/store';

export function createApp(): Application {
  const app: Application = express();

  // Trust proxy for reverse proxy environments (e.g., AWS ALB, Nginx, Cloudflare)
  app.set('trust proxy', 1);

  // 1. Strict Security Headers
  app.use(securityHeaders);

  // 2. CORS configuration
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl)
        if (!origin) return callback(null, true);
        if (config.cors.allowedOrigins.includes('*') || config.cors.allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Blocked by CORS policy'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    })
  );

  // 3. Body Parsing with Payload Size Limits (Mitigates Buffer Overflow / Denial of Service)
  app.use(express.json({ limit: '50kb' }));
  app.use(express.urlencoded({ extended: true, limit: '50kb' }));

  // 4. Parameter Pollution Guard
  app.use(hppProtection);

  // 5. Deep Input Sanitization (Anti-XSS, Anti-NoSQL injection)
  app.use(inputSanitizer);

  // 6. Global Rate Limiter
  app.use(globalRateLimiter);

  const publicDir = path.join(__dirname, '../public');

  // Public App Landing & Download Page (/, /download, /install)
  app.get(['/', '/install', '/download'], (_req: Request, res: Response) => {
    res.removeHeader('Content-Security-Policy');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(path.join(publicDir, 'download.html'));
  });

  // Static uploads directory for user photos
  const uploadsDir = path.join(__dirname, '../uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const photosDir = path.join(uploadsDir, 'photos');
  if (!fs.existsSync(photosDir)) {
    fs.mkdirSync(photosDir, { recursive: true });
  }
  const audioDir = path.join(uploadsDir, 'audio');
  if (!fs.existsSync(audioDir)) {
    fs.mkdirSync(audioDir, { recursive: true });
  }
  app.use('/uploads', express.static(uploadsDir));

  // Direct APK Download Endpoint for instant wireless installation on phone
  app.get('/download-apk', (req: Request, res: Response) => {
    res.removeHeader('Content-Security-Policy');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const is32Bit = req.query.arch === '32';
    const asset = resolveApkAsset(is32Bit);

    if (!asset) {
      res.status(404).send('APK file not found or still compiling.');
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
    const isInitialGet = req.method === 'GET' && (!rangeHeader || rangeHeader.startsWith('bytes=0-'));
    if (isInitialGet) {
      db.recordAppDownload(is32Bit ? 'arm32' : 'arm64');
    }

    const downloadName = is32Bit
      ? `yaalu-dating-v${asset.version}-32bit.apk`
      : `yaalu-dating-v${asset.version}.apk`;
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.download(asset.filePath, downloadName, (err) => {
      if (err && !res.headersSent) {
        res.status(500).send('APK file download error: ' + err.message);
      }
    });
  });

  // Legal & App Store Compliance Web Pages (Privacy Policy, Terms of Service / EULA, Account Deletion)

  app.get('/privacy', (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, 'privacy.html'));
  });

  app.get('/terms', (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, 'terms.html'));
  });

  app.get(['/delete-account', '/delete-data'], (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, 'delete-account.html'));
  });

  // Admin Dashboard Web Portal - remove restrictive CSP for web admin portal & disable caching
  app.use('/admin', (_req: Request, res: Response, next) => {
    res.removeHeader('Content-Security-Policy');
    res.removeHeader('X-Frame-Options');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  }, express.static(path.join(__dirname, '../public/admin'), { cacheControl: false, etag: false }));

  app.get('/admin*', (_req: Request, res: Response) => {
    res.removeHeader('Content-Security-Policy');
    res.removeHeader('X-Frame-Options');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, '../public/admin/index.html'));
  });

  // Serve static assets from public directory
  app.use(express.static(publicDir));

  // 7. Mount Main API Routes
  app.use(config.apiPrefix, apiRoutes);

  // 8. 404 Handler for Unmatched Routes
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      message: `The requested endpoint [${req.method}] ${req.originalUrl} does not exist.`,
      errorCode: 'ROUTE_NOT_FOUND',
      timestamp: new Date().toISOString(),
    });
  });

  // 9. Centralized Error Handler (Prevents stack trace / database error disclosure)
  app.use(errorHandler);

  return app;
}
