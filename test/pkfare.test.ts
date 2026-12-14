import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ProviderError, ValidationError } from '../src/booking/errors.ts';
import type { Passenger, PricedOffer } from '../src/booking/types.ts';
import { filenameFrom, PkfareClient, readPkfareConfig, type PkfareConfig } from '../src/providers/pkfare/client.ts';
import { PkfareProvider, pkfarePenalties, type PkOfferRaw } from '../src/providers/pkfare/provider.ts';
import { canonicalQuery, legacySign, signV2, stringToSignV2 } from '../src/providers/pkfare/signature.ts';
import { fakeFetch, fixture, silenceLogs } from './helpers.ts';

silenceLogs();

const legacyConfig: PkfareConfig = {
  baseUrl: 'https://api.pkfare.com',
  auth: 'legacy',
  partnerId: 'PARTNER',
  partnerKey: 'KEY',
  timeoutMs: 5000,
};

const v2Config: PkfareConfig = {
  baseUrl: 'https://api.pkfare.com',
  auth: 'v2',
  partnerId: 'TestPartner+Id/Demo0000000000=',
  keyId: 'k_20261113_ab12cd34',
  secret: 'c2FtcGxlLXNlY3JldC1mb3ItZG9jcy1vbmx5LTAwMDA=',
  timeoutMs: 5000,
};

function providerWith(routes: Parameters<typeof fakeFetch>[0], config = legacyConfig) {
  const fake = fakeFetch(routes);
  return { provider: new PkfareProvider(new PkfareClient(config, fake.fetch)), requests: fake.requests };
}

const roundTrip = {
  legs: [
    { origin: 'BKK', destination: 'HKT', date: '2026-12-28' },
    { origin: 'HKT', destination: 'BKK', date: '2027-01-04' },
  ],
  passengers: { adults: 1, children: 0, infants: 0 },
};

describe('PKFare signature', () => {
  it('legacy sign is MD5(partnerId + partnerKey)', () => {
    assert.equal(legacySign('a', 'bc'), '900150983cd24fb0d6963f7d28e17f72'); // md5("abc")
  });

  it('matches the Signature V2 test vector from the docs', () => {
    const input = {
      secret: v2Config.secret!,
      partnerId: v2Config.partnerId,
      keyId: v2Config.keyId!,
      timestamp: '1794560400',
      requestId: '1794560400000-a1b2c3d4e5f6',
      url: 'https://api.pkfare.com/json/shoppingV10',
      body: '{"search":{"adults":1,"children":0,"infants":0,"nonstop":0,"airline":"","solutions":0,"tag":"","returnTagPrice":"Y","searchAirLegs":[{"cabinClass":"","departureDate":"2026-12-28","origin":"HKG","destination":"BKK","airline":""}]}}',
    };
    assert.equal(
      stringToSignV2(input),
      [
        'PK2-HMAC-SHA256',
        '/json/shoppingV10',
        '',
        'TestPartner+Id/Demo0000000000=',
        'k_20261113_ab12cd34',
        '1794560400',
        '1794560400000-a1b2c3d4e5f6',
        'e3e7a58d0803494e1d7cd8963f3c0e0142d5c760f9afe771d80ef44aee6566bf',
      ].join('\n'),
    );
    assert.equal(signV2(input), 'Z9EwIUu0dLRhEVwZrXBLdwUpPIo9JXdQys5uYf/PO/E=');
  });

  it('builds canonical queries as in the docs table', () => {
    assert.equal(canonicalQuery(''), '');
    assert.equal(canonicalQuery('currency=CNY&language=en'), 'currency=CNY&language=en');
    assert.equal(canonicalQuery('b=2&a=1'), 'a=1&b=2');
    assert.equal(canonicalQuery('b=2&B=1'), 'B=1&b=2');
    assert.equal(canonicalQuery('name=hello%20world'), 'name=hello%20world');
    assert.equal(canonicalQuery('name=hello world'), 'name=hello%20world');
    assert.equal(canonicalQuery('c=x+y'), 'c=x%2By');
    assert.equal(canonicalQuery('a=Z&a=hello'), 'a=Z&a=hello');
  });
});

describe('PKFare config', () => {
  it('lists the variables still missing for the chosen auth mode', () => {
    assert.deepEqual(readPkfareConfig({}).missing, ['PKFARE_PARTNER_ID', 'PKFARE_PARTNER_KEY']);
    assert.deepEqual(readPkfareConfig({ PKFARE_AUTH: 'v2', PKFARE_PARTNER_ID: 'x' }).missing, ['PKFARE_KEY_ID', 'PKFARE_SECRET']);
    assert.equal(readPkfareConfig({ PKFARE_PARTNER_ID: 'x', PKFARE_PARTNER_KEY: 'y' }).config?.baseUrl, 'https://api.pkfare.com');
  });
});

