import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ProviderError, ValidationError } from '../src/booking/errors.ts';
import type { Passenger, PricedOffer } from '../src/booking/types.ts';
import { AmadeusClient, readAmadeusConfig, type AmadeusConfig } from '../src/providers/amadeus/client.ts';
import { AmadeusProvider, isoMinutes, type AmFlightOffer } from '../src/providers/amadeus/provider.ts';
import { fakeFetch, fixture, silenceLogs } from './helpers.ts';

silenceLogs();

const config: AmadeusConfig = {
  baseUrl: 'https://test.travel.api.amadeus.com',
  clientId: 'CLIENT',
  clientSecret: 'SECRET',
  paymentMethod: 'CASH',
  timeoutMs: 5000,
};

const TOKEN = ['/v1/security/oauth2/token', () => ({ body: { access_token: 'tok-1', expires_in: 1799 } })] as const;

function providerWith(routes: Parameters<typeof fakeFetch>[0]) {
  const fake = fakeFetch([[...TOKEN], ...routes]);
  return { provider: new AmadeusProvider(new AmadeusClient(config, fake.fetch)), requests: fake.requests };
}

const search = {
  legs: [
    { origin: 'GIG', destination: 'CDG', date: '2027-03-01' },
    { origin: 'CDG', destination: 'GIG', date: '2027-03-10' },
  ],
  passengers: { adults: 2, children: 1, infants: 1 },
};

describe('Amadeus config and client', () => {
  it('lists missing credentials and defaults to the Enterprise test host', () => {
    assert.deepEqual(readAmadeusConfig({}).missing, ['AMADEUS_CLIENT_ID', 'AMADEUS_CLIENT_SECRET']);
    const { config: read } = readAmadeusConfig({ AMADEUS_CLIENT_ID: 'a', AMADEUS_CLIENT_SECRET: 'b' });
    assert.equal(read?.baseUrl, 'https://test.travel.api.amadeus.com');
    assert.equal(read?.paymentMethod, 'CASH');
  });

  it('gets a client-credentials token once and reuses it', async () => {
    const { provider, requests } = providerWith([['/v2/shopping/flight-offers', () => ({ body: fixture('amadeus/search.json') })]]);
    await provider.search(search);
    await provider.search(search);
    const tokenCalls = requests.filter((r) => r.path === '/v1/security/oauth2/token');
    assert.equal(tokenCalls.length, 1);
    assert.equal(tokenCalls[0].rawBody, 'grant_type=client_credentials&client_id=CLIENT&client_secret=SECRET');
    assert.equal(requests[1].headers.Authorization, 'Bearer tok-1');
  });

  it('gets a new token and retries once after a 401', async () => {
    let searches = 0;
    const { provider, requests } = providerWith([
      [
        '/v2/shopping/flight-offers',
        () => (++searches === 1 ? { status: 401, body: { errors: [{ code: 38192, title: 'Invalid access token' }] } } : { body: { data: [] } }),
      ],
    ]);
    assert.deepEqual(await provider.search(search), []);
    assert.equal(requests.filter((r) => r.path === '/v1/security/oauth2/token').length, 2);
  });

  it('turns Amadeus errors[] into a ProviderError', async () => {
    const { provider } = providerWith([
      [
        '/v2/shopping/flight-offers',
        () => ({ status: 400, body: { errors: [{ status: 400, code: 477, title: 'INVALID FORMAT', detail: 'invalid date' }] } }),
      ],
    ]);
    await assert.rejects(provider.search(search), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.equal(err.code, '477');
      assert.equal(err.message, 'INVALID FORMAT: invalid date');
      return true;
    });
  });

  it('reports a failed token request clearly', async () => {
    const fake = fakeFetch([
      ['/v1/security/oauth2/token', () => ({ status: 401, body: { error: 'invalid_client', error_description: 'Client credentials are invalid' } })],
    ]);
    const provider = new AmadeusProvider(new AmadeusClient(config, fake.fetch));
    await assert.rejects(provider.search(search), /Could not get an Amadeus access token: Client credentials are invalid/);
  });
});

