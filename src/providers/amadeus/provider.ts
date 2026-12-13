// Amadeus (Enterprise) implementation of the booking flow:
//   search       -> POST /v2/shopping/flight-offers
//   price        -> POST /v1/shopping/flight-offers/pricing
//   book         -> POST /v1/booking/flight-orders
//   issueTicket  -> POST /v1/booking/flight-orders/{id}/issuance
//   getBooking   -> GET  /v1/booking/flight-orders/{id}
//   cancel       -> DELETE /v1/booking/flight-orders/{id}
//   getFareRules -> POST /v1/shopping/flight-offers/pricing?include=detailed-fare-rules
// API specs: docs/amadeus-api/

import { ProviderError } from '../../booking/errors.ts';
import { numberPassengers, type NumberedPassenger } from '../../booking/passengers.ts';
import type {
  BookRequest,
  Booking,
  BookingProvider,
  CancelResult,
  Contact,
  FareRules,
  Itinerary,
  Offer,
  PassengerCounts,
  PassengerType,
  PenaltyRule,
  PricedOffer,
  SearchRequest,
} from '../../booking/types.ts';
import type { AmadeusClient } from './client.ts';

// ---------- Amadeus wire types (only the fields this app uses) ----------

interface AmEndpoint {
  iataCode: string;
  at: string;
  terminal?: string;
}

interface AmSegment {
  id: string;
  departure: AmEndpoint;
  arrival: AmEndpoint;
  carrierCode: string;
  number: string;
  aircraft?: { code?: string };
  operating?: { carrierCode?: string };
  duration?: string;
}

interface AmTravelerPricing {
  travelerId: string;
  travelerType: string;
  fareDetailsBySegment?: Array<{ segmentId: string; cabin?: string; class?: string }>;
}

export interface AmFlightOffer {
  id: string;
  lastTicketingDate?: string;
  numberOfBookableSeats?: number;
  itineraries: Array<{ duration?: string; segments: AmSegment[] }>;
  price: { currency: string; total: string; base?: string; grandTotal?: string };
  validatingAirlineCodes?: string[];
  travelerPricings?: AmTravelerPricing[];
  /** Structured rules, when the search or pricing asked for them. */
  fareRules?: { currency?: string; rules?: AmTermAndCondition[] };
}

interface AmTermAndCondition {
  category?: string;
  circumstances?: string;
  notApplicable?: boolean;
  maxPenaltyAmount?: string;
  descriptions?: Array<{ descriptionType?: string; text?: string }>;
}

interface AmDetailedFareRules {
  fareBasis?: string;
  name?: string;
  fareNotes?: AmTermAndCondition;
  segmentId?: string;
}

interface AmPricingResponse {
  data?: {
    flightOffers?: AmFlightOffer[];
    bookingRequirements?: { travelerRequirements?: Array<{ documentRequired?: boolean }> };
  };
  included?: { 'detailed-fare-rules'?: Record<string, AmDetailedFareRules> | AmDetailedFareRules[] };
}

interface AmFlightOrder {
  id: string;
  associatedRecords?: Array<{ reference: string; originSystemCode?: string }>;
  flightOffers?: AmFlightOffer[];
  travelers?: Array<{ id: string; name?: { firstName?: string; lastName?: string } }>;
  tickets?: Array<{ documentType?: string; documentNumber?: string; documentStatus?: string; travelerId?: string }>;
  ticketingAgreement?: { option?: string; dateTime?: string };
}

// ---------- mapping helpers ----------

const PASSENGER_TYPE: Record<string, PassengerType> = {
  ADULT: 'ADT',
  SENIOR: 'ADT',
  YOUNG: 'ADT',
  STUDENT: 'ADT',
  CHILD: 'CHD',
  HELD_INFANT: 'INF',
  SEATED_INFANT: 'INF',
};

