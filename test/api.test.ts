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
  ['/v1/shopping/flight-offers/pricing', () => ({ body: fixture('amadeus/pricing.json') })],
  ['/v1/booking/flight-orders', () => ({ body: fixture('amadeus/create-order.json') })],
  ['/json/uploadAttachmentFile', () => ({ body: fixture('pkfare/upload.json') })],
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

async function upload(path: string, bytes: Buffer<ArrayBuffer>, contentType = 'application/octet-stream') {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': contentType }, body: bytes });
  return { status: res.status, json: (await res.json()) as any };
}

async function download(path: string) {
  const res = await fetch(`${base}${path}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, bytes, text: bytes.toString('utf8') };
}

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

  // After the masking test, which needs the first Amadeus call (the token request).
  it('needs a contact address to book with Amadeus, and sends it on the order contact', async () => {
    const search = await call('POST', '/amadeus/search', { ...oneWay, passengers: { adults: 1, children: 1, infants: 0 } });
    const priced = await call('POST', '/amadeus/price', { offerId: search.json.data[0].id });
    assert.equal(priced.status, 200);
    assert.deepEqual(priced.json.data.passengers, { adults: 1, children: 1, infants: 0 });
    const travellers = [passengers[0], { ...passengers[1], type: 'CHD', firstName: 'Emma', gender: 'F', dateOfBirth: '2018-05-01' }];
    const book = (extra: object) => call('POST', '/amadeus/bookings', { offerId: priced.json.data.id, passengers: travellers, contact: { ...contact, ...extra } });
    const orders = () => providerFetch.requests.filter((r) => r.path === '/v1/booking/flight-orders');
    const ordersBefore = orders().length;

    const missing = await book({});
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.json.error.details, ['contact.address is required for amadeus: street (lines), cityName and countryCode']);
    const partial = await book({ address: { lines: [' '], cityName: 'Singapore', countryCode: 'Singapore' } });
    assert.deepEqual(partial.json.error.details, [
      'contact.address.lines must start with the street address',
      'contact.address.countryCode must be a 2-letter country code',
    ]);
    assert.equal(orders().length, ordersBefore, 'Amadeus is not called without a complete address');

    const booked = await book({ address: { lines: ['1 Raffles Place', ''], cityName: 'Singapore', postalCode: '048616', countryCode: 'sg' } });
    assert.equal(booked.status, 200);
    assert.deepEqual(orders().at(-1)!.body.data.contacts[0].address, {
      lines: ['1 Raffles Place'],
      cityName: 'Singapore',
      postalCode: '048616',
      countryCode: 'SG',
    });
  });

  it('books without an address where the provider does not need one', async () => {
    const search = await call('POST', '/mock/search', oneWay);
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[0].id });
    const booked = await call('POST', '/mock/bookings', { offerId: priced.json.data.id, passengers, contact });
    assert.equal(booked.status, 200);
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

  /** A booking on the mock's one-stop offer (2 segments); ticketed unless asked not to. */
  async function mockBooking(ticketed = true, adults = 1) {
    const search = await call('POST', '/mock/search', { ...oneWay, passengers: { adults } });
    const priced = await call('POST', '/mock/price', { offerId: search.json.data[1].id });
    const people = [{ ...passengers[0], document: undefined }, { ...passengers[0], firstName: 'Emily', gender: 'F', document: undefined }];
    const booked = await call('POST', '/mock/bookings', {
      offerId: priced.json.data.id,
      passengers: people.slice(0, adults),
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

  it('checks refund and void requests', async () => {
    const { id } = await mockBooking();
    const bad = await call('POST', `/mock/bookings/${id}/refund-quote`, {
      passengers: [0],
      segments: ['a'],
      type: 'INVOLUNTARY',
      reason: 'PERSONAL',
      documentIds: [''],
      pnrCancelled: 'yes',
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.error.details, [
      'passengers must be a list of numbers starting from 1',
      'segments must be a list of numbers starting from 1',
      'a personal reason makes it a voluntary refund',
      'documentIds must be a list of document ids',
      'pnrCancelled must be true or false',
    ]);
    const noReason = await call('POST', `/mock/bookings/${id}/refund`, { type: 'INVOLUNTARY' });
    assert.match(noReason.json.error.message, /reason is required for an involuntary refund/);
    const twice = await call('POST', `/mock/bookings/${id}/void`, { passengers: [1, 1] });
    assert.deepEqual(twice.json.error.details, ['passengers lists a number twice']);
    const missing = await call('POST', `/mock/bookings/${id}/refund-quote`, { passengers: [2] });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.message, 'passenger 2 does not exist: the booking has 1');
  });

  it('refunds part of a booking, then the rest', async () => {
    const { id, total } = await mockBooking(true, 2); // 2 passengers x 2 segments

    // Passenger 1 on segment 1: a quarter of the price, less the 100 penalty
    const quote = await call('POST', `/mock/bookings/${id}/refund-quote`, { passengers: [1], segments: [1] });
    const priced = await call('POST', `/mock/bookings/${id}/refund-quote`, { quoteId: quote.json.data.quoteId });
    assert.deepEqual(priced.json.data.refundAmount, { amount: Math.max(0, total / 4 - 100), currency: 'USD' });

    const first = await call('POST', `/mock/bookings/${id}/refund`, { quoteId: quote.json.data.quoteId });
    assert.equal(first.status, 200);
    let read = await call('GET', `/mock/bookings/${id}`);
    assert.equal(read.json.data.status, 'ticketed'); // the rest can still fly
    assert.deepEqual(read.json.data.afterSales.at(-1).passengers, ['James Walker']);

    const again = await call('POST', `/mock/bookings/${id}/refund`, { passengers: [1] });
    assert.equal(again.json.error.code, 'ALREADY_DONE');
    assert.match(again.json.error.message, /Passenger 1 on segment 1 was already voided or refunded/);

    await call('POST', `/mock/bookings/${id}/refund`, { passengers: [1], segments: [2] });
    await call('POST', `/mock/bookings/${id}/refund`, { passengers: [2] });
    read = await call('GET', `/mock/bookings/${id}`);
    assert.equal(read.json.data.status, 'other'); // everything refunded
    assert.equal(read.json.data.afterSales.length, 3);
  });

  it('needs documents for an involuntary refund, and pays it back in full', async () => {
    const { id, total } = await mockBooking();
    const request = { type: 'INVOLUNTARY', reason: 'ILLNESS' };
    const quote = await call('POST', `/mock/bookings/${id}/refund-quote`, request);
    assert.equal(quote.json.data.documentsRequired, true);

    const without = await call('POST', `/mock/bookings/${id}/refund`, request);
    assert.equal(without.json.error.code, 'DOCUMENTS_REQUIRED');

    const doc = await upload('/mock/documents?name=certificate.pdf', Buffer.from('%PDF-1.4'));
    assert.equal(doc.status, 200);
    assert.match(doc.json.data.id, /^DOC\d{8}$/);
    assert.equal(doc.json.calls[0].requestBody.type, 'application/pdf');

    const refund = await call('POST', `/mock/bookings/${id}/refund`, { ...request, documentIds: [doc.json.data.id] });
    assert.equal(refund.status, 200);
    assert.deepEqual(refund.json.data.refundAmount, { amount: total, currency: 'USD' }); // no penalty
  });

  it('voids some passengers and keeps the booking for the others', async () => {
    const { id } = await mockBooking(true, 2);
    const voided = await call('POST', `/mock/bookings/${id}/void`, { passengers: [2] });
    assert.equal(voided.status, 200);
    const read = await call('GET', `/mock/bookings/${id}`);
    assert.equal(read.json.data.status, 'ticketed');
    assert.deepEqual(
      read.json.data.passengers.map((p: any) => [p.firstName, p.ticketNumbers.length]),
      [
        ['James', 1],
        ['Emily', 0],
      ],
    );
    assert.deepEqual(read.json.data.afterSales[0].passengers, ['Emily Walker']);
  });

  it('checks document uploads', async () => {
    const noName = await upload('/mock/documents', Buffer.from('x'));
    assert.match(noName.json.error.message, /name is required/);
    const json = await upload('/mock/documents?name=a.pdf', Buffer.from('{}'), 'application/json');
    assert.match(json.json.error.message, /Content-Type: application\/octet-stream/);
    const badType = await upload('/mock/documents?name=a.pdf&type=text/plain%0D%0AX-Evil:%201', Buffer.from('x'));
    assert.match(badType.json.error.message, /type must be a MIME type/);
    const tooBig = await upload('/mock/documents?name=a.pdf', Buffer.alloc(5 * 1024 * 1024 + 1));
    assert.equal(tooBig.status, 413);
    const amadeus = await upload('/amadeus/documents?name=a.pdf', Buffer.from('x'));
    assert.equal(amadeus.status, 501);
  });

  it('masks the PKFare sign in an upload and does not log the file bytes', async () => {
    const res = await upload('/pkfare/documents?name=passport.png', Buffer.from('PNG-BYTES'));
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.calls[0].requestBody, {
      param: { authentication: { partnerId: 'PARTNER', sign: '***' } },
      file: 'passport.png (image/png, 9 bytes)',
    });
  });

  it('follows an involuntary refund to a voucher, and downloads it', async () => {
    const { id } = await mockBooking();
    const doc = await upload('/mock/documents?name=certificate.pdf', Buffer.from('%PDF-1.4'));
    const refund = await call('POST', `/mock/bookings/${id}/refund`, {
      type: 'INVOLUNTARY',
      reason: 'SCHEDULE_CHANGE',
      documentIds: [doc.json.data.id],
    });
    const orderId = refund.json.data.orderId;

    const statuses = [];
    let status: any;
    for (let i = 0; i < 4; i++) {
      status = (await call('GET', `/mock/after-sales/${orderId}`)).json.data;
      statuses.push(status.status);
    }
    assert.deepEqual(statuses, ['REFD_PRC', 'REFD_TO_BE_REIM', 'REFD_REIMED', 'REFD_REIMED']);
    assert.deepEqual(status.reimbursement, {
      status: 'Reimbursed',
      method: 'Voucher',
      amount: refund.json.data.refundAmount,
      reference: `VOUCHER-${orderId}`,
    });
    const [voucher] = status.vouchers;
    assert.deepEqual(voucher.usableFor, ['tickets', 'changes']);
    assert.equal(voucher.passenger, 'James Walker');

    // Refreshing the booking shows the new status too.
    const read = await call('GET', `/mock/bookings/${id}`);
    assert.equal(read.json.data.afterSales[0].status, 'REFD_REIMED');

    const file = await download(`/mock/documents/${voucher.fileId}`);
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type')!, /^text\/plain/);
    assert.match(file.headers.get('content-disposition')!, new RegExp(`^attachment; filename="?voucher-${voucher.number}\\.txt"?$`));
    assert.match(file.text, new RegExp(`Voucher number: ${voucher.number}`));
    const calls = JSON.parse(Buffer.from(file.headers.get('x-provider-calls')!, 'base64').toString('utf8'));
    assert.equal(calls[0].url, 'mock://download');
  });

  it('follows a void to a refund to the prepaid account', async () => {
    const { id } = await mockBooking();
    const voided = await call('POST', `/mock/bookings/${id}/void`);
    let status: any;
    for (let i = 0; i < 2; i++) status = (await call('GET', `/mock/after-sales/${voided.json.data.orderId}`)).json.data;
    assert.deepEqual([status.type, status.status, status.reimbursement.method], ['VOID', 'VOID_REIMED', 'Prepay']);
    assert.equal(status.vouchers, undefined);
  });

  it('downloads an uploaded document back', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const doc = await upload('/mock/documents?name=passport.png', bytes);
    const file = await download(`/mock/documents/${doc.json.data.id}`);
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.deepEqual(file.bytes, bytes);
  });

  it('answers unknown orders and files with a JSON error', async () => {
    const order = await call('GET', '/mock/after-sales/REFUND00000000');
    assert.deepEqual([order.status, order.json.error.code], [502, 'NOT_FOUND']);
    const file = await download('/mock/documents/nope');
    assert.equal(file.status, 502);
    assert.match(file.headers.get('content-type')!, /json/);
    assert.equal(JSON.parse(file.text).error.code, 'NOT_FOUND');
    for (const path of ['/amadeus/after-sales/1', '/amadeus/documents/1']) {
      assert.equal((await download(path)).status, 501, path);
    }
  });

  it('lists the bookings made or opened through the app, with their last known status', async () => {
    const { id: ticketed } = await mockBooking();
    const { id: cancelled } = await mockBooking(false);
    await call('DELETE', `/mock/bookings/${cancelled}`);

    const list = await call('GET', '/mock/bookings');
    assert.equal(list.status, 200);
    const rows = new Map(list.json.data.map((r: any) => [r.bookingId, r]));
    const row: any = rows.get(ticketed);
    assert.equal(row.status, 'ticketed');
    assert.equal(row.passengers, 'James Walker');
    assert.equal(row.route, 'SIN→BKK');
    assert.equal((rows.get(cancelled) as any).status, 'cancelled');
    // latest first
    assert.equal(list.json.data[0].bookingId, cancelled);

    const unknown = await call('GET', '/nope/bookings');
    assert.equal(unknown.status, 404);
  });

  it('checks office queue queries, and answers 501 where there are no queues', async () => {
    const bad = await call('GET', '/amadeus/queues/abc?officeId=NCE-1&max=999&category=x');
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.error.details, [
      'the queue must be a queue number, e.g. 50',
      'officeId must be letters and digits, e.g. NCE1A0950',
      'category must be a whole number from 0 to 255',
      'max must be a whole number from 1 to 250',
    ]);
    const mock = await call('GET', '/mock/queues/50');
    assert.equal(mock.status, 501);
  });

  it('checks the price of a held booking, and pays tickets from the wallet', async () => {
    const before = (await call('GET', '/mock/wallet')).json.data.wallets[0].available;
    const { id, total } = await mockBooking(false);
    const check = await call('POST', `/mock/bookings/${id}/price-check`);
    assert.equal(check.status, 200);
    assert.deepEqual(check.json.data.price.total, total);
    assert.match(check.json.data.validUntil, /UTC$/);

    await call('POST', `/mock/bookings/${id}/ticket`);
    const after = (await call('GET', '/mock/wallet')).json.data.wallets[0];
    assert.equal(after.available, Math.round((before - total) * 100) / 100);
    assert.equal(after.currency, 'USD');

    const ticketed = await call('POST', `/mock/bookings/${id}/price-check`);
    assert.equal(ticketed.json.error.code, 'INVALID_STATUS');
    const sandbox = await call('POST', `/mock/bookings/${id}/mark-issued`);
    assert.equal(sandbox.status, 501);
    const amadeus = await call('GET', '/amadeus/wallet');
    assert.equal(amadeus.status, 501);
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
      // The booking list needs no credentials.
      const list = await fetch(`http://localhost:${port}/api/amadeus/bookings`);
      assert.equal(list.status, 200);
      assert.deepEqual(((await list.json()) as any).data, []);
    } finally {
      local.close();
    }
  });
});
