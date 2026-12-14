import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { NotFoundError } from './booking/errors.ts';
import { createApiRouter, sendError } from './api/routes.ts';
import { OfferStore } from './api/offer-store.ts';
import type { ProviderEntry } from './providers/index.ts';

const publicDir = join(import.meta.dirname, '..', 'public');

export function createApp(providers: ProviderEntry[], store = new OfferStore()) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  app.use('/api', createApiRouter(providers, store));
  app.use('/api', (req, res) => {
    sendError(res, new NotFoundError('NOT_FOUND', `No API route for ${req.method} ${req.originalUrl}`));
  });

  app.use(express.static(publicDir));

  // Errors raised outside the API handlers, e.g. a request body that is not valid JSON.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => sendError(res, err));
  return app;
}