/** "PT2H10M" -> 130 */
export function isoMinutes(duration: string | undefined): number | undefined {
  const m = duration?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

function countsOf(offer: AmFlightOffer): PassengerCounts {
  const types = (offer.travelerPricings ?? []).map((tp) => PASSENGER_TYPE[tp.travelerType] ?? 'ADT');
  return {
    adults: types.filter((t) => t === 'ADT').length,
    children: types.filter((t) => t === 'CHD').length,
    infants: types.filter((t) => t === 'INF').length,
  };
}

function itinerariesOf(offer: AmFlightOffer): Itinerary[] {
  const fareDetails = new Map((offer.travelerPricings?.[0]?.fareDetailsBySegment ?? []).map((f) => [f.segmentId, f]));
  return offer.itineraries.map((it) => ({
    durationMinutes: isoMinutes(it.duration),
    segments: it.segments.map((s) => ({
      carrier: s.carrierCode,
      flightNumber: s.number,
      origin: s.departure.iataCode,
      destination: s.arrival.iataCode,
      departure: s.departure.at.slice(0, 16),
      arrival: s.arrival.at.slice(0, 16),
      cabin: fareDetails.get(s.id)?.cabin,
      bookingClass: fareDetails.get(s.id)?.class,
      operatingCarrier: s.operating?.carrierCode,
      aircraft: s.aircraft?.code,
      durationMinutes: isoMinutes(s.duration),
    })),
  }));
}

function toOffer(offer: AmFlightOffer): Offer {
  // grandTotal = total + extra services (bags, seats); total = base + taxes and fees.
  const total = Number(offer.price.grandTotal ?? offer.price.total);
  const base = offer.price.base === undefined ? undefined : Number(offer.price.base);
  return {
    id: offer.id,
    provider: 'amadeus',
    itineraries: itinerariesOf(offer),
    price: {
      total,
      base,
      taxes: base === undefined ? undefined : Math.round((Number(offer.price.total) - base) * 100) / 100,
      currency: offer.price.currency,
    },
    passengers: countsOf(offer),
    validatingCarrier: offer.validatingAirlineCodes?.[0],
    lastTicketingDate: offer.lastTicketingDate,
    seatsLeft: offer.numberOfBookableSeats,
    raw: offer,
  };
}

/** Amadeus order ids may arrive URL-encoded ("...%3D") or not ("...="); send them encoded once. */
function orderPath(id: string): string {
  let decoded = id;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    // not encoded
  }
  return `/v1/booking/flight-orders/${encodeURIComponent(decoded)}`;
}

function toTraveler(travelerId: string, p: NumberedPassenger, contact: Contact) {
  return {
    id: travelerId,
    dateOfBirth: p.dateOfBirth,
    gender: p.gender === 'M' ? 'MALE' : 'FEMALE',
    name: { firstName: p.firstName, lastName: p.lastName },
    contact: {
      emailAddress: contact.email,
      phones: [{ deviceType: 'MOBILE', countryCallingCode: contact.phoneCountryCode, number: contact.phone }],
    },
    ...(p.document
      ? {
          documents: [
            {
              documentType: 'PASSPORT',
              number: p.document.number,
              expiryDate: p.document.expiryDate,
              issuanceCountry: p.document.issuingCountry,
              nationality: p.nationality,
              holder: true,
            },
          ],
        }
      : {}),
  };
}

const CATEGORY_TYPES: Record<string, PenaltyRule['type']> = {
  REFUND: 'REFUND',
  CANCELLATION: 'REFUND',
  EXCHANGE: 'CHANGE',
  REISSUE: 'CHANGE',
  REBOOK: 'CHANGE',
  REVALIDATION: 'CHANGE',
};

/** A TermAndCondition: notApplicable means not allowed; maxPenaltyAmount is the highest fee. */
function toPenalty(rule: AmTermAndCondition, currency: string, segments?: number[]): PenaltyRule {
  const maxFee = rule.maxPenaltyAmount === undefined ? NaN : Number(rule.maxPenaltyAmount);
  const penalty: PenaltyRule = {
    type: CATEGORY_TYPES[rule.category ?? ''] ?? 'OTHER',
    noShow: /no.?show/i.test(rule.circumstances ?? ''),
    allowed: rule.notApplicable === true ? false : rule.notApplicable === false || !Number.isNaN(maxFee) ? true : undefined,
  };
  if (rule.circumstances) penalty.when = rule.circumstances;
  if (!Number.isNaN(maxFee) && !rule.notApplicable) {
    penalty.fee = { amount: maxFee, currency };
    penalty.maxFee = true;
  }
  if (segments?.length) penalty.segments = segments;
  if (rule.category && rule.category !== 'REFUND' && rule.category !== 'EXCHANGE') penalty.note = `Amadeus category ${rule.category}`;
  return penalty;
}

/** included["detailed-fare-rules"] is a map keyed by fare basis; accept a list or a single entry too. */
function detailedRulesOf(res: AmPricingResponse): AmDetailedFareRules[] {
  const value = res.included?.['detailed-fare-rules'];
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if ('fareNotes' in value || 'fareBasis' in value) return [value as AmDetailedFareRules];
  return Object.values(value);
}