describe('PKFare client', () => {
  it('legacy auth puts partnerId and sign in the body, under the field name the endpoint uses', async () => {
    const { provider, requests } = providerWith([['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })]]);
    await provider.search(roundTrip);
    assert.deepEqual(requests[0].body.authentication, { partnerId: 'PARTNER', sign: legacySign('PARTNER', 'KEY') });
    assert.equal(requests[0].headers['X-PK-Signature'], undefined);
  });

  it('Signature V2 sends X-PK-* headers that sign the exact body, with no authentication object', async () => {
    const { provider, requests } = providerWith([['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })]], v2Config);
    await provider.search(roundTrip);
    const req = requests[0];
    assert.equal(req.body.authentication, undefined);
    assert.equal(req.headers['X-PK-Auth-Version'], '2');
    assert.equal(req.headers['X-PK-Partner-Id'], v2Config.partnerId);
    assert.match(req.headers['X-PK-Timestamp'], /^\d{10}$/);
    assert.match(req.headers['X-PK-Request-Id'], /^[A-Za-z0-9-]{16,128}$/);
    const expected = signV2({
      secret: v2Config.secret!,
      partnerId: v2Config.partnerId,
      keyId: v2Config.keyId!,
      url: req.url,
      body: req.rawBody!,
      timestamp: req.headers['X-PK-Timestamp'],
      requestId: req.headers['X-PK-Request-Id'],
    });
    assert.equal(req.headers['X-PK-Signature'], expected);
  });

  it('sends lowercase "authentication" to all 18 endpoints, as the request examples do', async () => {
    // Many PKFare schemas say "Authentication", but PKFare answers that with P006 (seen live on
    // PrecisePricing V12); every request example says "authentication".
    const { provider, requests } = providerWith([
      ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-roundtrip.json') })],
      ['penaltyV4', () => ({ body: fixture('pkfare/penalty-remark.json') })],
      ['ancillaryPricingV7', () => ({ body: fixture('pkfare/ancillary-pricing.json') })],
      ['preciseBooking_V8', () => ({ body: fixture('pkfare/booking.json') })],
      ['orderPricingV6', () => ({ body: fixture('pkfare/order-pricing.json') })],
      ['/json/ticketing', () => ({ body: fixture('pkfare/ticketing.json') })],
      ['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-infant.json') })],
      ['/json/cancel', () => ({ body: fixture('pkfare/cancel.json') })],
      ['/json/voiding/v2', () => ({ body: fixture('pkfare/void.json') })],
      ['/json/refundPricing/generate', () => ({ body: fixture('pkfare/refund-pricing.json') })],
      ['/json/refundPricing/check', () => ({ body: fixture('pkfare/refund-pricing-check.json') })],
      ['/json/refund-api/refundRequest', () => ({ body: fixture('pkfare/refund-request.json') })],
      ['/json/refund-api/checkRefund', () => ({ body: fixture('pkfare/check-refund.json') })],
      ['/json/refundReimburse/check', () => ({ body: fixture('pkfare/check-reimbursed.json') })],
      ['/json/downloadAttachmentFile', () => ({ bytes: new Uint8Array([1]), headers: { 'content-type': 'application/pdf' } })],
      ['/json/walletBalance', () => ({ body: fixture('pkfare/wallet-main.json') })],
      ['/json/buyer/fake/modifyOrder', () => ({ body: fixture('pkfare/modify-order.json') })],
    ]);
    const [offer] = await provider.search(roundTrip);
    const priced = await provider.price(offer);
    await provider.getFareRules(priced);
    await provider.getAncillaries(priced);
    await provider.book({
      offer: priced,
      passengers: [
        { type: 'ADT', firstName: 'Mary', lastName: 'Jones', gender: 'F', dateOfBirth: '1993-06-22', nationality: 'PH' },
        { type: 'CHD', firstName: 'Ann', lastName: 'Jones', gender: 'F', dateOfBirth: '2018-06-22', nationality: 'PH' },
      ],
      contact: { firstName: 'Mary', lastName: 'Jones', email: 'mary@example.com', phoneCountryCode: '63', phone: '9171234567' },
    });
    await provider.issueTicket('1');
    await provider.cancel('1');
    await provider.voidTicket('1');
    await provider.quoteRefund('1');
    await provider.quoteRefund('1', { quoteId: 'q' });
    await provider.refund('1');
    await provider.getAfterSalesStatus('1');
    await provider.downloadDocument('f');
    await provider.checkPrice('1');
    await provider.getWalletBalance();
    await provider.markIssuedForTesting('1');

    // The exact paths: PKFare's are case-sensitive, and the V14 spec has orderDetail/V14 where only v14 works.
    assert.deepEqual([...new Set(requests.map((r) => r.path))].sort(), [
      '/json/ancillaryPricingV7',
      '/json/buyer/fake/modifyOrder',
      '/json/cancel',
      '/json/downloadAttachmentFile',
      '/json/orderDetail/v14',
      '/json/orderPricingV6',
      '/json/penaltyV4',
      '/json/preciseBooking_V8',
      '/json/precisePricing_V12',
      '/json/refund-api/checkRefund',
      '/json/refund-api/refundRequest',
      '/json/refundPricing/check',
      '/json/refundPricing/generate',
      '/json/refundReimburse/check',
      '/json/shoppingV10',
      '/json/ticketing',
      '/json/voiding/v2',
      '/json/walletBalance',
    ]);
    for (const req of requests) {
      assert.deepEqual(Object.keys(req.body.authentication ?? {}), ['partnerId', 'sign'], req.path);
      assert.equal(req.body.Authentication, undefined, req.path);
    }
  });

  it('turns an errorCode other than "0" into a ProviderError', async () => {
    const { provider } = providerWith([['shoppingV10', () => ({ body: fixture('pkfare/shopping-error-b013.json') })]]);
    await assert.rejects(provider.search(roundTrip), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, 'B013');
      assert.equal(err.status, 502);
      return true;
    });
  });

  it('adds advice for "PNR not ready" errors', async () => {
    const { provider } = providerWith([
      ['orderPricingV6', () => ({ body: { errorCode: 'B103', errorMsg: 'No airline PNR existed, please try again.', data: null } })],
    ]);
    await assert.rejects(provider.issueTicket('123'), /about 2 minutes/);
  });
});

describe('PKFare booking flow', () => {
  it('search maps solutions, flights and segments to offers', async () => {
    const shopping = fixture('pkfare/shopping-roundtrip.json');
    const { provider, requests } = providerWith([['shoppingV10', () => ({ body: shopping })]]);
    const offers = await provider.search({ ...roundTrip, cabin: 'BUSINESS', nonStop: true });

    const sent = requests[0].body.search;
    assert.equal(sent.nonstop, 1);
    assert.equal(sent.adults, 1);
    assert.deepEqual(sent.searchAirLegs[1], { cabinClass: 'Business', origin: 'HKT', destination: 'BKK', departureDate: '2027-01-04' });

    assert.equal(offers.length, 3);
    const offer = offers[0];
    const solution = shopping.data.solutions[0];
    assert.equal(offer.provider, 'pkfare');
    assert.equal(offer.itineraries.length, 2);
    assert.deepEqual(offer.price, {
      total: Math.round((solution.adtFare + solution.adtTax) * 100) / 100,
      base: solution.adtFare,
      taxes: solution.adtTax,
      currency: 'USD',
    });
    assert.equal(offer.validatingCarrier, solution.platingCarrier);

    const flight = shopping.data.flights.find((f: any) => f.flightId === solution.journeys.journey_0[0]);
    const segment = shopping.data.segments.find((s: any) => s.segmentId === flight.segmengtIds[0]);
    assert.deepEqual(offer.itineraries[0].segments[0], {
      carrier: segment.airline,
      flightNumber: segment.flightNum,
      origin: segment.departure,
      destination: segment.arrival,
      departure: `${segment.strDepartureDate}T${segment.strDepartureTime}`,
      arrival: `${segment.strArrivalDate}T${segment.strArrivalTime}`,
      cabin: segment.cabinClass,
      bookingClass: segment.bookingCode,
      operatingCarrier: segment.opFltAirline || undefined,
      aircraft: segment.equipment,
      durationMinutes: segment.flightTime,
    });
    // raw keeps only this solution's own flights and segments
    assert.equal((offer.raw as PkOfferRaw).flights.length, 2);
  });

  it('price sends the journeys with booking codes and returns a priced offer', async () => {
    const { provider, requests } = providerWith([
      ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-roundtrip.json') })],
    ]);
    const [offer] = await provider.search(roundTrip);
    const priced = await provider.price(offer);

    const sent = requests[1].body;
    assert.ok(sent.authentication && !sent.Authentication, 'lowercase "authentication", as in the examples');
    const raw = offer.raw as PkOfferRaw;
    assert.equal(sent.pricing.solutionId, raw.solution.solutionId);
    assert.equal(sent.pricing.solutionKey, raw.solution.solutionKey);
    assert.equal(sent.pricing.adults, 1);
    const firstSegment = offer.itineraries[0].segments[0];
    assert.deepEqual(sent.pricing.journeys.journey_0[0], {
      airline: firstSegment.carrier,
      flightNum: firstSegment.flightNumber,
      arrival: firstSegment.destination,
      arrivalDate: firstSegment.arrival.slice(0, 10),
      arrivalTime: firstSegment.arrival.slice(11),
      departure: firstSegment.origin,
      departureDate: firstSegment.departure.slice(0, 10),
      departureTime: firstSegment.departure.slice(11),
      bookingCode: firstSegment.bookingClass,
    });
    assert.equal(sent.pricing.journeys.journey_1.length, offer.itineraries[1].segments.length);

    assert.equal(priced.priced, true);
    assert.equal(priced.documentRequired, false); // bookingWithoutCard = 1 in the example
    assert.equal(priced.itineraries.length, 2);
    assert.ok(priced.price.total > 0);
  });

  it('book numbers passengers, pairs the infant with the first adult and sends the priced fares', async () => {
    const pricingFixture = fixture('pkfare/pricing-roundtrip.json');
    const { provider, requests } = providerWith([
      ['precisePricing_V12', () => ({ body: pricingFixture })],
      ['preciseBooking_V8', () => ({ body: fixture('pkfare/booking.json') })],
    ]);
    const search = await providerWith([['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })]]).provider.search(
      roundTrip,
    );
    const priced = await provider.price(search[0]);
    const pricedWithInfant: PricedOffer = { ...priced, passengers: { adults: 1, children: 0, infants: 1 } };
    const passengers: Passenger[] = [
      { type: 'INF', firstName: 'Lucas', lastName: 'Walker', gender: 'M', dateOfBirth: '2026-01-01', nationality: 'SG' },
      {
        type: 'ADT',
        firstName: 'James',
        lastName: 'Walker',
        gender: 'M',
        dateOfBirth: '1990-01-01',
        nationality: 'SG',
        document: { number: 'E1234567', expiryDate: '2031-01-01', issuingCountry: 'SG' },
      },
    ];
    const booking = await provider.book({
      offer: pricedWithInfant,
      passengers,
      contact: { firstName: 'James', lastName: 'Walker', email: 'james@example.com', phoneCountryCode: '65', phone: '91234567' },
    });

    const sent = requests[1].body.booking;
    assert.deepEqual(sent.passengers, [
      {
        passengerIndex: 1,
        birthday: '1990-01-01',
        firstName: 'James',
        lastName: 'Walker',
        nationality: 'SG',
        psgType: 'ADT',
        sex: 'M',
        cardType: 'P',
        cardNum: 'E1234567',
        cardExpiredDate: '2031-01-01',
      },
      {
        passengerIndex: 2,
        birthday: '2026-01-01',
        firstName: 'Lucas',
        lastName: 'Walker',
        nationality: 'SG',
        psgType: 'INF',
        sex: 'M',
        associatedPassengerIndex: 1,
      },
    ]);
    assert.deepEqual(sent.contact, { name: 'JamesWalker', email: 'james@example.com', telCode: '65', mobile: '91234567' });
    const pricedSolution = pricingFixture.data.solution;
    assert.equal(sent.solution.solutionId, pricedSolution.solutionId);
    assert.equal(sent.solution.adtFare, pricedSolution.adtFare);
    assert.deepEqual(sent.solution.multiTags, {});
    assert.ok(sent.solution.journeys.journey_0.length > 0);

    assert.equal(booking.id, '917132752968703001');
    assert.equal(booking.pnr, 'WC7JP4');
    assert.equal(booking.status, 'booked');
    assert.equal(booking.passengers.length, 2);
  });

  it('book sends a contact address as one line, with the postcode on its own', async () => {
    const { provider, requests } = providerWith([
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-roundtrip.json') })],
      ['preciseBooking_V8', () => ({ body: fixture('pkfare/booking.json') })],
    ]);
    const search = await providerWith([['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })]]).provider.search(
      roundTrip,
    );
    const priced = await provider.price(search[0]);
    await provider.book({
      offer: { ...priced, passengers: { adults: 1, children: 0, infants: 0 } },
      passengers: [{ type: 'ADT', firstName: 'James', lastName: 'Walker', gender: 'M', dateOfBirth: '1990-01-01', nationality: 'SG' }],
      contact: {
        firstName: 'James',
        lastName: 'Walker',
        email: 'james@example.com',
        phoneCountryCode: '65',
        phone: '91234567',
        address: { lines: ['1 Raffles Place', '#20-01'], cityName: 'Singapore', postalCode: '048616', countryCode: 'SG' },
      },
    });
    assert.deepEqual(requests[1].body.booking.contact, {
      name: 'JamesWalker',
      email: 'james@example.com',
      telCode: '65',
      mobile: '91234567',
      address: '1 Raffles Place, #20-01, Singapore, SG',
      postcode: '048616',
    });
  });

  it('issueTicket runs OrderPricing, then Ticketing with the PNR, then reads the order', async () => {
    const { provider, requests } = providerWith([
      ['orderPricingV6', () => ({ body: fixture('pkfare/order-pricing.json') })],
      ['/json/ticketing', () => ({ body: fixture('pkfare/ticketing.json') })],
      ['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail.json') })],
    ]);
    const booking = await provider.issueTicket('9169953203701');

    assert.deepEqual(
      requests.map((r) => r.path),
      ['/json/orderPricingV6', '/json/ticketing', '/json/orderDetail/v14'],
    );
    assert.deepEqual(requests[0].body.orderPricing, { orderNum: '9169953203701' });
    assert.deepEqual(requests[1].body.ticketing, { orderNum: '9169953203701', PNR: 'A8GS1Q' });
    assert.ok(requests[1].body.authentication, 'Ticketing uses lowercase "authentication"');
    assert.equal(booking.status, 'ticketing'); // ISS_PRC in the example
    assert.ok((booking.raw as any).ticketing.payAmount);
  });

  it('getBooking reads originOrder (V14) and maps status, passengers and journeys', async () => {
    const { provider, requests } = providerWith([['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail.json') })]]);
    const booking = await provider.getBooking('917863582953977101');

    assert.deepEqual(requests[0].body.data, {
      orderNum: '917863582953977101',
      includeFields: 'passengers,journeys,solutions,ancillary',
      includeOrderTypes: ['O', 'C', 'R', 'V'],
    });
    assert.equal(booking.id, '917863582953977101');
    assert.equal(booking.status, 'ticketing');
    assert.equal(booking.providerStatus, 'ISS_PRC');
    assert.equal(booking.pnr, 'QDDS5X');
    assert.equal(booking.airlinePnr, undefined);
    assert.deepEqual(booking.passengers, [{ type: 'ADT', firstName: 'Isaias', lastName: 'Bode', ticketNumbers: [] }]);
    assert.equal(booking.itineraries.length, 2);
    assert.equal(booking.itineraries[0].segments[0].departure, '2027-07-05T22:00');
    assert.deepEqual(booking.price, { total: 6410.66, base: 3998, taxes: 2412.66, currency: 'CNY' });
    assert.equal(booking.ticketingDeadline, '2026-08-10 12:38:00');
  });

  it('getBooking copes with missing or oddly typed fields in a live order', async () => {
    const order = fixture('pkfare/order-detail.json');
    const o = order.data.originOrder;
    o.passengers[0].ticketNum = 6476781; // a number, not text
    o.journeys[0].segments = null;
    o.journeys[1].segments[0].departureTime = null;
    o.solutions = null;
    const { provider } = providerWith([['orderDetail/v14', () => ({ body: order })]]);
    const booking = await provider.getBooking('917863582953977101');
    assert.deepEqual(booking.passengers[0].ticketNumbers, ['6476781']);
    assert.deepEqual(booking.itineraries[0].segments, []);
    assert.equal(booking.itineraries[1].segments[0].departure, '2027-07-10');
    assert.equal(booking.price, undefined);
  });

  it('getBooking also reads the older flat shape, with infants and ticket numbers', async () => {
    const { provider } = providerWith([['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-infant.json') })]]);
    const booking = await provider.getBooking('916711515478196501');
    assert.equal(booking.status, 'ticketed');
    assert.deepEqual(
      booking.passengers.map((p) => [p.type, p.ticketNumbers]),
      [
        ['ADT', ['6476781']],
        ['CHD', ['6476782']],
        ['INF', ['6476783']],
      ],
    );
  });

  it('cancel calls CancelOrder with the order number', async () => {
    const { provider, requests } = providerWith([['/json/cancel', () => ({ body: fixture('pkfare/cancel.json') })]]);
    const result = await provider.cancel('917132752968703001');
    assert.deepEqual(requests[0].body.cancel, { orderNum: '917132752968703001' });
    assert.equal(result.status, 'cancelled');
  });
});