describe('Amadeus booking flow', () => {
  it('search sends travelers, legs and filters, and maps flight offers', async () => {
    const searchFixture = fixture('amadeus/search.json');
    const { provider, requests } = providerWith([['/v2/shopping/flight-offers', () => ({ body: searchFixture })]]);
    const offers = await provider.search({ ...search, cabin: 'BUSINESS', nonStop: true, maxResults: 10 });

    const req = requests[1];
    assert.equal(req.headers['X-HTTP-Method-Override'], 'GET');
    assert.deepEqual(req.body.travelers, [
      { id: '1', travelerType: 'ADULT' },
      { id: '2', travelerType: 'ADULT' },
      { id: '3', travelerType: 'CHILD' },
      { id: '4', travelerType: 'HELD_INFANT', associatedAdultId: '1' },
    ]);
    assert.deepEqual(req.body.originDestinations[1], {
      id: '2',
      originLocationCode: 'CDG',
      destinationLocationCode: 'GIG',
      departureDateTimeRange: { date: '2027-03-10' },
    });
    assert.deepEqual(req.body.searchCriteria, {
      maxFlightOffers: 10,
      flightFilters: {
        cabinRestrictions: [{ cabin: 'BUSINESS', coverage: 'MOST_SEGMENTS', originDestinationIds: ['1', '2'] }],
        connectionRestriction: { maxNumberOfConnections: 0 },
      },
    });

    assert.equal(offers.length, 3);
    const offer = offers[0];
    assert.deepEqual(offer.price, { total: 8514.04, base: 8314, taxes: 200.04, currency: 'USD' });
    assert.deepEqual(offer.passengers, { adults: 1, children: 1, infants: 0 });
    assert.equal(offer.validatingCarrier, 'AF');
    assert.equal(offer.seatsLeft, 9);
    assert.equal(offer.itineraries.length, 2);
    assert.equal(offer.itineraries[0].durationMinutes, 18 * 60 + 30);
    assert.deepEqual(offer.itineraries[0].segments[0], {
      carrier: 'KL',
      flightNumber: '2410',
      origin: 'GIG',
      destination: 'CDG',
      departure: '2020-03-01T21:05',
      arrival: '2020-03-02T12:20',
      cabin: 'BUSINESS',
      bookingClass: 'C',
      operatingCarrier: 'AF',
      aircraft: '772',
      durationMinutes: undefined,
    });
    assert.deepEqual(offer.raw, searchFixture.data[0]);
  });

  it('price posts the raw offer and reads bookingRequirements', async () => {
    const pricing = fixture('amadeus/pricing.json');
    pricing.data.bookingRequirements = { travelerRequirements: [{ travelerId: '1', documentRequired: true }] };
    const { provider, requests } = providerWith([
      ['/v2/shopping/flight-offers', () => ({ body: fixture('amadeus/search.json') })],
      ['/v1/shopping/flight-offers/pricing', () => ({ body: pricing })],
    ]);
    const [offer] = await provider.search(search);
    const priced = await provider.price(offer);

    assert.deepEqual(requests[2].body, { data: { type: 'flight-offers-pricing', flightOffers: [offer.raw] } });
    assert.equal(priced.priced, true);
    assert.equal(priced.documentRequired, true);
    assert.equal(priced.price.total, 2778.98);
  });

  it('book matches passengers to traveler ids by type and sends documents and contact', async () => {
    const order = fixture('amadeus/create-order.json');
    const { provider, requests } = providerWith([['/v1/booking/flight-orders', () => ({ status: 201, body: order })]]);
    const flightOffer: AmFlightOffer = order.data.flightOffers[0]; // travelers 1 ADULT, 2 CHILD, 3 HELD_INFANT
    const offer: PricedOffer = {
      id: 'x',
      provider: 'amadeus',
      itineraries: [],
      price: { total: 689.21, currency: 'EUR' },
      passengers: { adults: 1, children: 1, infants: 1 },
      raw: flightOffer,
      priced: true,
      documentRequired: false,
    };
    const passengers: Passenger[] = [
      { type: 'INF', firstName: 'Jules', lastName: 'Martin', gender: 'M', dateOfBirth: '2026-01-01', nationality: 'FR' },
      { type: 'CHD', firstName: 'Emilie', lastName: 'Martin', gender: 'F', dateOfBirth: '2018-01-01', nationality: 'FR' },
      {
        type: 'ADT',
        firstName: 'Stephane',
        lastName: 'Martin',
        gender: 'M',
        dateOfBirth: '1980-01-01',
        nationality: 'FR',
        document: { number: '00000000', expiryDate: '2030-01-01', issuingCountry: 'FR' },
      },
    ];
    const booking = await provider.book({
      offer,
      passengers,
      contact: {
        firstName: 'Stephane',
        lastName: 'Martin',
        email: 'stephane@example.com',
        phoneCountryCode: '33',
        phone: '612345678',
        address: { lines: ['Calle Prado, 16'], cityName: 'Madrid', postalCode: '28014', countryCode: 'ES' },
      },
    });

    const sent = requests[1].body.data;
    assert.equal(sent.type, 'flight-order');
    assert.deepEqual(sent.flightOffers, [flightOffer]);
    assert.deepEqual(
      sent.travelers.map((t: any) => [t.id, t.name.firstName, t.gender]),
      [
        ['1', 'Stephane', 'MALE'],
        ['2', 'Emilie', 'FEMALE'],
        ['3', 'Jules', 'MALE'],
      ],
    );
    assert.deepEqual(sent.travelers[0].documents, [
      { documentType: 'PASSPORT', number: '00000000', expiryDate: '2030-01-01', issuanceCountry: 'FR', nationality: 'FR', holder: true },
    ]);
    assert.equal(sent.travelers[1].documents, undefined);
    assert.deepEqual(sent.travelers[0].contact.phones, [{ deviceType: 'MOBILE', countryCallingCode: '33', number: '612345678' }]);
    assert.equal(sent.contacts[0].emailAddress, 'stephane@example.com');
    // Without it the live API answers 32171 "MANDATORY DATA MISSING: address needed".
    assert.deepEqual(sent.contacts[0].address, { lines: ['Calle Prado, 16'], cityName: 'Madrid', postalCode: '28014', countryCode: 'ES' });

    assert.equal(booking.id, 'MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy');
    assert.equal(booking.pnr, '2ZYVAL');
    assert.equal(booking.status, 'booked');
    assert.deepEqual(
      booking.passengers.map((p) => [p.type, p.firstName]),
      [
        ['ADT', 'STEPHANE'],
        ['INF', 'JULES'],
        ['CHD', 'EMILIE'],
      ],
    );
    assert.equal(booking.price?.total, 689.21);
  });

  it('issueTicket pays with the configured form of payment and maps ticket numbers', async () => {
    const issued = fixture('amadeus/issuance.json');
    issued.data.tickets = [
      { documentType: 'ETICKET', documentNumber: '057-1234567890', documentStatus: 'ISSUED', travelerId: '1' },
      { documentType: 'ETICKET', documentNumber: '057-1234567891', documentStatus: 'ISSUED', travelerId: '2' },
    ];
    const { provider, requests } = providerWith([['/issuance', () => ({ body: issued })]]);
    const booking = await provider.issueTicket('MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy');

    assert.equal(requests[1].path, '/v1/booking/flight-orders/MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy/issuance');
    assert.deepEqual(requests[1].body, { data: { formOfPayments: [{ other: { method: 'CASH' } }] } });
    assert.equal(booking.status, 'ticketed');
    assert.deepEqual(booking.passengers.find((p) => p.firstName === 'STEPHANE')?.ticketNumbers, ['057-1234567890']);
  });

  it('getBooking and cancel encode the order id once', async () => {
    const { provider, requests } = providerWith([
      [/flight-orders\/abc%3D$/, (req) => (req.method === 'DELETE' ? { status: 204 } : { body: fixture('amadeus/get-order.json') })],
    ]);
    const booking = await provider.getBooking('abc%3D');
    assert.equal(booking.status, 'booked');
    const result = await provider.cancel('abc=');
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(
      requests.slice(1).map((r) => [r.method, r.path]),
      [
        ['GET', '/v1/booking/flight-orders/abc%3D'],
        ['DELETE', '/v1/booking/flight-orders/abc%3D'],
      ],
    );
  });

  it('parses ISO 8601 durations', () => {
    assert.equal(isoMinutes('PT2H10M'), 130);
    assert.equal(isoMinutes('PT45M'), 45);
    assert.equal(isoMinutes('P1DT2H'), 1560);
    assert.equal(isoMinutes(undefined), undefined);
  });
});