function fareRulesOf(res: AmPricingResponse, requested: AmFlightOffer): FareRules {
  const offer = res.data?.flightOffers?.[0] ?? requested;
  const currency = offer.fareRules?.currency ?? offer.price.currency;
  // Amadeus segment ids ("40", "41"...) -> position in the trip (1, 2...)
  const segmentIds = offer.itineraries.flatMap((it) => it.segments.map((s) => s.id));
  const positionOf = (id?: string) => (id && segmentIds.includes(id) ? [segmentIds.indexOf(id) + 1] : undefined);
  const detailed = detailedRulesOf(res);

  const penalties = [
    ...(offer.fareRules?.rules ?? requested.fareRules?.rules ?? []).map((rule) => toPenalty(rule, currency)),
    ...detailed.filter((d) => d.fareNotes?.category).map((d) => toPenalty(d.fareNotes!, currency, positionOf(d.segmentId))),
  ];
  const texts = detailed.flatMap((d) =>
    (d.fareNotes?.descriptions ?? []).map((description) => ({
      title: [d.fareBasis, d.name, d.segmentId && `segment ${positionOf(d.segmentId)?.[0] ?? d.segmentId}`, description.descriptionType]
        .filter(Boolean)
        .join(' · '),
      text: description.text ?? '',
    })),
  );
  return { provider: 'amadeus', penalties, texts, raw: res };
}

function orderToBooking(order: AmFlightOrder, raw: unknown): Booking {
  const offer = order.flightOffers?.[0];
  // The Amadeus record locator has originSystemCode "1A" (or "GDS"); others are airline records.
  const records = order.associatedRecords ?? [];
  const isAmadeus = (code?: string) => code === '1A' || code === 'GDS';
  const pnr = (records.find((r) => isAmadeus(r.originSystemCode)) ?? records[0])?.reference;
  const airlinePnr = records.find((r) => r.originSystemCode && !isAmadeus(r.originSystemCode))?.reference;
  const tickets = (order.tickets ?? []).filter((t) => (t.documentType ?? 'ETICKET') === 'ETICKET');
  const issued = tickets.filter((t) => (t.documentStatus ?? 'ISSUED') === 'ISSUED');
  const typeOf = new Map((offer?.travelerPricings ?? []).map((tp) => [tp.travelerId, PASSENGER_TYPE[tp.travelerType] ?? 'ADT']));

  return {
    provider: 'amadeus',
    id: order.id,
    status: issued.length ? 'ticketed' : 'booked',
    providerStatus: issued.length ? 'TICKETED' : 'BOOKED',
    pnr,
    airlinePnr,
    passengers: (order.travelers ?? []).map((t) => ({
      type: typeOf.get(t.id) ?? 'ADT',
      firstName: t.name?.firstName ?? '',
      lastName: t.name?.lastName ?? '',
      ticketNumbers: tickets.filter((tk) => tk.travelerId === t.id && tk.documentNumber).map((tk) => tk.documentNumber!),
    })),
    itineraries: offer ? itinerariesOf(offer) : [],
    price: offer ? toOffer(offer).price : undefined,
    ticketingDeadline: order.ticketingAgreement?.dateTime ?? offer?.lastTicketingDate,
    raw,
  };
}

// ---------- the provider ----------

export class AmadeusProvider implements BookingProvider {
  readonly name = 'amadeus';
  readonly #client: AmadeusClient;

  constructor(client: AmadeusClient) {
    this.#client = client;
  }