describe('PKFare fare rules', () => {
  async function pricedTimeTierOffer() {
    const { provider, requests } = providerWith([
      ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-time-tiers.json') })],
      ['penaltyV4', () => ({ body: fixture('pkfare/penalty-text.json') })],
    ]);
    const [offer] = await provider.search(roundTrip);
    return { provider, requests, priced: await provider.price({ ...offer, passengers: { adults: 1, children: 1, infants: 0 } }) };
  }

  it('sends the priced solution and journeys to Penalty V4', async () => {
    const { provider, requests, priced } = await pricedTimeTierOffer();
    await provider.getFareRules(priced);
    const sent = requests.find((r) => r.path === '/json/penaltyV4')!.body;
    const raw = priced.raw as PkOfferRaw;
    assert.ok(sent.authentication && !sent.Authentication);
    assert.equal(sent.penalty.solutionId, raw.solution.solutionId);
    assert.equal(sent.penalty.journeys.journey_0[0].flightNum, priced.itineraries[0].segments[0].flightNumber);
    assert.equal(sent.penalty.journeys.journey_1.length, priced.itineraries[1].segments.length);
  });

  it('maps time-tiered mini rules to one penalty per time window', async () => {
    const { provider, priced } = await pricedTimeTierOffer();
    const rules = await provider.getFareRules(priced);

    // 4 rules x 2 time windows; the same for both segments and both passenger types, so merged
    assert.equal(rules.penalties.length, 8);
    assert.deepEqual(rules.penalties[0], {
      type: 'REFUND',
      noShow: false,
      allowed: true,
      when: 'Before any flight is used, from 365 days before departure to 7 days before departure',
      passengerTypes: ['ADT', 'CHD'],
      segments: [1, 2],
      fee: { amount: 140, currency: 'USD' },
    });
    assert.deepEqual(rules.penalties[1], {
      type: 'REFUND',
      noShow: false,
      allowed: false,
      when: 'Before any flight is used, from 7 days before departure to departure',
      passengerTypes: ['ADT', 'CHD'],
      segments: [1, 2],
    });
    const outboundUsedChange = rules.penalties.find((p) => p.type === 'CHANGE' && p.when?.startsWith('After the outbound') && p.allowed);
    assert.ok(outboundUsedChange?.fee);

    assert.equal(rules.texts[0].title, 'Fare rules HKG-MNL');
    assert.match(rules.texts[0].text, /^RULE APPLICATION AND OTHER CONDITIONS/);
  });

  it('reads the "isPermited" spelling and drops duplicate rules', () => {
    const solution = fixture('pkfare/pricing-roundtrip.json').data.solution;
    const penalties = pkfarePenalties(solution.miniRuleMap, 'USD');
    assert.equal(penalties.length, 8); // 16 listed per segment group, 8 distinct, same for every segment and passenger
    assert.ok(penalties.every((p) => p.allowed === false));
    assert.ok(penalties.every((p) => p.segments?.join() === '1,2' && p.passengerTypes?.join() === 'ADT,CHD'));
    assert.equal(penalties.filter((p) => p.noShow).length, 4);
  });

  it('only merges rules that are really the same', () => {
    const refund = (isPermitted: number) => ({ penaltyType: 0, when: 2, isPermitted });
    const penalties = pkfarePenalties(
      {
        ADT: [
          { segmentIndex: [1], miniRules: [refund(1)] },
          { segmentIndex: [2], miniRules: [refund(0)] },
        ],
        CHD: [{ segmentIndex: [1], miniRules: [refund(1)] }],
      },
      'USD',
    );
    assert.deepEqual(
      penalties.map((p) => [p.allowed, p.passengerTypes, p.segments]),
      [
        [true, ['ADT', 'CHD'], [1]],
        [false, ['ADT'], [2]],
      ],
    );
  });

  it('passes a remark-only Penalty answer through as text', async () => {
    const { provider } = providerWith([
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-roundtrip.json') })],
      ['penaltyV4', () => ({ body: fixture('pkfare/penalty-remark.json') })],
      ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
    ]);
    const [offer] = await provider.search(roundTrip);
    const rules = await provider.getFareRules(await provider.price(offer));
    assert.deepEqual(rules.texts, [{ title: 'Fare rules 1', text: 'Refer to structured rules.' }]);
  });
});

