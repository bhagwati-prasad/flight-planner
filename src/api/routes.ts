// REST API: one set of routes for every provider, e.g. POST /api/pkfare/search.
// Responses are { data, calls } on success and { error, calls } on failure, where
// `calls` lists the requests this app made to the provider.

import express, { Router, type Request, type Response } from 'express';
import { AppError, NotConfiguredError, NotFoundError, NotSupportedError, ValidationError } from '../booking/errors.ts';
import type { Booking, BookingProvider, DownloadedFile, Offer, PricedOffer, Price } from '../booking/types.ts';
import type { BookingHistory } from '../db/booking-history.ts';
import { callLog, type ProviderCall } from '../http.ts';
import type { ProviderEntry } from '../providers/index.ts';
import { OfferStore } from './offer-store.ts';
import {
  parseBookingDetails,
  parseDocumentFile,
  parseOfferId,
  parseQueueQuery,
  parseRefundRequest,
  parseSearchRequest,
  parseVoidRequest,
} from './validate.ts';

export function sendError(res: Response, err: unknown, calls: ProviderCall[] = []) {
  if (err instanceof AppError) {
    const { code, message, provider, details } = err;
    res.status(err.status).json({ error: { code, message, provider, details }, calls });
    return;
  }
  // express.json() errors, e.g. a body that is not valid JSON
  const status = (err as { status?: number })?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: { code: 'INVALID_REQUEST', message: (err as Error).message }, calls });
    return;
  }
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: (err as Error)?.message ?? String(err) }, calls });
}

function samePrice(a: Price, b: Price): boolean {
  return a.currency === b.currency && Math.abs(a.total - b.total) < 0.005;
}

function isPriced(offer: Offer): offer is PricedOffer {
  return (offer as PricedOffer).priced === true;
}

type Handler = (provider: BookingProvider, req: Request) => Promise<unknown>;

