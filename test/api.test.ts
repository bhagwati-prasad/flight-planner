import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import type { BookingProvider } from '../src/booking/types.ts';
import { createProviders } from '../src/providers/index.ts';
import { MockProvider } from '../src/providers/mock/mock-provider.ts';
import { legacySign } from '../src/providers/pkfare/signature.ts';
import { fakeFetch, fixture, silenceLogs } from './helpers.ts';

silenceLogs();

// PKFare and Amadeus answer from doc fixtures; the mock provider needs nothing.
const providerFetch = fakeFetch([
  ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
  ['/v1/security/oauth2/token', () => ({ body: { access_token: 'secret-token', expires_in: 1799 } })],
  ['/v2/shopping/flight-offers', () => ({ body: fixture('amadeus/search.json') })],
]);
const env = {
  PKFARE_PARTNER_ID: 'PARTNER',
  PKFARE_PARTNER_KEY: 'PARTNER-KEY',
  AMADEUS_CLIENT_ID: 'CLIENT',
  AMADEUS_CLIENT_SECRET: 'CLIENT-SECRET',
};

let base = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

before(async () => {
  server = createApp(createProviders(env, providerFetch.fetch)).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}/api`;
});

after(() => server.close());

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const oneWay = {
  legs: [{ origin: 'sin', destination: 'bkk', date: '2027-02-10' }],
  passengers: { adults: 1, children: 0, infants: 1 },
};

const passengers = [
  {
    type: 'ADT',
    firstName: 'James',
    lastName: 'Walker',
    gender: 'M',
    dateOfBirth: '1990-01-15',
    nationality: 'sg',
    document: { number: 'E1234567', expiryDate: '2031-01-01', issuingCountry: 'SG' },
  },
  {
    type: 'INF',
    firstName: 'Lucas',
    lastName: 'Walker',
    gender: 'M',
    dateOfBirth: '2026-03-01',
    nationality: 'SG',
    document: { number: 'E7654321', expiryDate: '2031-01-01', issuingCountry: 'SG' },
  },
];
const contact = { firstName: 'James', lastName: 'Walker', email: 'james@example.com', phoneCountryCode: '+65', phone: '9123 4567' };

describe('REST API', () => {
  it('lists the providers and whether they are configured', async () => {
    const { status, json } = await call('GET', '/providers');
    assert.equal(status, 200);
    assert.deepEqual(
      json.data.map((p: any) => [p.name, p.configured]),
      [
        ['pkfare', true],
        ['amadeus', true],
        ['mock', true],
      ],
    );
  });

  it('runs the whole flow with the mock provider: search, price, book, ticket, get', async () => {
    const search = await call('POST', '/mock/search', oneWay);
    assert.equal(search.status, 200);
    assert.equal(search.json.data.length, 3);
    assert.equal(search.json.data[0].itineraries[0].segments[0].origin, 'SIN');
    assert.equal(search.json.calls.length, 1);

    // The third mock offer changes price when priced.
    const offer = search.json.data[2];
    const priced = await call('POST', '/mock/price', { offerId: offer.id });
    assert.equal(priced.status, 200);
    assert.equal(priced.json.data.priced, true);
    assert.equal(priced.json.data.priceChanged, true);
    assert.equal(priced.json.data.previousPrice.total, offer.price.total);
    assert.notEqual(priced.json.data.id, offer.id);

    const unpriced = await call('POST', '/mock/bookings', { offerId: offer.id, passengers, contact });
    assert.equal(unpriced.status, 400);
    assert.match(unpriced.json.error.message, /Price the offer first/);

    const booked = await call('POST', '/mock/bookings', { offerId: priced.json.data.id, passengers, contact });
    assert.equal(booked.status, 200);
    const booking = booked.json.data;
    assert.equal(booking.status, 'booked');
    assert.equal(booking.passengers.length, 2);

    const ticketed = await call('POST', `/mock/bookings/${booking.id}/ticket`);
    assert.equal(ticketed.json.data.status, 'ticketed');
    assert.ok(ticketed.json.data.passengers.every((p: any) => p.ticketNumbers.length === 1));

    const read = await call('GET', `/mock/bookings/${booking.id}`);
    assert.equal(read.json.data.status, 'ticketed');

    const cancel = await call('DELETE', `/mock/bookings/${booking.id}`);
    assert.equal(cancel.status, 502);
    assert.deepEqual(
      { code: cancel.json.error.code, provider: cancel.json.error.provider },
      { code: 'ALREADY_TICKETED', provider: 'mock' },
    );
  });

  it('cancels a held booking', async () => {
    const search = await call('POST', '/mock/search', { ...oneWay, passengers: { adults: 1 } });
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[1].id });
    assert.equal(priced.json.data.documentRequired, false);
    const booked = await call('POST', '/mock/bookings', {
      offerId: priced.json.data.id,
      passengers: [{ ...passengers[0], document: undefined }],
      contact,
    });
    const cancel = await call('DELETE', `/mock/bookings/${booked.json.data.id}`);
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.data.status, 'cancelled');
  });

  it('rejects invalid input with every problem listed', async () => {
    const { status, json } = await call('POST', '/mock/search', {
      legs: [{ origin: 'SINGAPORE', destination: 'BKK', date: '2027-02-30' }],
      passengers: { adults: 1, infants: 2 },
      cabin: 'LUXURY',
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, 'INVALID_REQUEST');
    assert.deepEqual(json.error.details, [
      'legs[0].origin must be a 3-letter IATA code',
      'legs[0].date must be a date as YYYY-MM-DD',
      'passengers.infants cannot be more than adults',
      'cabin must be one of ECONOMY, PREMIUM_ECONOMY, BUSINESS, FIRST',
    ]);
  });

  it('checks passengers against the priced offer', async () => {
    const search = await call('POST', '/mock/search', oneWay);
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[0].id });
    const { status, json } = await call('POST', '/mock/bookings', {
      offerId: priced.json.data.id,
      passengers: [{ ...passengers[0], document: undefined }],
      contact,
    });
    assert.equal(status, 400);
    assert.ok(json.error.details.includes('passengers[0].document is required: this offer needs passport details'));
    assert.ok(json.error.details.some((d: string) => d.startsWith('passengers must match the offer: 1 ADT, 0 CHD, 1 INF')));
  });

  it('returns clear errors for unknown providers, offers, routes and bad JSON', async () => {
    const unknown = await call('GET', '/nope/bookings/1');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'UNKNOWN_PROVIDER');

    const offer = await call('POST', '/mock/price', { offerId: 'mock-missing' });
    assert.equal(offer.status, 404);
    assert.equal(offer.json.error.code, 'OFFER_NOT_FOUND');

    const route = await call('GET', '/mock/whatever');
    assert.equal(route.status, 404);

    const badJson = await call('POST', '/mock/search', '{bad');
    assert.equal(badJson.status, 400);
  });

  it('does not use an offer from one provider with another', async () => {
    const search = await call('POST', '/mock/search', oneWay);
    const { status } = await call('POST', '/pkfare/price', { offerId: search.json.data[0].id });
    assert.equal(status, 404);
  });

  it('records provider calls with secrets masked', async () => {
    const pk = await call('POST', '/pkfare/search', oneWay);
    assert.equal(pk.status, 200);
    assert.equal(pk.json.data.length, 3);
    assert.equal(pk.json.calls[0].url, 'https://api.pkfare.com/json/shoppingV10');
    assert.deepEqual(pk.json.calls[0].requestBody.authentication, { partnerId: 'PARTNER', sign: '***' });

    const am = await call('POST', '/amadeus/search', oneWay);
    assert.equal(am.status, 200);
    assert.equal(am.json.calls[0].requestBody.client_secret, '***');
    assert.equal(am.json.calls[0].responseBody.access_token, '***');
    assert.equal(am.json.calls[1].requestHeaders.Authorization, '***');

    const everything = JSON.stringify([pk.json, am.json]);
    for (const secret of ['PARTNER-KEY', legacySign('PARTNER', 'PARTNER-KEY'), 'CLIENT-SECRET', 'secret-token']) {
      assert.ok(!everything.includes(secret), `${secret} leaked`);
    }
  });

  it('returns fare rules for a priced offer', async () => {
    const search = await call('POST', '/mock/search', oneWay);
    const unpriced = await call('POST', '/mock/fare-rules', { offerId: search.json.data[1].id });
    assert.equal(unpriced.status, 400);
    assert.match(unpriced.json.error.message, /Price the offer first .* ask for fare rules/);

    const priced = await call('POST', '/mock/price', { offerId: search.json.data[1].id });
    const rules = await call('POST', '/mock/fare-rules', { offerId: priced.json.data.id });
    assert.equal(rules.status, 200);
    assert.deepEqual(rules.json.data.penalties[0], { type: 'REFUND', noShow: false, allowed: false, when: 'Before departure' });
    assert.match(rules.json.data.texts[0].text, /^PE.PENALTIES/);
    assert.equal(rules.json.calls[0].url, 'mock://fare-rules');
  });

  it('books with bags and seats chosen from the extras', async () => {
    const search = await call('POST', '/mock/search', { ...oneWay, passengers: { adults: 2, children: 0, infants: 1 } });
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[0].id });
    const offerId = priced.json.data.id;
    const [adult, infant] = passengers;
    const second = { ...adult, firstName: 'Emily', gender: 'F' };

    // Extras must be loaded before they can be booked.
    const early = await call('POST', '/mock/bookings', {
      offerId,
      passengers: [{ ...adult, ancillaryIds: ['bag-1-20'] }, second, infant],
      contact,
    });
    assert.equal(early.status, 400);
    assert.match(early.json.error.message, /load the extras for this offer first/);

    const extras = await call('POST', '/mock/ancillaries', { offerId });
    assert.equal(extras.status, 200);
    const bags = extras.json.data.filter((o: any) => o.type === 'BAG');
    const seats = extras.json.data.filter((o: any) => o.type === 'SEAT');
    assert.equal(bags.length, 2);
    assert.equal(seats.length, 24);
    assert.deepEqual(seats.find((o: any) => o.id === 'seat-1-10C').seat.available, false);

    const invalid = await call('POST', '/mock/bookings', {
      offerId,
      passengers: [
        { ...adult, ancillaryIds: ['bag-1-20', 'bag-1-30', 'seat-1-10C', 'nope'] },
        { ...second, ancillaryIds: ['seat-1-10A'] },
        { ...infant, ancillaryIds: ['seat-1-10B'] },
      ],
      contact,
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.json.error.details, [
      'passengers[0]: choose at most one bag option per journey',
      'passengers[0]: seat 10C is taken',
      'passengers[0].ancillaryIds: unknown option "nope"',
      'passengers[2]: infants cannot have bags or seats',
    ]);

    const sameSeat = await call('POST', '/mock/bookings', {
      offerId,
      passengers: [{ ...adult, ancillaryIds: ['seat-1-10A'] }, { ...second, ancillaryIds: ['seat-1-10A'] }, infant],
      contact,
    });
    assert.deepEqual(sameSeat.json.error.details, ['seat 10A is chosen for more than one passenger']);

    const booked = await call('POST', '/mock/bookings', {
      offerId,
      passengers: [{ ...adult, ancillaryIds: ['bag-1-20', 'seat-1-10A'] }, { ...second, ancillaryIds: ['seat-1-10B'] }, infant],
      contact,
    });
    assert.equal(booked.status, 200);
    assert.deepEqual(
      booked.json.data.ancillaries.map((a: any) => [a.passenger, a.type, a.description, a.price.amount]),
      [
        ['James Walker', 'BAG', 'Checked bag 20KG', 30],
        ['James Walker', 'SEAT', 'Seat 10A (window)', 12],
        ['Emily Walker', 'SEAT', 'Seat 10B (middle)', 8],
      ],
    );
  });

  /** A held booking with one adult; ticketed unless asked not to. */
  async function mockBooking(ticketed = true) {
    const search = await call('POST', '/mock/search', { ...oneWay, passengers: { adults: 1 } });
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[1].id });
    const booked = await call('POST', '/mock/bookings', {
      offerId: priced.json.data.id,
      passengers: [{ ...passengers[0], document: undefined }],
      contact,
    });
    const id = booked.json.data.id;
    if (ticketed) await call('POST', `/mock/bookings/${id}/ticket`);
    return { id, total: booked.json.data.price.total };
  }

  it('voids a ticketed booking', async () => {
    const held = await mockBooking(false);
    const early = await call('POST', `/mock/bookings/${held.id}/void`);
    assert.equal(early.status, 502);
    assert.equal(early.json.error.code, 'NOT_TICKETED');

    const { id } = await mockBooking();
    const voided = await call('POST', `/mock/bookings/${id}/void`);
    assert.equal(voided.status, 200);
    assert.equal(voided.json.data.type, 'VOID');
    assert.match(voided.json.data.orderId, /^VOID\d{8}$/);

    const read = await call('GET', `/mock/bookings/${id}`);
    assert.equal(read.json.data.status, 'cancelled');
    assert.deepEqual(
      read.json.data.afterSales.map((o: any) => [o.type, o.id, o.status]),
      [['VOID', voided.json.data.orderId, 'VOIDED']],
    );
  });

  it('quotes a refund, checks the quote again, then requests the refund', async () => {
    const { id, total } = await mockBooking();

    const first = await call('POST', `/mock/bookings/${id}/refund-quote`);
    assert.equal(first.status, 200);
    assert.equal(first.json.data.ready, false);
    const { quoteId } = first.json.data;

    const badQuote = await call('POST', `/mock/bookings/${id}/refund-quote`, { quoteId: 42 });
    assert.equal(badQuote.status, 400);

    const quote = await call('POST', `/mock/bookings/${id}/refund-quote`, { quoteId });
    assert.equal(quote.json.data.ready, true);
    assert.deepEqual(quote.json.data.refundAmount, { amount: total - 100, currency: 'USD' });
    assert.deepEqual(quote.json.data.nonRefundable, { amount: 100, currency: 'USD' });

    const refund = await call('POST', `/mock/bookings/${id}/refund`, { quoteId });
    assert.equal(refund.status, 200);
    assert.deepEqual([refund.json.data.type, refund.json.data.status], ['REFUND', 'UNDER_REVIEW']);

    const read = await call('GET', `/mock/bookings/${id}`);
    assert.deepEqual(
      read.json.data.afterSales.map((o: any) => [o.type, o.status]),
      [['REFUND', 'UNDER_REVIEW']],
    );
    const again = await call('POST', `/mock/bookings/${id}/refund`);
    assert.equal(again.json.error.code, 'NOT_TICKETED');
  });

  it('answers 501 for void and refund where the provider has no such API', async () => {
    for (const path of ['void', 'refund-quote', 'refund']) {
      const res = await call('POST', `/amadeus/bookings/ABC123/${path}`);
      assert.equal(res.status, 501, path);
      assert.equal(res.json.error.code, 'NOT_SUPPORTED');
    }
  });

  it('answers 501 for a provider without fare rules', async () => {
    const mock = new MockProvider();
    const noRules: BookingProvider = {
      name: 'mock',
      search: mock.search.bind(mock),
      price: mock.price.bind(mock),
      book: mock.book.bind(mock),
      issueTicket: mock.issueTicket.bind(mock),
      getBooking: mock.getBooking.bind(mock),
      cancel: mock.cancel.bind(mock),
    };
    const local = createApp([{ name: 'mock', label: 'Mock', provider: noRules, missing: [] }]).listen(0);
    await new Promise((resolve) => local.once('listening', resolve));
    try {
      const res = await fetch(`http://localhost:${(local.address() as AddressInfo).port}/api/mock/fare-rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 'anything' }),
      });
      assert.equal(res.status, 501);
      assert.equal(((await res.json()) as any).error.code, 'NOT_SUPPORTED');
    } finally {
      local.close();
    }
  });

  it('says which variables to set for a provider that is not configured', async () => {
    const app = createApp(createProviders({}, providerFetch.fetch));
    const local = app.listen(0);
    await new Promise((resolve) => local.once('listening', resolve));
    try {
      const port = (local.address() as AddressInfo).port;
      const res = await fetch(`http://localhost:${port}/api/amadeus/search`, { method: 'POST' });
      const json = (await res.json()) as any;
      assert.equal(res.status, 400);
      assert.equal(json.error.code, 'PROVIDER_NOT_CONFIGURED');
      assert.equal(json.error.provider, 'amadeus');
      assert.deepEqual(json.error.details.missing, ['AMADEUS_CLIENT_ID', 'AMADEUS_CLIENT_SECRET']);
    } finally {
      local.close();
    }
  });
});