describe('PKFare bags and seats', () => {
  /** Priced FD501 HKG-DMK / FD504 DMK-HKG, the flights the AncillaryPricing example is for. */
  async function setup(extraRoutes: Parameters<typeof fakeFetch>[0] = []) {
    const { provider, requests } = providerWith([
      ['shoppingV10', () => ({ body: fixture('pkfare/shopping-roundtrip.json') })],
      ['precisePricing_V12', () => ({ body: fixture('pkfare/pricing-roundtrip.json') })],
      ['ancillaryPricingV7', () => ({ body: fixture('pkfare/ancillary-pricing.json') })],
      ...extraRoutes,
    ]);
    const [offer] = await provider.search(roundTrip);
    const priced = await provider.price(offer);
    return { provider, requests, priced, options: await provider.getAncillaries(priced) };
  }

  it('asks AncillaryPricing for bags and seats of the priced solution', async () => {
    const { requests, priced } = await setup();
    const sent = requests.find((r) => r.path === '/json/ancillaryPricingV7')!.body;
    assert.ok(sent.authentication && !sent.Authentication);
    assert.deepEqual(sent.pricing.ancillary, [1, 2]);
    assert.equal(sent.pricing.solutionId, (priced.raw as PkOfferRaw).solution.solutionId);
    assert.deepEqual([sent.pricing.adults, sent.pricing.children, sent.pricing.infants], ['1', '1', '0']); // as priced
    assert.equal(sent.pricing.journeys.journey_1[0].flightNum, '504');
  });

  it('maps bags per journey and seats per segment', async () => {
    const { options } = await setup();
    const bags = options.filter((o) => o.type === 'BAG');
    const seats = options.filter((o) => o.type === 'SEAT');
    assert.equal(bags.length, 10); // 5 weights for each of the 2 journeys
    assert.deepEqual(bags[0], {
      id: '58ef0820cfb6dee57c3f89e6d4600be4',
      type: 'BAG',
      description: 'Checked bag 20KG',
      price: { amount: 28.3, currency: 'USD' },
      segments: [2], // FD504, the return
      raw: bags[0].raw,
    });
    assert.equal(bags[2].description, 'Checked bag 40KG (1 bag must not exceed 32 kg)');
    assert.deepEqual(bags[5].segments, [1]); // FD501, the outbound

    assert.equal(seats.length, 22);
    assert.deepEqual(seats[0].seat, { number: '1A', row: '1', column: 'A', available: true, characteristics: ['window'] });
    assert.deepEqual(seats[0].price, { amount: 14.91, currency: 'USD' });
    assert.deepEqual(seats[0].segments, [1]);
    assert.equal(seats.find((o) => o.seat?.number === '12A' && o.segments[0] === 1)?.seat?.available, false);
    assert.deepEqual(seats[11].segments, [2]);
  });

  it('sends the chosen bag and seat with the passenger in PreciseBooking', async () => {
    const { provider, requests, priced, options } = await setup([
      ['preciseBooking_V8', () => ({ body: fixture('pkfare/booking-with-baggage.json') })],
    ]);
    const bag = options.find((o) => o.type === 'BAG' && o.segments[0] === 1)!;
    const seat = options.find((o) => o.type === 'SEAT' && o.segments[0] === 1)!;
    const booking = await provider.book({
      offer: priced,
      passengers: [
        { type: 'ADT', firstName: 'Mary', lastName: 'Jones', gender: 'F', dateOfBirth: '1993-06-22', nationality: 'PH', ancillaries: [bag, seat] },
      ],
      contact: { firstName: 'Mary', lastName: 'Jones', email: 'mary@example.com', phoneCountryCode: '63', phone: '9171234567' },
    });

    const sent = requests.find((r) => r.path === '/json/preciseBooking_V8')!.body.booking.ancillary;
    const outbound = { airline: 'FD', departure: 'HKG', departureDate: '2024-12-15', departureTime: '14:40', arrival: 'DMK', arrivalDate: '2024-12-15', arrivalTime: '16:40', bookingCode: 'Z', flightNum: '501' };
    assert.deepEqual(sent, [
      {
        ancillaryPassenger: { firstName: 'Mary', lastName: 'Jones', psgType: 'ADT', sex: 'F' },
        ancillaries: {
          baggage: [
            {
              ancillaryType: 1,
              ancillaryKey: bag.id,
              payBaggageType: '1',
              baggagePiece: '-1',
              baggageWeight: '20KG',
              baggageCurrency: 'USD',
              baggagePrice: '32.99',
              ancillaryJourneys: [outbound],
            },
          ],
          seat: [
            {
              ancillaryType: '2',
              ancillaryKey: seat.id,
              seatName: '1A',
              column: 'A',
              row: '1',
              seatCurrency: 'USD',
              seatPrice: '14.910',
              characteristics: ['window'],
              ancillarySegment: outbound,
            },
          ],
        },
      },
    ]);

    // The booking example is for other flights (MU501 + MU9862) and has one bag.
    assert.equal(booking.ancillaries?.length, 1);
    const booked = booking.ancillaries![0];
    assert.deepEqual(
      [booked.passenger, booked.type, booked.description],
      ['Mary Jones', 'BAG', 'Checked bag 50KG, 1 piece (extra 1 piece baggage)'],
    );
    assert.deepEqual(booked.price, { amount: 663, currency: 'CNY' });
    assert.deepEqual([...booked.segments!].sort(), [1, 2]);
  });

  it('leaves ancillary out of PreciseBooking when none are chosen', async () => {
    const { provider, requests, priced } = await setup([['preciseBooking_V8', () => ({ body: fixture('pkfare/booking.json') })]]);
    await provider.book({
      offer: priced,
      passengers: [{ type: 'ADT', firstName: 'Mary', lastName: 'Jones', gender: 'F', dateOfBirth: '1993-06-22', nationality: 'PH' }],
      contact: { firstName: 'Mary', lastName: 'Jones', email: 'mary@example.com', phoneCountryCode: '63', phone: '9171234567' },
    });
    assert.equal(requests.find((r) => r.path === '/json/preciseBooking_V8')!.body.booking.ancillary, undefined);
  });

  it('reads booked bags and seats from OrderDetail', async () => {
    const { provider } = providerWith([['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-ancillaries.json') })]]);
    const booking = await provider.getBooking('917070354395357001');
    assert.deepEqual(booking.ancillaries, [
      { passenger: 'SHASHA XIA', type: 'BAG', description: 'Cabin bag 30KG, 1 piece', segments: [1], price: { amount: 40, currency: 'CNY' }, status: 'ISSED' },
      { passenger: 'SHASHA XIA', type: 'BAG', description: 'Checked bag 10KG, 1 piece', segments: [1], price: { amount: 20, currency: 'CNY' }, status: 'ISSED' },
      { passenger: 'SHASHA XIA', type: 'SEAT', description: 'Seat 5A (window)', segments: [1], price: { amount: 81, currency: 'CNY' }, status: 'ISSED' },
    ]);
  });
});