  async search(request: SearchRequest): Promise<Offer[]> {
    const { adults, children, infants } = request.passengers;
    const travelers: Array<Record<string, string>> = [];
    for (let i = 0; i < adults; i++) travelers.push({ id: String(travelers.length + 1), travelerType: 'ADULT' });
    for (let i = 0; i < children; i++) travelers.push({ id: String(travelers.length + 1), travelerType: 'CHILD' });
    // Infants sit on an adult's lap: infant n goes with adult n (adults have ids 1..adults).
    for (let i = 0; i < infants; i++) {
      travelers.push({ id: String(travelers.length + 1), travelerType: 'HELD_INFANT', associatedAdultId: String(i + 1) });
    }
    const legIds = request.legs.map((_, i) => String(i + 1));

    const body = {
      ...(this.#client.config.currency ? { currencyCode: this.#client.config.currency } : {}),
      originDestinations: request.legs.map((leg, i) => ({
        id: legIds[i],
        originLocationCode: leg.origin,
        destinationLocationCode: leg.destination,
        departureDateTimeRange: { date: leg.date },
      })),
      travelers,
      sources: ['GDS'],
      searchCriteria: {
        maxFlightOffers: request.maxResults ?? 50,
        flightFilters: {
          ...(request.cabin
            ? { cabinRestrictions: [{ cabin: request.cabin, coverage: 'MOST_SEGMENTS', originDestinationIds: legIds }] }
            : {}),
          ...(request.nonStop ? { connectionRestriction: { maxNumberOfConnections: 0 } } : {}),
        },
      },
    };

    const res = await this.#client.request<{ data?: AmFlightOffer[] }>({
      method: 'POST',
      path: '/v2/shopping/flight-offers',
      headers: { 'X-HTTP-Method-Override': 'GET' },
      body,
    });
    return (res.data ?? []).map(toOffer);
  }

  async price(offer: Offer): Promise<PricedOffer> {
    const res = await this.#client.request<AmPricingResponse>({
      method: 'POST',
      path: '/v1/shopping/flight-offers/pricing',
      body: { data: { type: 'flight-offers-pricing', flightOffers: [offer.raw] } },
    });
    const priced = res.data?.flightOffers?.[0];
    if (!priced) throw new ProviderError(this.name, 'NO_OFFER', 'Pricing returned no flight offer', res);
    const requirements = res.data?.bookingRequirements?.travelerRequirements ?? [];
    return { ...toOffer(priced), priced: true, documentRequired: requirements.some((r) => r.documentRequired) };
  }

  async getFareRules(offer: PricedOffer): Promise<FareRules> {
    // Prices the offer again, asking Amadeus to include the detailed fare rules.
    const res = await this.#client.request<AmPricingResponse>({
      method: 'POST',
      path: '/v1/shopping/flight-offers/pricing?include=detailed-fare-rules',
      body: { data: { type: 'flight-offers-pricing', flightOffers: [offer.raw] } },
    });
    return fareRulesOf(res, offer.raw as AmFlightOffer);
  }

  async book({ offer, passengers, contact }: BookRequest): Promise<Booking> {
    const flightOffer = offer.raw as AmFlightOffer;
    // Give each traveler id in the offer to the next passenger of the same type.
    const queues: Record<PassengerType, NumberedPassenger[]> = { ADT: [], CHD: [], INF: [] };
    for (const p of numberPassengers(passengers)) queues[p.type].push(p);
    const travelers = (flightOffer.travelerPricings ?? []).map((tp) => {
      const type = PASSENGER_TYPE[tp.travelerType] ?? 'ADT';
      const passenger = queues[type].shift();
      if (!passenger) throw new ProviderError(this.name, 'PASSENGER_MISMATCH', `No ${type} passenger for traveler ${tp.travelerId}`);
      return toTraveler(tp.travelerId, passenger, contact);
    });

    const res = await this.#client.request<{ data: AmFlightOrder }>({
      method: 'POST',
      path: '/v1/booking/flight-orders',
      body: {
        data: {
          type: 'flight-order',
          flightOffers: [flightOffer],
          travelers,
          contacts: [
            {
              addresseeName: { firstName: contact.firstName, lastName: contact.lastName },
              purpose: 'STANDARD',
              emailAddress: contact.email,
              phones: [{ deviceType: 'MOBILE', countryCallingCode: contact.phoneCountryCode, number: contact.phone }],
            },
          ],
        },
      },
    });
    return orderToBooking(res.data, res);
  }

  async issueTicket(bookingId: string): Promise<Booking> {
    const res = await this.#client.request<{ data: AmFlightOrder }>({
      method: 'POST',
      path: `${orderPath(bookingId)}/issuance`,
      body: { data: { formOfPayments: [{ other: { method: this.#client.config.paymentMethod } }] } },
    });
    return orderToBooking(res.data, res);
  }

  async getBooking(bookingId: string): Promise<Booking> {
    const res = await this.#client.request<{ data: AmFlightOrder }>({ method: 'GET', path: orderPath(bookingId) });
    return orderToBooking(res.data, res);
  }

  async cancel(bookingId: string): Promise<CancelResult> {
    await this.#client.request<null>({ method: 'DELETE', path: orderPath(bookingId) });
    return { provider: this.name, id: bookingId, status: 'cancelled', raw: null };
  }
}