describe('Amadeus fare rules', () => {
  /** A priced offer holding `raw`; the other fields do not matter here. */
  const pricedOffer = (raw: AmFlightOffer): PricedOffer => ({
    id: 'x',
    provider: 'amadeus',
    itineraries: [],
    price: { total: 1, currency: 'USD' },
    passengers: { adults: 1, children: 1, infants: 0 },
    raw,
    priced: true,
    documentRequired: false,
  });

  /** The pricing example from the spec, with fare rules added in the documented shape. */
  function pricingWithRules() {
    const res = fixture('amadeus/pricing.json');
    const offer = res.data.flightOffers[0];
    offer.fareRules = {
      currency: 'EUR',
      rules: [
        { category: 'EXCHANGE', maxPenaltyAmount: '50.00' },
        { category: 'REFUND', notApplicable: true },
        { category: 'REVALIDATION', notApplicable: true },
      ],
    };
    const secondSegment = offer.itineraries[0].segments[1] ?? offer.itineraries[1].segments[0];
    res.included = {
      'detailed-fare-rules': {
        '1': {
          fareBasis: 'YLOWFR',
          name: 'LIGHT',
          segmentId: secondSegment.id,
          fareNotes: {
            descriptions: [
              { descriptionType: 'PENALTIES', text: 'PE.PENALTIES\nCHANGES ANY TIME CHARGE EUR 50.00' },
              { descriptionType: 'MINIMUM_STAY', text: 'NO MINIMUM STAY REQUIREMENTS APPLY.' },
            ],
          },
        },
      },
    };
    return res;
  }

  it('prices again with include=detailed-fare-rules and maps rules and text', async () => {
    const pricing = pricingWithRules();
    const { provider, requests } = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ body: pricing })]]);
    const raw = fixture('amadeus/pricing.json').data.flightOffers[0];
    const rules = await provider.getFareRules(pricedOffer(raw));

    assert.equal(requests[1].url, 'https://test.travel.api.amadeus.com/v1/shopping/flight-offers/pricing?include=detailed-fare-rules');
    assert.deepEqual(requests[1].body, { data: { type: 'flight-offers-pricing', flightOffers: [raw] } });

    assert.deepEqual(rules.penalties, [
      { type: 'CHANGE', noShow: false, allowed: true, fee: { amount: 50, currency: 'EUR' }, maxFee: true },
      { type: 'REFUND', noShow: false, allowed: false },
      { type: 'CHANGE', noShow: false, allowed: false, note: 'Amadeus category REVALIDATION' },
    ]);
    assert.deepEqual(rules.texts, [
      { title: 'YLOWFR · LIGHT · segment 2 · PENALTIES', text: 'PE.PENALTIES\nCHANGES ANY TIME CHARGE EUR 50.00' },
      { title: 'YLOWFR · LIGHT · segment 2 · MINIMUM_STAY', text: 'NO MINIMUM STAY REQUIREMENTS APPLY.' },
    ]);
  });

  it('returns empty rules when Amadeus sends none', async () => {
    const { provider } = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ body: fixture('amadeus/pricing.json') })]]);
    const rules = await provider.getFareRules(pricedOffer(fixture('amadeus/pricing.json').data.flightOffers[0]));
    assert.deepEqual([rules.penalties, rules.texts], [[], []]);
  });
});