describe('PKFare void and refund', () => {
  // OrderDetail (older flat shape) for an issued order: 3 passengers, 2 ticketed segments.
  const detail = ['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-infant.json') })] as const;

  it('lists change, refund and void orders with the booking', async () => {
    const { provider } = providerWith([['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-after-sales.json') })]]);
    const booking = await provider.getBooking('917628263564844901');
    assert.equal(booking.status, 'ticketed');
    assert.deepEqual(booking.afterSales, [
      { type: 'CHANGE', id: '917628263564844903', status: 'CHGD', createdTime: '2025-11-11 02:13:33', passengers: ['PENG QIN'] },
      { type: 'REFUND', id: '917628263564844904', status: 'REFD_PRC', createdTime: '2025-11-11 03:42:06', passengers: ['PENG QIN'] },
    ]);
  });

  it('voids every passenger of the order', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/voiding/v2', () => ({ body: fixture('pkfare/void.json') })]]);
    const result = await provider.voidTicket('916711515478196501');
    const sent = requests.find((r) => r.path === '/json/voiding/v2')!.body;
    assert.ok(sent.authentication);
    assert.deepEqual(sent.voidRequest, {
      orderNum: '916711515478196501',
      passengers: [
        { lastName: 'PACHECO', firstName: 'SHEENA', birthday: '1993-01-14', sex: 'M' },
        { lastName: 'CLAY', firstName: 'APRIL', birthday: '2015-03-27', sex: 'M' },
        { lastName: 'CLAY', firstName: 'APRIL', birthday: '2022-11-12', sex: 'M' },
      ],
    });
    assert.deepEqual([result.type, result.orderId], ['VOID', '915634179313900302']);
  });

  it('quotes a refund of every ticket of the order', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/refundPricing/generate', () => ({ body: fixture('pkfare/refund-pricing.json') })]]);
    const quote = await provider.quoteRefund('916711515478196501');

    const sent = requests.find((r) => r.path === '/json/refundPricing/generate')!.body.data;
    assert.deepEqual({ ...sent, pnrList: undefined }, {
      allPaxOfOrder: 1,
      orderNum: '916711515478196501',
      refundType: 0,
      refundReason: '0',
      pnrList: undefined,
    });
    assert.equal(sent.pnrList.length, 2);
    assert.deepEqual(sent.pnrList[0], {
      segmentNo: 1,
      departure: 'YYC',
      arrival: 'YVR',
      flightNum: '211',
      cabinClass: 'ECONOMY',
      bookingCode: 'P',
      pnr: 'NLVX8J1',
      airPnr: '1NLVX8J',
      ticketNums: [
        // pnr and airPnr also on each ticket, as in the RefundPricing example
        { ticketNum: '6476781', lastName: 'PACHECO', firstName: 'SHEENA', cardType: 'P', cardNum: '89374924', birthday: '1993-01-14', sex: 'M', pnr: 'NLVX8J1', airPnr: '1NLVX8J' },
        { ticketNum: '6476783', lastName: 'CLAY', firstName: 'APRIL', cardType: 'P', cardNum: '793871957', birthday: '2022-11-12', sex: 'M', pnr: 'NLVX8J1', airPnr: '1NLVX8J' },
      ],
    });

    assert.deepEqual({ ...quote, raw: undefined }, {
      provider: 'pkfare',
      bookingId: '916711515478196501',
      quoteId: '17142098504554584',
      ready: true, // "refund_priced" in the example
      status: 'refund_priced',
      refundAmount: { amount: 36.08, currency: 'USD' }, // 4 x 9.02
      nonRefundable: { amount: 0, currency: 'USD' },
      refundMethod: 'Depends on payment method',
      documentsRequired: false,
      confirmBy: '2024-04-27 11:24:10',
      raw: undefined,
    });
  });

  it('checks a quote that is still being priced', async () => {
    const { provider, requests } = providerWith([['/json/refundPricing/check', () => ({ body: fixture('pkfare/refund-pricing-check.json') })]]);
    const quote = await provider.quoteRefund('917141251521581901', { quoteId: '17142189997610810' });
    assert.deepEqual(requests[0].body.data, { refundPricingId: '17142189997610810' });
    assert.equal(requests.some((r) => r.path === '/json/orderDetail/v14'), false);
    assert.deepEqual([quote.ready, quote.status, quote.refundAmount], [false, 'refund pricing', undefined]);
  });

  it('reads the status codes from the schema too', async () => {
    const priced = fixture('pkfare/refund-pricing.json');
    priced.data.refundPricingStatus = '2';
    const { provider } = providerWith([['/json/refundPricing/check', () => ({ body: priced })]]);
    const quote = await provider.quoteRefund('1', { quoteId: 'q' });
    assert.deepEqual([quote.ready, quote.status], [true, 'Priced']);
  });

  it('requests the refund with the quote', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/refund-api/refundRequest', () => ({ body: fixture('pkfare/refund-request.json') })]]);
    const result = await provider.refund('916711515478196501', { quoteId: '17142098504554584' });
    const sent = requests.find((r) => r.path === '/json/refund-api/refundRequest')!.body.data;
    assert.equal(sent.refundPricingId, '17142098504554584');
    assert.deepEqual([sent.allPaxOfOrder, sent.refundType, sent.refundReason], [1, 0, 0]);
    assert.deepEqual(sent.pnrList.map((s: any) => s.segmentNo), ['1', '1']); // strings in RefundRequest (two PNRs, same segment)
    assert.deepEqual([result.type, result.orderId, result.status], ['REFUND', '916783298501993902', 'Under review']);
  });

  it('refuses to refund an order without ticketed segments', async () => {
    const order = fixture('pkfare/order-detail-infant.json');
    order.data.pnrList = [];
    const { provider, requests } = providerWith([['orderDetail/v14', () => ({ body: order })]]);
    await assert.rejects(provider.refund('916711515478196501'), (err: unknown) => err instanceof ProviderError && err.code === 'NO_TICKETS');
    assert.equal(requests.length, 1); // nothing sent after OrderDetail
  });
});

