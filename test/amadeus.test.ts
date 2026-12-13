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
      contact: { firstName: 'Stephane', lastName: 'Martin', email: 'stephane@example.com', phoneCountryCode: '33', phone: '612345678' },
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