export function createApiRouter(providers: ProviderEntry[], store: OfferStore, history: BookingHistory): Router {
  const router = Router();
  const byName = new Map(providers.map((entry) => [entry.name, entry]));

  const providerFor = (req: Request): BookingProvider => {
    const name = String(req.params.provider);
    const entry = byName.get(name);
    if (!entry) {
      throw new NotFoundError('UNKNOWN_PROVIDER', `Unknown provider "${name}". Use one of: ${[...byName.keys()].join(', ')}`);
    }
    if (!entry.provider) throw new NotConfiguredError(entry.name, entry.label, entry.missing);
    return entry.provider;
  };

  /** Runs a handler for the provider in the URL and records its provider calls. */
  const handle = (fn: Handler) => async (req: Request, res: Response) => {
    const calls: ProviderCall[] = [];
    try {
      const provider = providerFor(req);
      const data = await callLog.run(calls, () => fn(provider, req));
      res.json({ data, calls });
    } catch (err) {
      sendError(res, err, calls);
    }
  };

  /**
   * Like handle, but answers with a file. The provider calls travel in the X-Provider-Calls
   * header (base64 JSON), so the page can still show them. Errors are JSON as usual.
   */
  const handleFile = (fn: (provider: BookingProvider, req: Request) => Promise<DownloadedFile>) => async (req: Request, res: Response) => {
    const calls: ProviderCall[] = [];
    try {
      const provider = providerFor(req);
      const file = await callLog.run(calls, () => fn(provider, req));
      res.setHeader('X-Provider-Calls', Buffer.from(JSON.stringify(calls)).toString('base64'));
      res.attachment(file.name);
      res.type(file.type);
      res.send(Buffer.from(file.data));
    } catch (err) {
      sendError(res, err, calls);
    }
  };

  const findOffer = (provider: BookingProvider, offerId: string): Offer => {
    const offer = store.get(offerId);
    if (!offer || offer.provider !== provider.name) {
      throw new NotFoundError('OFFER_NOT_FOUND', `Offer "${offerId}" not found or expired. Search again.`);
    }
    return offer;
  };

  const findPricedOffer = (provider: BookingProvider, offerId: string, nextStep: string): PricedOffer => {
    const offer = findOffer(provider, offerId);
    if (!isPriced(offer)) {
      throw new ValidationError(`Price the offer first (POST /api/:provider/price), then ${nextStep} with the offerId it returns`);
    }
    return offer;
  };

  /** Records a booking in the history. A database problem is logged, never fails the booking call. */
  const remember = <T extends Booking>(booking: T): T => {
    try {
      history.save(booking);
    } catch (err) {
      console.error('Could not record booking in the history:', err);
    }
    return booking;
  };

  // Bookings made or opened through this app. Works without the provider's credentials.
  router.get('/:provider/bookings', (req, res) => {
    const name = String(req.params.provider);
    if (!byName.has(name)) {
      sendError(res, new NotFoundError('UNKNOWN_PROVIDER', `Unknown provider "${name}". Use one of: ${[...byName.keys()].join(', ')}`));
      return;
    }
    res.json({ data: history.list(name), calls: [] });
  });

  router.get('/providers', (_req, res) => {
    const data = providers.map(({ name, label, provider, missing }) => ({ name, label, configured: !!provider, missing }));
    res.json({ data });
  });

  router.post(
    '/:provider/search',
    handle(async (provider, req) => {
      const offers = await provider.search(parseSearchRequest(req.body));
      return offers.map((offer) => store.add(offer));
    }),
  );

  router.post(
    '/:provider/price',
    handle(async (provider, req) => {
      const offer = findOffer(provider, parseOfferId(req.body));
      const priced = store.add(await provider.price(offer));
      return { ...priced, priceChanged: !samePrice(offer.price, priced.price), previousPrice: offer.price };
    }),
  );

  router.post(
    '/:provider/fare-rules',
    handle(async (provider, req) => {
      if (!provider.getFareRules) throw new NotSupportedError(provider.name, 'fare rules');
      return provider.getFareRules(findPricedOffer(provider, parseOfferId(req.body), 'ask for fare rules'));
    }),
  );

  router.post(
    '/:provider/ancillaries',
    handle(async (provider, req) => {
      if (!provider.getAncillaries) throw new NotSupportedError(provider.name, 'bags and seats');
      const offer = findPricedOffer(provider, parseOfferId(req.body), 'ask for bags and seats');
      const options = await provider.getAncillaries(offer);
      store.setAncillaries(offer.id, options);
      return options;
    }),
  );

  router.post(
    '/:provider/bookings',
    handle(async (provider, req) => {
      const offer = findPricedOffer(provider, parseOfferId(req.body), 'book');
      const { passengers, contact } = parseBookingDetails(req.body, offer, store.getAncillaries(offer.id), {
        addressRequiredBy: provider.contactAddressRequired ? provider.name : undefined,
      });
      return remember(await provider.book({ offer, passengers, contact }));
    }),
  );

  router.get(
    '/:provider/bookings/:id',
    handle(async (provider, req) => remember(await provider.getBooking(String(req.params.id)))),
  );

  router.post(
    '/:provider/bookings/:id/ticket',
    handle(async (provider, req) => remember(await provider.issueTicket(String(req.params.id)))),
  );

  router.post(
    '/:provider/bookings/:id/void',
    handle((provider, req) => {
      if (!provider.voidTicket) throw new NotSupportedError(provider.name, 'voiding tickets');
      return provider.voidTicket(String(req.params.id), parseVoidRequest(req.body));
    }),
  );

  router.post(
    '/:provider/bookings/:id/refund-quote',
    handle((provider, req) => {
      if (!provider.quoteRefund) throw new NotSupportedError(provider.name, 'refunds');
      return provider.quoteRefund(String(req.params.id), parseRefundRequest(req.body));
    }),
  );

  router.post(
    '/:provider/bookings/:id/refund',
    handle((provider, req) => {
      if (!provider.refund) throw new NotSupportedError(provider.name, 'refunds');
      return provider.refund(String(req.params.id), parseRefundRequest(req.body));
    }),
  );

  router.get(
    '/:provider/after-sales/:orderId',
    handle((provider, req) => {
      if (!provider.getAfterSalesStatus) throw new NotSupportedError(provider.name, 'refund and void status');
      return provider.getAfterSalesStatus(String(req.params.orderId));
    }),
  );

  router.get(
    '/:provider/documents/:fileId',
    handleFile((provider, req) => {
      if (!provider.downloadDocument) throw new NotSupportedError(provider.name, 'document downloads');
      return provider.downloadDocument(String(req.params.fileId));
    }),
  );

  router.get(
    '/:provider/queues/:queueId',
    handle((provider, req) => {
      if (!provider.getQueue) throw new NotSupportedError(provider.name, 'office queues');
      const queueId = String(req.params.queueId);
      return provider.getQueue(queueId, parseQueueQuery(queueId, req.query));
    }),
  );

  router.post(
    '/:provider/bookings/:id/price-check',
    handle((provider, req) => {
      if (!provider.checkPrice) throw new NotSupportedError(provider.name, 'price checks before ticketing');
      return provider.checkPrice(String(req.params.id));
    }),
  );

  router.post(
    '/:provider/bookings/:id/mark-issued',
    handle(async (provider, req) => {
      if (!provider.markIssuedForTesting) throw new NotSupportedError(provider.name, 'marking bookings issued in a sandbox');
      return remember(await provider.markIssuedForTesting(String(req.params.id)));
    }),
  );

  router.get(
    '/:provider/wallet',
    handle((provider) => {
      if (!provider.getWalletBalance) throw new NotSupportedError(provider.name, 'wallet balances');
      return provider.getWalletBalance();
    }),
  );

  // The file itself is the body (Content-Type: application/octet-stream), ?name=passport.pdf
  router.post(
    '/:provider/documents',
    express.raw({ type: 'application/octet-stream', limit: '5mb' }),
    handle((provider, req) => {
      if (!provider.uploadDocument) throw new NotSupportedError(provider.name, 'document uploads');
      return provider.uploadDocument(parseDocumentFile(req.body, req.query));
    }),
  );

  router.delete(
    '/:provider/bookings/:id',
    handle(async (provider, req) => {
      const result = await provider.cancel(String(req.params.id));
      try {
        history.setStatus(provider.name, result.id, 'cancelled');
      } catch (err) {
        console.error('Could not record the cancellation in the history:', err);
      }
      return result;
    }),
  );

  return router;
}