describe('PKFare partial and involuntary refunds, documents', () => {
  // One segment (AC211 YYC-YVR); adult 1 and infant 3 on PNR NLVX8J1, child 2 on NLVX8J2.
  const detail = ['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-infant.json') })] as const;

  it('quotes an involuntary refund for some passengers, with documents', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/refundPricing/generate', () => ({ body: fixture('pkfare/refund-pricing.json') })]]);
    await provider.quoteRefund('916711515478196501', {
      passengers: [1, 3],
      type: 'INVOLUNTARY',
      reason: 'ILLNESS',
      documentIds: ['file-1'],
      pnrCancelled: true,
    });
    const sent = requests.find((r) => r.path === '/json/refundPricing/generate')!.body.data;
    assert.deepEqual({ ...sent, pnrList: undefined }, {
      allPaxOfOrder: 0, // the child is not included
      orderNum: '916711515478196501',
      refundType: 1,
      refundReason: '1',
      uploadedFileIds: ['file-1'],
      canceledReservationBeforeDeparture: 1,
      pnrList: undefined,
    });
    // Only the PNR with the chosen passengers is sent.
    assert.deepEqual(
      sent.pnrList.map((s: any) => [s.pnr, s.ticketNums.map((t: any) => t.ticketNum)]),
      [['NLVX8J1', ['6476781', '6476783']]],
    );
  });

  it('sends allPaxOfOrder 1 only when every passenger and segment is chosen', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/refundPricing/generate', () => ({ body: fixture('pkfare/refund-pricing.json') })]]);
    await provider.quoteRefund('916711515478196501', { passengers: [1, 2, 3], segments: [1] });
    const sent = requests.find((r) => r.path === '/json/refundPricing/generate')!.body.data;
    assert.deepEqual([sent.allPaxOfOrder, sent.refundType, sent.refundReason], [1, 0, '0']);
    assert.equal(sent.uploadedFileIds, undefined);
  });

  it('uses the RefundRequest names and types for documents and reason', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/refund-api/refundRequest', () => ({ body: fixture('pkfare/refund-request.json') })]]);
    await provider.refund('916711515478196501', {
      passengers: [2],
      type: 'INVOLUNTARY',
      reason: 'SCHEDULE_CHANGE',
      documentIds: ['file-1', 'file-2'],
    });
    const sent = requests.find((r) => r.path === '/json/refund-api/refundRequest')!.body.data;
    assert.deepEqual([sent.allPaxOfOrder, sent.refundType, sent.refundReason], [0, 1, 2]);
    assert.deepEqual(sent.uploadFilesIds, ['file-1', 'file-2']);
    assert.equal(sent.uploadedFileIds, undefined);
    assert.deepEqual(
      sent.pnrList.map((s: any) => [s.pnr, s.segmentNo, s.ticketNums.map((t: any) => t.firstName)]),
      [['NLVX8J2', '1', ['APRIL']]],
    );
  });

  it('refuses passengers and segments the booking does not have, before sending anything', async () => {
    const { provider, requests } = providerWith([[...detail]]);
    await assert.rejects(provider.quoteRefund('916711515478196501', { passengers: [4] }), (err: unknown) => {
      assert.ok(err instanceof ValidationError);
      assert.equal(err.message, 'passenger 4 does not exist: the booking has 3');
      return true;
    });
    await assert.rejects(provider.refund('916711515478196501', { segments: [2] }), /segment 2 does not exist: the booking has 1/);
    assert.ok(requests.every((r) => r.path === '/json/orderDetail/v14'));
  });

  it('voids only the chosen passengers', async () => {
    const { provider, requests } = providerWith([[...detail], ['/json/voiding/v2', () => ({ body: fixture('pkfare/void.json') })]]);
    await provider.voidTicket('916711515478196501', { passengers: [2] });
    const sent = requests.find((r) => r.path === '/json/voiding/v2')!.body.voidRequest;
    assert.deepEqual(sent.passengers, [{ lastName: 'CLAY', firstName: 'APRIL', birthday: '2015-03-27', sex: 'M' }]);
  });

  const file = { name: 'medical "note".pdf', type: 'application/pdf', data: new TextEncoder().encode('%PDF-1.4 test') };

  it('uploads a document as multipart/form-data with the credentials in "param"', async () => {
    const { provider, requests } = providerWith([['/json/uploadAttachmentFile', () => ({ body: fixture('pkfare/upload.json') })]]);
    const uploaded = await provider.uploadDocument(file);
    assert.deepEqual({ id: uploaded.id, name: uploaded.name }, { id: '1ee71d50b4d59ef3e1555729c11745eb', name: 'Pkfarer.jpg' });

    const req = requests[0];
    const boundary = req.headers['Content-Type'].match(/^multipart\/form-data; boundary=(.+)$/)![1];
    const sign = legacySign('PARTNER', 'KEY');
    assert.equal(
      req.rawBytes!.toString('utf8'),
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="param"',
        'Content-Type: application/json',
        '',
        `{"authentication":{"partnerId":"PARTNER","sign":"${sign}"}}`,
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="medical _note_.pdf"',
        'Content-Type: application/pdf',
        '',
        '%PDF-1.4 test',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    );
  });

  it('signs an upload with Signature V2 over UNSIGNED-PAYLOAD', async () => {
    const { provider, requests } = providerWith([['/json/uploadAttachmentFile', () => ({ body: fixture('pkfare/upload.json') })]], v2Config);
    await provider.uploadDocument(file);
    const req = requests[0];
    assert.match(req.rawBytes!.toString('utf8'), /name="param"\r\nContent-Type: application\/json\r\n\r\n\{\}\r\n/);
    const expected = signV2({
      secret: v2Config.secret!,
      partnerId: v2Config.partnerId,
      keyId: v2Config.keyId!,
      url: req.url,
      body: null,
      timestamp: req.headers['X-PK-Timestamp'],
      requestId: req.headers['X-PK-Request-Id'],
    });
    assert.equal(req.headers['X-PK-Signature'], expected);
  });
});

