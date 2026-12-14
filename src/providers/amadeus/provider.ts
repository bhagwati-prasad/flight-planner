// Amadeus (Enterprise) implementation of the booking flow:
//   search       -> POST /v2/shopping/flight-offers
//   price        -> POST /v1/shopping/flight-offers/pricing
//   book         -> POST /v1/booking/flight-orders
//   issueTicket  -> POST /v1/booking/flight-orders/{id}/issuance
//   getBooking   -> GET  /v1/booking/flight-orders/{id}
//   cancel       -> DELETE /v1/booking/flight-orders/{id}
//   getBooking by record locator -> GET /v1/booking/flight-orders/by-reference
//   getQueue     -> GET /v1/office/queues/{queue-id} (Queue List)
//   getFareRules -> POST /v1/shopping/flight-offers/pricing?include=detailed-fare-rules
//   getAncillaries -> POST /v1/shopping/flight-offers/pricing?include=bags, and POST /v1/shopping/seatmaps
//                     (SeatMap Display: the spec in docs/ is the public Self-Service one)
// API specs: docs/amadeus-api/

import { ProviderError, ValidationError } from '../../booking/errors.ts';
import { numberPassengers, type NumberedPassenger } from '../../booking/passengers.ts';
import type {
  AncillaryOption,
  BookedAncillary,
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
  QueuedBooking,
  QueueQuery,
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

interface AmBagAllowance {
  quantity?: number;
  weight?: number;
  weightUnit?: string;
}

interface AmTravelerPricing {
  travelerId: string;
  travelerType: string;
  fareDetailsBySegment?: Array<{
    segmentId: string;
    cabin?: string;
    class?: string;
    additionalServices?: {
      chargeableCheckedBags?: AmBagAllowance;
      chargeableSeat?: { id?: string; number?: string };
      chargeableSeatNumber?: string;
    };
  }>;
}

/** A bag option from pricing with include=bags. */
interface AmBag extends AmBagAllowance {
  name?: string;
  price?: { amount?: string; currencyCode?: string };
  bookableByItinerary?: boolean;
  segmentIds?: string[];
  travelerIds?: string[];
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

/** One seat map of SeatMap Display: a segment's decks and seats. */
interface AmSeatMap {
  segmentId?: string;
  decks?: Array<{
    seats?: Array<{
      number: string;
      cabin?: string;
      characteristicsCodes?: string[];
      travelerPricing?: Array<{
        travelerId: string;
        seatAvailabilityStatus?: string;
        price?: { currency?: string; total?: string };
      }>;
    }>;
  }>;
}

/** What a seat option keeps in `raw` for booking. */
interface AmSeatRaw {
  segmentId: string;
  number: string;
  /** Travelers the seat is open to. */
  availableFor: string[];
}

interface AmPricingResponse {
  data?: {
    flightOffers?: AmFlightOffer[];
    bookingRequirements?: { travelerRequirements?: Array<{ documentRequired?: boolean }> };
  };
  included?: {
    'detailed-fare-rules'?: Record<string, AmDetailedFareRules> | AmDetailedFareRules[];
    bags?: Record<string, AmBag>;
  };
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

function bagDescription(bag: AmBagAllowance): string {
  const weight = bag.weight ? `${bag.weight}${bag.weightUnit ?? 'KG'}` : '';
  if (bag.quantity) return `${bag.quantity} extra checked bag${bag.quantity > 1 ? 's' : ''}${weight ? ` (${weight})` : ''}`;
  return `Extra checked bag ${weight}`.trim();
}

/** included.bags -> one option per bag choice. */
function bagOptions(res: AmPricingResponse, offer: AmFlightOffer): AncillaryOption[] {
  const segmentIds = offer.itineraries.flatMap((it) => it.segments.map((s) => s.id));
  return Object.entries(res.included?.bags ?? {}).map(([key, bag]) => ({
    id: `bag-${key}`,
    type: 'BAG' as const,
    description: bagDescription(bag),
    price: { amount: Number(bag.price?.amount ?? 0), currency: bag.price?.currencyCode ?? offer.price.currency },
    segments: (bag.segmentIds ?? []).map((id) => segmentIds.indexOf(id) + 1).filter((n) => n > 0),
    raw: { key, bag },
  }));
}

/** Seat characteristic codes worth showing, in plain words (the rest are in the raw seat map). */
const SEAT_TRAITS: Record<string, string> = {
  W: 'window',
  A: 'aisle',
  '9': 'middle',
  E: 'exit row',
  L: 'extra legroom',
  K: 'bulkhead',
  O: 'preferred',
  '1A_AQC_PREMIUM_SEAT': 'premium',
  '1A': 'no infants',
  IE: 'not for children',
};

/** SeatMap Display -> one option per seat and segment. A seat is available if any traveler may take it. */
export function seatOptions(maps: AmSeatMap[], offer: AmFlightOffer): AncillaryOption[] {
  const segmentIds = offer.itineraries.flatMap((it) => it.segments.map((s) => s.id));
  const options: AncillaryOption[] = [];
  for (const map of maps) {
    const position = segmentIds.indexOf(map.segmentId ?? '') + 1;
    for (const seat of (map.decks ?? []).flatMap((d) => d.seats ?? [])) {
      const pricings = seat.travelerPricing ?? [];
      const open = pricings.filter((tp) => tp.seatAvailabilityStatus === 'AVAILABLE');
      const price = open.find((tp) => tp.price?.total)?.price;
      const traits = (seat.characteristicsCodes ?? []).map((c) => SEAT_TRAITS[c]).filter(Boolean);
      const match = seat.number.match(/^(\d+)([A-Z]+)$/);
      options.push({
        id: `seat-${map.segmentId}-${seat.number}`,
        type: 'SEAT',
        description: `Seat ${seat.number}${traits.length ? ` (${traits.join(', ')})` : ''}`,
        // No price on an available seat means it is free.
        price: { amount: Number(price?.total ?? 0), currency: price?.currency ?? offer.price.currency },
        segments: position ? [position] : [],
        seat: { number: seat.number, row: match?.[1] ?? '', column: match?.[2] ?? '', available: open.length > 0, characteristics: traits },
        raw: { segmentId: map.segmentId ?? '', number: seat.number, availableFor: open.map((tp) => tp.travelerId) } satisfies AmSeatRaw,
      });
    }
  }
  return options;
}

/** One PNR from Queue List. The spec's schema has lists where its example has single objects. */
interface AmQueuedPnr {
  id?: string;
  creation?: { dateTime?: string; datetime?: string };
  travelers?: OneOrMany<{ names?: OneOrMany<{ firstName?: string; lastName?: string }> }>;
  products?: OneOrMany<{
    airSegment?: {
      segment?: {
        carrierCode?: string;
        number?: string;
        departure?: { iataCode?: string; localDateTime?: string };
        arrival?: { iataCode?: string; localDateTime?: string };
      };
    };
  }>;
  originLocationCode?: string;
  destinationLocationCode?: string;
}

type OneOrMany<T> = T | T[];

function many<T>(value: OneOrMany<T> | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Queue List entries -> queued bookings. The id is "PNR-creation date", e.g. "ABC123-2019-10-05". */
export function queuedBookings(items: AmQueuedPnr[]): QueuedBooking[] {
  return items.map((item) => {
    const segments = many(item.products)
      .map((p) => p.airSegment?.segment)
      .filter((s) => !!s);
    const flights = segments.map((s) =>
      [`${s.carrierCode ?? ''}${s.number ?? ''}`, s.departure?.iataCode && s.arrival?.iataCode ? `${s.departure.iataCode}→${s.arrival.iataCode}` : '', s.departure?.localDateTime?.slice(0, 16) ?? '']
        .filter(Boolean)
        .join(' '),
    );
    const first = segments[0]?.departure?.iataCode;
    const last = segments.at(-1)?.arrival?.iataCode;
    const origin = item.originLocationCode ?? first;
    const destination = item.destinationLocationCode ?? last;
    return {
      pnr: String(item.id ?? '').split('-')[0],
      createdAt: item.creation?.dateTime ?? item.creation?.datetime,
      passengers: many(item.travelers)
        .flatMap((t) => many(t.names))
        .map((n) => `${n.firstName ?? ''} ${n.lastName ?? ''}`.trim())
        .filter(Boolean),
      ...(origin && destination ? { route: `${origin}→${destination}` } : {}),
      flights,
      raw: item,
    };
  });
}

/** Bags and seats already in an order, from each traveler's additionalServices. */
function bookedExtras(order: AmFlightOrder, offer: AmFlightOffer): BookedAncillary[] {
  const names = new Map((order.travelers ?? []).map((t) => [t.id, `${t.name?.firstName ?? ''} ${t.name?.lastName ?? ''}`.trim()]));
  const segmentIds = offer.itineraries.flatMap((it) => it.segments.map((s) => s.id));
  const extras = new Map<string, BookedAncillary>();
  for (const tp of offer.travelerPricings ?? []) {
    const passenger = names.get(tp.travelerId) || `Traveler ${tp.travelerId}`;
    for (const fd of tp.fareDetailsBySegment ?? []) {
      const position = segmentIds.indexOf(fd.segmentId) + 1;
      const bags = fd.additionalServices?.chargeableCheckedBags;
      if (bags) {
        // The same bag on several segments is one item.
        const description = bagDescription(bags);
        const key = `${tp.travelerId}|BAG|${description}`;
        const item = extras.get(key) ?? { passenger, type: 'BAG', description, segments: [] };
        item.segments!.push(position);
        extras.set(key, item);
      }
      const seat = fd.additionalServices?.chargeableSeat?.number ?? fd.additionalServices?.chargeableSeatNumber;
      if (seat) extras.set(`${tp.travelerId}|SEAT|${fd.segmentId}`, { passenger, type: 'SEAT', description: `Seat ${seat}`, segments: [position] });
    }
  }
  return [...extras.values()];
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
  const extras = offer ? bookedExtras(order, offer) : [];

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
    ...(extras.length ? { ancillaries: extras } : {}),
    raw,
  };
}

// ---------- the provider ----------

export class AmadeusProvider implements BookingProvider {
  readonly name = 'amadeus';
  // Orders without contacts[0].address fail with 32171 "MANDATORY DATA MISSING: address needed".
  readonly contactAddressRequired = true;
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

  async getAncillaries(offer: PricedOffer): Promise<AncillaryOption[]> {
    // Bags come with pricing (include=bags), seats from SeatMap Display. Ask both and use what
    // answers: some flights have no seat map.
    const flightOffer = offer.raw as AmFlightOffer;
    const [bags, seats] = await Promise.allSettled([
      this.#client.request<AmPricingResponse>({
        method: 'POST',
        path: '/v1/shopping/flight-offers/pricing?include=bags',
        body: { data: { type: 'flight-offers-pricing', flightOffers: [flightOffer] } },
      }),
      this.#client.request<{ data?: AmSeatMap[] }>({
        method: 'POST',
        path: '/v1/shopping/seatmaps',
        headers: { 'X-HTTP-Method-Override': 'GET' },
        body: { data: [flightOffer] },
      }),
    ]);
    if (bags.status === 'rejected' && seats.status === 'rejected') throw bags.reason;
    return [
      ...(bags.status === 'fulfilled' ? bagOptions(bags.value, flightOffer) : []),
      ...(seats.status === 'fulfilled' ? seatOptions(seats.value.data ?? [], flightOffer) : []),
    ];
  }

  async book({ offer, passengers, contact }: BookRequest): Promise<Booking> {
    let flightOffer = structuredClone(offer.raw as AmFlightOffer);
    // Give each traveler id in the offer to the next passenger of the same type.
    const queues: Record<PassengerType, NumberedPassenger[]> = { ADT: [], CHD: [], INF: [] };
    for (const p of numberPassengers(passengers)) queues[p.type].push(p);
    const assigned = (flightOffer.travelerPricings ?? []).map((tp) => {
      const type = PASSENGER_TYPE[tp.travelerType] ?? 'ADT';
      const passenger = queues[type].shift();
      if (!passenger) throw new ProviderError(this.name, 'PASSENGER_MISMATCH', `No ${type} passenger for traveler ${tp.travelerId}`);
      return { travelerPricing: tp, passenger };
    });

    // Chosen bags and seats go into each traveler's fareDetailsBySegment, then the offer is priced again.
    let hasExtras = false;
    for (const { travelerPricing, passenger } of assigned) {
      for (const option of passenger.ancillaries ?? []) {
        if (option.type === 'SEAT') {
          const { segmentId, number, availableFor } = option.raw as AmSeatRaw;
          if (!availableFor.includes(travelerPricing.travelerId)) {
            throw new ValidationError(`Seat ${number} is not available for ${passenger.firstName} ${passenger.lastName}`);
          }
          const details = travelerPricing.fareDetailsBySegment?.find((d) => d.segmentId === segmentId);
          if (!details) throw new ValidationError(`Seat ${number} is for a segment that is not in this offer`);
          details.additionalServices = { ...details.additionalServices, chargeableSeat: { number } };
          hasExtras = true;
          continue;
        }
        const { bag } = option.raw as { bag: AmBag };
        if (bag.travelerIds?.length && !bag.travelerIds.includes(travelerPricing.travelerId)) {
          throw new ValidationError(`${option.description} is not offered for ${passenger.firstName} ${passenger.lastName}`);
        }
        const quantityOrWeight: AmBagAllowance =
          bag.quantity !== undefined ? { quantity: bag.quantity } : { weight: bag.weight, weightUnit: bag.weightUnit };
        for (const details of travelerPricing.fareDetailsBySegment ?? []) {
          if (bag.segmentIds?.length && !bag.segmentIds.includes(details.segmentId)) continue;
          details.additionalServices = { ...details.additionalServices, chargeableCheckedBags: quantityOrWeight };
          hasExtras = true;
        }
      }
    }
    if (hasExtras) {
      const repriced = await this.#client.request<AmPricingResponse>({
        method: 'POST',
        path: '/v1/shopping/flight-offers/pricing',
        body: { data: { type: 'flight-offers-pricing', flightOffers: [flightOffer] } },
      });
      const confirmed = repriced.data?.flightOffers?.[0];
      if (!confirmed) throw new ProviderError(this.name, 'NO_OFFER', 'Pricing with the chosen extras returned no flight offer', repriced);
      flightOffer = confirmed;
    }
    const travelers = assigned.map(({ travelerPricing, passenger }) => toTraveler(travelerPricing.travelerId, passenger, contact));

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
              // Same field names as the spec: lines, postalCode, cityName, countryCode.
              ...(contact.address ? { address: contact.address } : {}),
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
    // A 6-character record locator (e.g. from a queue) is looked up by reference;
    // flight-order ids are much longer.
    if (/^[A-Z0-9]{6}$/i.test(bookingId)) {
      const reference = bookingId.toUpperCase();
      const res = await this.#client.request<{ data?: AmFlightOrder[] }>({
        method: 'GET',
        path: `/v1/booking/flight-orders/by-reference?reference=${reference}&originSystemCode=GDS`,
      });
      const order = res.data?.[0];
      if (!order) throw new ProviderError(this.name, 'NOT_FOUND', `No flight order for record locator ${reference}`, res);
      return orderToBooking(order, res);
    }
    const res = await this.#client.request<{ data: AmFlightOrder }>({ method: 'GET', path: orderPath(bookingId) });
    return orderToBooking(res.data, res);
  }

  async getQueue(queueId: string, query: QueueQuery = {}): Promise<QueuedBooking[]> {
    // The spec's operation is GET /office/queues/{queue-id} on .../v1 (its example's self link
    // shows /v1/queue-list/pnr?queueNumber=, which this does not use).
    const params = new URLSearchParams();
    if (query.max) params.set('max', String(query.max));
    if (query.category !== undefined) params.set('category', String(query.category));
    if (query.officeId) params.set('officeId', query.officeId);
    const search = params.size ? `?${params}` : '';
    const res = await this.#client.request<{ data?: AmQueuedPnr[] }>({
      method: 'GET',
      path: `/v1/office/queues/${encodeURIComponent(queueId)}${search}`,
    });
    return queuedBookings(res.data ?? []);
  }

  async cancel(bookingId: string): Promise<CancelResult> {
    await this.#client.request<null>({ method: 'DELETE', path: orderPath(bookingId) });
    return { provider: this.name, id: bookingId, status: 'cancelled', raw: null };
  }
}