describe('Amadeus bags', () => {
  /** The pricing example from the spec, with bag options added in the documented shape. */
  function pricingWithBags() {
    const res = fixture('amadeus/pricing.json');
    res.included = {
      bags: {
        '1': { quantity: 1, name: 'CHECKED_BAG', price: { amount: '30.00', currencyCode: 'USD' }, bookableByItinerary: true, segmentIds: ['3', '4'], travelerIds: ['1', '2'] },
        '2': { quantity: 2, name: 'CHECKED_BAG', price: { amount: '70.00', currencyCode: 'USD' }, bookableByItinerary: true, segmentIds: ['47', '48'], travelerIds: ['1'] },
      },
    };
    return res;
  }

  const pricedOffer = (): PricedOffer => {
    const raw = fixture('amadeus/pricing.json').data.flightOffers[0];
    return {
      id: 'x',
      provider: 'amadeus',
      itineraries: [],
      price: { total: 2778.98, currency: 'USD' },
      passengers: { adults: 1, children: 1, infants: 0 },
      raw,
      priced: true,
      documentRequired: false,
    };
  };

  const adult: Passenger = { type: 'ADT', firstName: 'Stephane', lastName: 'Martin', gender: 'M', dateOfBirth: '1980-01-01', nationality: 'FR' };
  const child: Passenger = { type: 'CHD', firstName: 'Emilie', lastName: 'Martin', gender: 'F', dateOfBirth: '2018-01-01', nationality: 'FR' };
  const contact = { firstName: 'Stephane', lastName: 'Martin', email: 'stephane@example.com', phoneCountryCode: '33', phone: '612345678' };

  it('prices with include=bags and maps each bag choice to an option', async () => {
    const { provider, requests } = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ body: pricingWithBags() })]]);
    const options = await provider.getAncillaries(pricedOffer());
    assert.equal(requests[1].url, 'https://test.travel.api.amadeus.com/v1/shopping/flight-offers/pricing?include=bags');
    assert.deepEqual(
      options.map(({ id, type, description, price, segments }) => ({ id, type, description, price, segments })),
      [
        { id: 'bag-1', type: 'BAG', description: '1 extra checked bag', price: { amount: 30, currency: 'USD' }, segments: [1, 2] },
        { id: 'bag-2', type: 'BAG', description: '2 extra checked bags', price: { amount: 70, currency: 'USD' }, segments: [3, 4] },
      ],
    );
  });

  it('adds the bag to the traveler, prices again and books the confirmed offer', async () => {
    const order = fixture('amadeus/create-order.json');
    const repriced = fixture('amadeus/pricing.json');
    repriced.data.flightOffers[0].id = 'repriced';
    let pricingCalls = 0;
    const { provider, requests } = providerWith([
      ['/v1/shopping/flight-offers/pricing', () => (++pricingCalls === 1 ? { body: pricingWithBags() } : { body: repriced })],
      ['/v1/booking/flight-orders', () => ({ status: 201, body: order })],
    ]);
    const offer = pricedOffer();
    const [bag] = await provider.getAncillaries(offer);
    const booking = await provider.book({ offer, passengers: [{ ...adult, ancillaries: [bag] }, child], contact });

    const reprice = requests.find((r) => r.url.endsWith('/flight-offers/pricing') && r.method === 'POST')!.body.data.flightOffers[0];
    const servicesOf = (travelerId: string) =>
      reprice.travelerPricings
        .find((tp: any) => tp.travelerId === travelerId)
        .fareDetailsBySegment.map((f: any) => [f.segmentId, f.additionalServices?.chargeableCheckedBags]);
    assert.deepEqual(servicesOf('1'), [
      ['3', { quantity: 1 }],
      ['4', { quantity: 1 }],
      ['47', undefined],
      ['48', undefined],
    ]);
    assert.ok(servicesOf('2').every(([, bags]: [string, unknown]) => bags === undefined));
    // the offer that was priced is not changed
    assert.equal((offer.raw as AmFlightOffer).travelerPricings![0].fareDetailsBySegment![0].hasOwnProperty('additionalServices'), false);

    const created = requests.find((r) => r.path === '/v1/booking/flight-orders')!.body.data;
    assert.equal(created.flightOffers[0].id, 'repriced');

    // The create-order example has a bag and a seat per segment for the child.
    assert.deepEqual(booking.ancillaries, [
      { passenger: 'EMILIE MARTIN', type: 'BAG', description: '1 extra checked bag (20KG)', segments: [1, 2, 3, 4] },
      { passenger: 'EMILIE MARTIN', type: 'SEAT', description: 'Seat 33D', segments: [1] },
      { passenger: 'EMILIE MARTIN', type: 'SEAT', description: 'Seat 28A', segments: [2] },
      { passenger: 'EMILIE MARTIN', type: 'SEAT', description: 'Seat 12C', segments: [3] },
      { passenger: 'EMILIE MARTIN', type: 'SEAT', description: 'Seat 33D', segments: [4] },
    ]);
  });

  it('does not price again when no bags are chosen', async () => {
    const { provider, requests } = providerWith([['/v1/booking/flight-orders', () => ({ status: 201, body: fixture('amadeus/create-order.json') })]]);
    await provider.book({ offer: pricedOffer(), passengers: [adult, child], contact });
    assert.deepEqual(
      requests.map((r) => r.path),
      ['/v1/security/oauth2/token', '/v1/booking/flight-orders'],
    );
  });

  it('refuses a bag that is not offered for the passenger', async () => {
    const { provider } = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ body: pricingWithBags() })]]);
    const offer = pricedOffer();
    const [, twoBags] = await provider.getAncillaries(offer); // only for traveler 1, the adult
    await assert.rejects(
      provider.book({ offer, passengers: [adult, { ...child, ancillaries: [twoBags] }], contact }),
      (err: unknown) => err instanceof ValidationError && /2 extra checked bags is not offered for Emilie Martin/.test(err.message),
    );
  });
});