describe('PKFare refund follow-up', () => {
  const refundOrder = '916787120452531002';

  it('reads the refund status, the reimbursement and the voucher', async () => {
    const { provider, requests } = providerWith([
      ['/json/refund-api/checkRefund', () => ({ body: fixture('pkfare/check-refund.json') })],
      ['/json/refundReimburse/check', () => ({ body: fixture('pkfare/check-reimbursed.json') })],
    ]);
    const status = await provider.getAfterSalesStatus(refundOrder);

    assert.deepEqual(
      requests.map((r) => [r.path, r.body.data]).sort(),
      [
        ['/json/refund-api/checkRefund', { orderNum: refundOrder }],
        ['/json/refundReimburse/check', { orderNum: refundOrder }],
      ],
    );
    assert.deepEqual([status.type, status.status], ['REFUND', 'Refund, to be reimbursed']);
    assert.deepEqual(status.refundAmount, { amount: 340, currency: 'USD' });
    assert.deepEqual([status.reimbursement?.status, status.reimbursement?.method], ['Reimbursed', 'Voucher']);
    // The voucher appears in both answers: merged, with the file id only CheckRefund gives.
    assert.deepEqual(status.vouchers, [
      {
        passenger: 'TIFFANY YANGABC',
        number: '1234567890123',
        amount: { amount: 222.22, currency: 'THB' },
        validFrom: '2023-03-20',
        validUntil: '2023-03-22',
        usableFor: ['tickets'],
        fileId: 'cc20fde65a836ad3e1555729c11745eb',
      },
    ]);
    assert.equal(status.fileIds, undefined); // the voucher file is already on the voucher
  });

  it('still answers for a void order, which CheckRefund does not know', async () => {
    const { provider } = providerWith([
      ['/json/refund-api/checkRefund', () => ({ body: { errorCode: 'B141', errorMsg: 'Order is not a refund order.' } })],
      ['/json/refundReimburse/check', () => ({ body: fixture('pkfare/check-reimbursed.json') })],
    ]);
    const status = await provider.getAfterSalesStatus('VOIDORDER');
    assert.equal(status.type, undefined);
    assert.equal(status.status, 'Reimbursed');
    assert.equal((status.raw as any).checkRefund.error.code, 'B141');
    assert.deepEqual(status.vouchers?.map((v) => v.fileId), [undefined]);
    assert.deepEqual(status.fileIds, ['cc20fde65a836ad3e1555729c11745eb']); // not tied to a voucher here
  });

  it('fails when neither status call answers', async () => {
    const { provider } = providerWith([
      ['/json/refund-api/checkRefund', () => ({ body: { errorCode: 'B037', errorMsg: 'Order is not exist' } })],
      ['/json/refundReimburse/check', () => ({ body: { errorCode: 'B037', errorMsg: 'Order is not exist' } })],
    ]);
    await assert.rejects(provider.getAfterSalesStatus('nope'), (err: unknown) => err instanceof ProviderError && err.code === 'B037');
  });

  it('downloads a voucher file', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.4 voucher');
    const { provider, requests } = providerWith([
      [
        '/json/downloadAttachmentFile',
        () => ({
          status: 201,
          bytes: pdf,
          headers: { 'content-type': 'application/pdf', 'content-disposition': "attachment; filename*=UTF-8''AC%20voucher.pdf" },
        }),
      ],
    ]);
    const file = await provider.downloadDocument('cc20fde65a836ad3e1555729c11745eb');
    assert.deepEqual(requests[0].body.data, { fileId: 'cc20fde65a836ad3e1555729c11745eb' });
    assert.ok(requests[0].body.authentication, 'DownloadAttachmentFile uses lowercase "authentication"');
    assert.deepEqual([file.name, file.type, new TextDecoder().decode(file.data)], ['AC voucher.pdf', 'application/pdf', '%PDF-1.4 voucher']);
  });

  it('names a downloaded file from its id when PKFare does not', async () => {
    const { provider } = providerWith([
      ['/json/downloadAttachmentFile', () => ({ bytes: new Uint8Array([1, 2, 3]), headers: { 'content-type': 'image/png' } })],
    ]);
    const file = await provider.downloadDocument('abc');
    assert.equal(file.name, 'abc.png');
  });

  it('turns a JSON answer to a download into an error', async () => {
    const { provider } = providerWith([['/json/downloadAttachmentFile', () => ({ body: { errorCode: 'B003', errorMsg: 'Illegal sign.' } })]]);
    await assert.rejects(provider.downloadDocument('abc'), (err: unknown) => err instanceof ProviderError && err.code === 'B003');
  });

  it('reads file names from Content-Disposition', () => {
    assert.equal(filenameFrom('attachment; filename="voucher.pdf"'), 'voucher.pdf');
    assert.equal(filenameFrom('attachment; filename=voucher.pdf'), 'voucher.pdf');
    assert.equal(filenameFrom(`attachment; filename="x.pdf"; filename*=UTF-8''%E7%A5%A8.pdf`), '票.pdf');
    assert.equal(filenameFrom('inline'), undefined);
    assert.equal(filenameFrom(undefined), undefined);
  });
});

describe('PKFare price check, wallet and sandbox issue', () => {
  it('checks the price of a held booking with OrderPricing', async () => {
    const { provider, requests } = providerWith([['orderPricingV6', () => ({ body: fixture('pkfare/order-pricing.json') })]]);
    const check = await provider.checkPrice('9169953203701');
    assert.deepEqual(requests[0].body.orderPricing, { orderNum: '9169953203701' });
    assert.deepEqual({ ...check, raw: undefined, validUntil: undefined }, {
      provider: 'pkfare',
      bookingId: '9169953203701',
      price: { total: 4073, base: 2862, taxes: 1211, currency: 'CNY' },
      // Bags list their flights as "journeys", seats their segment as a list, in OrderPricing.
      extras: [
        { passenger: 'LIHONG LIN', type: 'BAG', description: 'Checked bag 36KG, 2 pieces', segments: [1, 2], price: { amount: 95, currency: 'CNY' } },
        { passenger: 'LIHONG LIN', type: 'SEAT', description: 'Seat 46A (middle)', segments: [1], price: { amount: 40, currency: 'CNY' } },
        { passenger: 'LIHONG LIN', type: 'SEAT', description: 'Seat 15A (middle)', segments: [2], price: { amount: 40, currency: 'CNY' } },
      ],
      pnr: 'A8GS1Q',
      ticketingDeadline: '2023-11-09 13:47:00',
      validUntil: undefined,
      raw: undefined,
    });
    assert.match(check.validUntil!, /^\d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  });

  it('reads the main and sub-buyer wallets', async () => {
    const { provider, requests } = providerWith([['/json/walletBalance', () => ({ body: fixture('pkfare/wallet-main.json') })]]);
    const balance = await provider.getWalletBalance();
    assert.deepEqual(Object.keys(requests[0].body), ['authentication']);
    assert.deepEqual(balance.wallets, [
      {
        owner: 'BUYER_MAIN_001',
        main: true,
        status: 'VALID',
        currency: 'CNY',
        available: 9999743325.65,
        withdrawable: 9999743325.65,
        cash: 9999743325.65,
        credit: 0,
        temporaryCredit: 0,
        deposit: 0,
      },
      { owner: 'sub_buyer_test1', main: false, status: 'VALID', sharing: 'SEPARATE', available: 5630, withdrawable: 5630, cash: 5630, credit: 0 },
      { owner: 'sub_buyer_test1', main: false, status: 'VALID', sharing: 'SHARED' },
    ]);
  });

  it('says when the wallet is not activated', async () => {
    const { provider } = providerWith([['/json/walletBalance', () => ({ body: fixture('pkfare/wallet-error.json') })]]);
    await assert.rejects(provider.getWalletBalance(), (err: unknown) => err instanceof ProviderError && err.code === 'B207');
  });

  it('marks a paid sandbox order issued, then reads it again', async () => {
    const { provider, requests } = providerWith([
      ['/json/buyer/fake/modifyOrder', () => ({ body: fixture('pkfare/modify-order.json') })],
      ['orderDetail/v14', () => ({ body: fixture('pkfare/order-detail-infant.json') })],
    ]);
    const booking = await provider.markIssuedForTesting('916711515478196501');
    assert.deepEqual(requests[0].body.fakeModifyOrder, { orderNum: '916711515478196501' });
    assert.equal(requests[1].path, '/json/orderDetail/v14');
    assert.equal(booking.status, 'ticketed');
  });

  it('explains B034 when the order is not waiting for its tickets', async () => {
    const { provider } = providerWith([['/json/buyer/fake/modifyOrder', () => ({ body: fixture('pkfare/modify-order-invalid.json') })]]);
    await assert.rejects(provider.markIssuedForTesting('1'), /Only a paid order waiting for its tickets can be marked issued, and only in the sandbox/);
  });
});