describe('Amadeus seats', () => {
  // The SeatMap Display examples (public Self-Service spec): segments "1" and "4", travelers 1 and 2.
  const seatOffer = (): PricedOffer => ({
    id: 'x',
    provider: 'amadeus',
    itineraries: [],
    price: { total: 1, currency: 'EUR' },
    passengers: { adults: 2, children: 0, infants: 0 },
    raw: fixture('amadeus/seatmap-offer.json'),
    priced: true,
    documentRequired: false,
  });
  const bagsRoute = ['/v1/shopping/flight-offers/pricing', () => ({ body: fixture('amadeus/pricing.json') })] as const;

  it('asks SeatMap Display for the offer and maps one option per seat and segment', async () => {
    const { provider, requests } = providerWith([[...bagsRoute], ['/v1/shopping/seatmaps', () => ({ body: fixture('amadeus/seatmaps.json') })]]);
    const offer = seatOffer();
    const options = await provider.getAncillaries(offer);

    const req = requests.find((r) => r.path === '/v1/shopping/seatmaps')!;
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['X-HTTP-Method-Override'], 'GET');
    assert.deepEqual(req.body, { data: [offer.raw] });

    const seats = options.filter((o) => o.type === 'SEAT');
    assert.equal(seats.length, 10); // 5 seats on each of the 2 segments in the trimmed example
    assert.deepEqual(
      { ...seats.find((o) => o.id === 'seat-1-7A'), raw: undefined },
      {
        id: 'seat-1-7A',
        type: 'SEAT',
        description: 'Seat 7A (window, premium)',
        price: { amount: 11, currency: 'EUR' },
        segments: [1],
        seat: { number: '7A', row: '7', column: 'A', available: true, characteristics: ['window', 'premium'] },
        raw: undefined,
      },
    );
    assert.deepEqual(seats.find((o) => o.id === 'seat-1-1D')!.seat!.available, false); // blocked for both
    assert.deepEqual(seats.find((o) => o.id === 'seat-4-7C')!.segments, [2]); // segment "4" is the 2nd of the trip
  });

  it('treats an available seat without a price as free', async () => {
    const maps = fixture('amadeus/seatmaps.json');
    for (const tp of maps.data[0].decks[0].seats.find((x: any) => x.number === '7C').travelerPricing) delete tp.price;
    const { provider } = providerWith([[...bagsRoute], ['/v1/shopping/seatmaps', () => ({ body: maps })]]);
    const seat = (await provider.getAncillaries(seatOffer())).find((o) => o.id === 'seat-1-7C')!;
    assert.deepEqual([seat.price, seat.seat!.available], [{ amount: 0, currency: 'EUR' }, true]);
  });

  it('still offers bags when there is no seat map, and fails only if both calls fail', async () => {
    const noSeats = ['/v1/shopping/seatmaps', () => ({ status: 400, body: { errors: [{ code: 2668, title: 'PARAMETER COMBINATION INVALID/RESTRICTED' }] } })] as const;
    const pricing = fixture('amadeus/pricing.json');
    pricing.included = { bags: { '1': { quantity: 1, price: { amount: '30.00', currencyCode: 'EUR' }, segmentIds: ['1'], travelerIds: ['1'] } } };
    const ok = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ body: pricing })], [...noSeats]]);
    assert.deepEqual((await ok.provider.getAncillaries(seatOffer())).map((o) => o.type), ['BAG']);

    const bad = providerWith([['/v1/shopping/flight-offers/pricing', () => ({ status: 500, body: { errors: [{ code: 141, title: 'SYSTEM ERROR' }] } })], [...noSeats]]);
    await assert.rejects(bad.provider.getAncillaries(seatOffer()), /SYSTEM ERROR/);
  });

  it('books a seat: chargeableSeat on the traveler and segment, priced again first', async () => {
    const maps = fixture('amadeus/seatmaps.json');
    // 7B is open to traveler 1 only
    maps.data[0].decks[0].seats.find((x: any) => x.number === '7B').travelerPricing[1].seatAvailabilityStatus = 'BLOCKED';
    const repriced = fixture('amadeus/pricing.json');
    repriced.data.flightOffers[0].id = 'repriced-with-seat';
    let pricingCalls = 0;
    const { provider, requests } = providerWith([
      ['/v1/shopping/flight-offers/pricing', () => (++pricingCalls === 1 ? { body: fixture('amadeus/pricing.json') } : { body: repriced })],
      ['/v1/shopping/seatmaps', () => ({ body: maps })],
      ['/v1/booking/flight-orders', () => ({ status: 201, body: fixture('amadeus/create-order.json') })],
    ]);
    const offer = seatOffer();
    const options = await provider.getAncillaries(offer);
    const seat = (id: string) => options.find((o) => o.id === id)!;
    const james: Passenger = { type: 'ADT', firstName: 'James', lastName: 'Walker', gender: 'M', dateOfBirth: '1990-01-01', nationality: 'SG' };
    const emily: Passenger = { ...james, firstName: 'Emily', gender: 'F' };
    const contact = { firstName: 'James', lastName: 'Walker', email: 'james@example.com', phoneCountryCode: '65', phone: '91234567' };

    await assert.rejects(
      provider.book({ offer, passengers: [james, { ...emily, ancillaries: [seat('seat-1-7B')] }], contact }),
      (err: unknown) => err instanceof ValidationError && err.message === 'Seat 7B is not available for Emily Walker',
    );

    await provider.book({ offer, passengers: [{ ...james, ancillaries: [seat('seat-1-7B'), seat('seat-4-7A')] }, emily], contact });
    const sent = requests.filter((r) => r.path === '/v1/shopping/flight-offers/pricing').at(-1)!.body.data.flightOffers[0];
    const servicesOf = (travelerId: string) =>
      sent.travelerPricings.find((tp: any) => tp.travelerId === travelerId).fareDetailsBySegment.map((f: any) => [f.segmentId, f.additionalServices?.chargeableSeat]);
    assert.deepEqual(servicesOf('1'), [
      ['1', { number: '7B' }],
      ['4', { number: '7A' }],
    ]);
    assert.deepEqual(servicesOf('2'), [
      ['1', undefined],
      ['4', undefined],
    ]);
    const created = requests.find((r) => r.path === '/v1/booking/flight-orders')!.body.data;
    assert.equal(created.flightOffers[0].id, 'repriced-with-seat');
  });
});

describe('Amadeus office queues and record locators', () => {
  it('lists the PNRs on a queue, with passengers and flights', async () => {
    // The spec's schema has lists; its example has single objects. Both are read.
    const schemaShaped = {
      data: [
        {
          type: 'pnrList',
          id: 'QWE789-2026-12-10',
          creation: { dateTime: '2026-12-10T08:15' },
          travelers: [{ names: [{ firstName: 'JAMES', lastName: 'WALKER' }] }, { names: [{ firstName: 'EMILY', lastName: 'WALKER' }] }],
          products: [
            { airSegment: { segment: { carrierCode: 'SQ', number: '976', departure: { iataCode: 'SIN', localDateTime: '2027-01-13T09:00:00' }, arrival: { iataCode: 'BKK', localDateTime: '2027-01-13T10:25:00' } } } },
            { airSegment: { segment: { carrierCode: 'SQ', number: '979', departure: { iataCode: 'BKK', localDateTime: '2027-01-20T11:30:00' }, arrival: { iataCode: 'SIN', localDateTime: '2027-01-20T14:55:00' } } } },
          ],
        },
      ],
    };
    let answer: unknown = schemaShaped;
    const { provider, requests } = providerWith([['/v1/office/queues/', () => ({ body: answer })]]);

    const [queued] = await provider.getQueue('50', { officeId: 'NCE1A0950', category: 0, max: 20 });
    assert.equal(requests[1].url, 'https://test.travel.api.amadeus.com/v1/office/queues/50?max=20&category=0&officeId=NCE1A0950');
    assert.deepEqual({ ...queued, raw: undefined }, {
      pnr: 'QWE789',
      createdAt: '2026-12-10T08:15',
      passengers: ['JAMES WALKER', 'EMILY WALKER'],
      route: 'SIN→SIN',
      flights: ['SQ976 SIN→BKK 2027-01-13T09:00', 'SQ979 BKK→SIN 2027-01-20T11:30'],
      raw: undefined,
    });

    answer = fixture('amadeus/queue.json'); // the spec's example
    const [fromExample] = await provider.getQueue('1');
    assert.deepEqual({ ...fromExample, raw: undefined }, {
      pnr: 'xsd123',
      createdAt: '2018-11-19T04:54',
      passengers: ['SHARMA'],
      route: 'PAR→BLR',
      flights: ['6x1234'],
      raw: undefined,
    });
    assert.equal(requests.at(-1)!.url, 'https://test.travel.api.amadeus.com/v1/office/queues/1');
  });

  it('opens a booking by its record locator', async () => {
    const { provider, requests } = providerWith([['/by-reference', () => ({ body: fixture('amadeus/order-by-reference.json') })]]);
    const booking = await provider.getBooking('2zyval');
    assert.equal(requests[1].url, 'https://test.travel.api.amadeus.com/v1/booking/flight-orders/by-reference?reference=2ZYVAL&originSystemCode=GDS');
    assert.equal(booking.id, 'MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy'); // the flight-order id, for the next steps
    assert.equal(booking.pnr, '2ZYVAL');
  });

  it('says so when no order has the record locator', async () => {
    const { provider } = providerWith([['/by-reference', () => ({ body: { data: [] } })]]);
    await assert.rejects(provider.getBooking('ABC123'), (err: unknown) => err instanceof ProviderError && err.code === 'NOT_FOUND');
  });

  it('still opens a long flight-order id directly', async () => {
    const { provider, requests } = providerWith([[/flight-orders\/MlpZVkFM/, () => ({ body: fixture('amadeus/get-order.json') })]]);
    await provider.getBooking('MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy');
    assert.equal(requests[1].path, '/v1/booking/flight-orders/MlpZVkFMfFdBVFNPTnwyMDE1LTExLTAy');
  });
});
