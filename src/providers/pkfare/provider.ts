// PKFare implementation of the booking flow:
//   search       -> Shopping V10
//   price        -> PrecisePricing V12
//   book         -> PreciseBooking V8
//   issueTicket  -> OrderPricing V6, then Ticketing, then OrderDetail V14
//   getBooking   -> OrderDetail V14
//   cancel       -> CancelOrder
// API docs: docs/pkfare/API Docs/API Reference/Air ticket booking APIs/

import { ProviderError } from '../../booking/errors.ts';
import { numberPassengers } from '../../booking/passengers.ts';
import type {
  BookRequest,
  Booking,
  BookingProvider,
  BookingStatus,
  CancelResult,
  Itinerary,
  Offer,
  PassengerCounts,
  PassengerType,
  Price,
  PricedOffer,
  SearchRequest,
  Segment,
} from '../../booking/types.ts';
import type { PkfareClient } from './client.ts';

// ---------- PKFare wire types (only the fields this app uses) ----------

export interface PkSegment {
  segmentId: string;
  airline: string;
  flightNum: string;
  equipment?: string;
  cabinClass?: string;
  bookingCode: string;
  availabilityCount?: number;
  departure: string;
  arrival: string;
  flightTime?: number;
  opFltAirline?: string | null;
  strDepartureDate: string;
  strDepartureTime: string;
  strArrivalDate: string;
  strArrivalTime: string;
}

export interface PkFlight {
  flightId: string;
  journeyTime?: number;
  /** Shopping and booking responses spell it "segmengtIds", pricing uses "segmentIds". */
  segmengtIds?: string[];
  segmentIds?: string[];
  lastTktTime?: string | null;
  latestTktTime?: string | null;
}

type TagMap = Record<string, Array<{ tagCode: string; tagName?: string }>>;

export interface PkSolution {
  solutionId: string;
  solutionKey?: string;
  fareType?: string;
  currency: string;
  adtFare: number;
  adtTax: number;
  chdFare?: number | null;
  chdTax?: number | null;
  infFare?: number | null;
  infTax?: number | null;
  tktFee?: number | null;
  platformServiceFee?: number | null;
  merchantFee?: number | null;
  platingCarrier?: string;
  adults?: number;
  children?: number;
  infants?: number;
  /** journey_0: [flightId], journey_1: [flightId] */
  journeys: Record<string, string[]>;
  brandFare?: string | null;
  multiTags?: TagMap | null;
  bookingWithoutCard?: number;
}

interface PkFlightData {
  solution?: PkSolution;
  solutions?: PkSolution[];
  flights?: PkFlight[];
  segments?: PkSegment[];
}

/** What a PKFare offer keeps in `raw`: the solution with only its own flights and segments. */
export interface PkOfferRaw {
  solution: PkSolution;
  flights: PkFlight[];
  segments: PkSegment[];
}

interface PkOrderSegment {
  airline: string;
  flightNum: string;
  equipment?: string;
  cabinClass?: string;
  bookingCode?: string;
  departure: string;
  arrival: string;
  departureDate: string;
  departureTime: string;
  arrivalDate: string;
  arrivalTime: string;
  flightTime?: number;
}

interface PkOrder {
  orderNum: string;
  orderStatus?: string;
  pnr?: string;
  airPnr?: string;
  lastTktTime?: string;
  passengers?: Array<{ firstName: string; lastName: string; psgType: PassengerType; ticketNum?: string | null }>;
  journeys?: Array<{ journeyTime?: number; segments: PkOrderSegment[] }>;
  solutions?: PkSolution[];
}

// ---------- mapping helpers ----------

const CABIN_NAMES: Record<string, string> = {
  ECONOMY: 'Economy',
  PREMIUM_ECONOMY: 'PremiumEconomy',
  BUSINESS: 'Business',
  FIRST: 'First',
};

/** PKFare order status -> normalized status. See "Order Status Explanation". */
const STATUS: Record<string, BookingStatus> = {
  TO_BE_RSV: 'pending',
  TO_BE_PAID: 'booked',
  ISS_PRC: 'ticketing',
  ISSED: 'ticketed',
  RSV_FAIL: 'failed',
  CLOSED: 'cancelled',
  CNCL: 'cancelled',
  CNCL_TO_BE_REIM: 'cancelled',
  CNCL_REIMED: 'cancelled',
};

const num = (value: unknown) => Number(value) || 0;
const round2 = (value: number) => Math.round(value * 100) / 100;

function journeyKeys(solution: PkSolution): string[] {
  return Object.keys(solution.journeys ?? {})
    .filter((key) => /^journey_\d+$/.test(key))
    .sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]));
}

function segmentIdsOf(flight: PkFlight): string[] {
  return flight.segmentIds ?? flight.segmengtIds ?? [];
}

/** The flights and segments of each journey of a solution, in order. */
function journeysOf(raw: PkOfferRaw): Array<{ flights: PkFlight[]; segments: PkSegment[] }> {
  const flights = new Map(raw.flights.map((f) => [f.flightId, f]));
  const segments = new Map(raw.segments.map((s) => [s.segmentId, s]));
  return journeyKeys(raw.solution).map((key) => {
    const journeyFlights = raw.solution.journeys[key].map((id) => flights.get(id)).filter((f): f is PkFlight => !!f);
    const journeySegments = journeyFlights
      .flatMap(segmentIdsOf)
      .map((id) => segments.get(id))
      .filter((s): s is PkSegment => !!s);
    return { flights: journeyFlights, segments: journeySegments };
  });
}

/** Keeps only the flights and segments that belong to this solution. */
function rawFor(solution: PkSolution, data: PkFlightData): PkOfferRaw {
  const all: PkOfferRaw = { solution, flights: data.flights ?? [], segments: data.segments ?? [] };
  const journeys = journeysOf(all);
  return { solution, flights: journeys.flatMap((j) => j.flights), segments: journeys.flatMap((j) => j.segments) };
}

function toSegment(s: PkSegment): Segment {
  return {
    carrier: s.airline,
    flightNumber: s.flightNum,
    origin: s.departure,
    destination: s.arrival,
    departure: `${s.strDepartureDate}T${s.strDepartureTime}`,
    arrival: `${s.strArrivalDate}T${s.strArrivalTime}`,
    cabin: s.cabinClass,
    bookingClass: s.bookingCode,
    operatingCarrier: s.opFltAirline || undefined,
    aircraft: s.equipment,
    durationMinutes: s.flightTime,
  };
}

/** Price breakdown as documented in "Price Breakdown Explanation". */
export function pkfareTotal(solution: PkSolution, pax: PassengerCounts): Price {
  const fee = num(solution.tktFee);
  const base = num(solution.adtFare) * pax.adults + num(solution.chdFare) * pax.children + num(solution.infFare) * pax.infants;
  const taxes = num(solution.adtTax) * pax.adults + num(solution.chdTax) * pax.children + num(solution.infTax) * pax.infants;
  const total =
    base + taxes + fee * (pax.adults + pax.children + pax.infants) + num(solution.platformServiceFee) + num(solution.merchantFee);
  return { total: round2(total), base: round2(base), taxes: round2(taxes), currency: solution.currency };
}

function countsOf(solution: PkSolution, fallback?: PassengerCounts): PassengerCounts {
  return {
    adults: solution.adults ?? fallback?.adults ?? 1,
    children: solution.children ?? fallback?.children ?? 0,
    infants: solution.infants ?? fallback?.infants ?? 0,
  };
}

function toOffer(raw: PkOfferRaw, pax: PassengerCounts): Offer {
  const journeys = journeysOf(raw);
  const itineraries: Itinerary[] = journeys.map((j) => ({
    durationMinutes: j.flights[0]?.journeyTime,
    segments: j.segments.map(toSegment),
  }));
  const seats = raw.segments.map((s) => s.availabilityCount).filter((n): n is number => typeof n === 'number');
  const deadline = raw.flights.map((f) => f.latestTktTime ?? f.lastTktTime).find(Boolean);
  return {
    id: raw.solution.solutionId,
    provider: 'pkfare',
    itineraries,
    price: pkfareTotal(raw.solution, pax),
    passengers: pax,
    validatingCarrier: raw.solution.platingCarrier,
    lastTicketingDate: deadline ?? undefined,
    seatsLeft: seats.length ? Math.min(...seats) : undefined,
    raw,
  };
}

/** The journey shape PrecisePricing and PreciseBooking expect, built from the offer's segments. */
function journeysForRequest(raw: PkOfferRaw) {
  return Object.fromEntries(
    journeysOf(raw).map((j, i) => [
      `journey_${i}`,
      j.segments.map((s) => ({
        airline: s.airline,
        flightNum: s.flightNum,
        arrival: s.arrival,
        arrivalDate: s.strArrivalDate,
        arrivalTime: s.strArrivalTime,
        departure: s.departure,
        departureDate: s.strDepartureDate,
        departureTime: s.strDepartureTime,
        bookingCode: s.bookingCode,
      })),
    ]),
  );
}

function hasTags(tags: TagMap | null | undefined): tags is TagMap {
  return !!tags && Object.keys(tags).length > 0;
}

/** Selected tags, as PrecisePricing expects them: each tag is a required match. */
function tagsForPricing(tags: TagMap): Record<string, Array<{ tagCode: string; constraintType: number }>> {
  return Object.fromEntries(
    Object.entries(tags).map(([type, list]) => [type, list.map((t) => ({ tagCode: t.tagCode, constraintType: 1 }))]),
  );
}

function tagsForBooking(tags: TagMap | null | undefined): Record<string, Array<{ tagCode: string }>> {
  if (!hasTags(tags)) return {};
  return Object.fromEntries(Object.entries(tags).map(([type, list]) => [type, list.map((t) => ({ tagCode: t.tagCode }))]));
}

function orderToBooking(order: PkOrder, raw: unknown): Booking {
  const passengers = (order.passengers ?? []).map((p) => ({
    type: p.psgType,
    firstName: p.firstName,
    lastName: p.lastName,
    ticketNumbers: (p.ticketNum ?? '').split('/').map((t) => t.trim()).filter(Boolean),
  }));
  const pax: PassengerCounts = {
    adults: passengers.filter((p) => p.type === 'ADT').length,
    children: passengers.filter((p) => p.type === 'CHD').length,
    infants: passengers.filter((p) => p.type === 'INF').length,
  };
  const solution = order.solutions?.[0];
  return {
    provider: 'pkfare',
    id: order.orderNum,
    status: STATUS[order.orderStatus ?? ''] ?? 'other',
    providerStatus: order.orderStatus,
    pnr: order.pnr || undefined,
    airlinePnr: order.airPnr || undefined,
    passengers,
    itineraries: (order.journeys ?? []).map((j) => ({
      durationMinutes: j.journeyTime,
      segments: j.segments.map((s) => ({
        carrier: s.airline,
        flightNumber: s.flightNum,
        origin: s.departure,
        destination: s.arrival,
        departure: `${s.departureDate}T${s.departureTime}`,
        arrival: `${s.arrivalDate}T${s.arrivalTime}`,
        cabin: s.cabinClass,
        bookingClass: s.bookingCode,
        aircraft: s.equipment,
        durationMinutes: s.flightTime,
      })),
    })),
    price: solution ? pkfareTotal(solution, pax) : undefined,
    ticketingDeadline: order.lastTktTime || undefined,
    raw,
  };
}

// ---------- the provider ----------

export class PkfareProvider implements BookingProvider {
  readonly name = 'pkfare';
  readonly #client: PkfareClient;

  constructor(client: PkfareClient) {
    this.#client = client;
  }

  async search(request: SearchRequest): Promise<Offer[]> {
    const { adults, children, infants } = request.passengers;
    const data = await this.#client.post<PkFlightData>(
      '/json/shoppingV10',
      {
        search: {
          adults,
          children,
          infants,
          nonstop: request.nonStop ? 1 : 0,
          airline: '',
          solutions: request.maxResults ?? 0,
          searchAirLegs: request.legs.map((leg) => ({
            cabinClass: request.cabin ? CABIN_NAMES[request.cabin] : '',
            origin: leg.origin,
            destination: leg.destination,
            departureDate: leg.date,
          })),
        },
      },
      'authentication',
    );
    const offers = (data?.solutions ?? []).map((solution) => toOffer(rawFor(solution, data), request.passengers));
    return request.maxResults ? offers.slice(0, request.maxResults) : offers;
  }

  async price(offer: Offer): Promise<PricedOffer> {
    const raw = offer.raw as PkOfferRaw;
    const { solution } = raw;
    const pricing: Record<string, unknown> = {
      journeys: journeysForRequest(raw),
      adults: offer.passengers.adults,
      children: offer.passengers.children,
      infants: offer.passengers.infants,
      solutionId: solution.solutionId,
    };
    if (solution.solutionKey) pricing.solutionKey = solution.solutionKey;
    if (solution.brandFare) pricing.brandFare = solution.brandFare;
    if (hasTags(solution.multiTags)) pricing.multiTags = tagsForPricing(solution.multiTags);

    const data = await this.#client.post<PkFlightData>('/json/precisePricing_V12', { pricing });
    if (!data?.solution) throw new ProviderError(this.name, 'NO_SOLUTION', 'PrecisePricing returned no solution', data);
    const priced = toOffer(rawFor(data.solution, data), countsOf(data.solution, offer.passengers));
    return {
      ...priced,
      priced: true,
      // bookingWithoutCard: 0 = travel document needed to book, 1 = not needed
      documentRequired: data.solution.bookingWithoutCard !== 1,
    };
  }

  async book({ offer, passengers, contact }: BookRequest): Promise<Booking> {
    const raw = offer.raw as PkOfferRaw;
    const { solution } = raw;
    const booking = {
      passengers: numberPassengers(passengers).map((p) => ({
        passengerIndex: p.index,
        birthday: p.dateOfBirth,
        firstName: p.firstName,
        lastName: p.lastName,
        nationality: p.nationality,
        psgType: p.type,
        sex: p.gender,
        ...(p.document ? { cardType: 'P', cardNum: p.document.number, cardExpiredDate: p.document.expiryDate } : {}),
        ...(p.adultIndex ? { associatedPassengerIndex: p.adultIndex } : {}),
      })),
      solution: {
        solutionId: solution.solutionId,
        fareType: solution.fareType,
        adtFare: num(solution.adtFare),
        adtTax: num(solution.adtTax),
        chdFare: num(solution.chdFare),
        chdTax: num(solution.chdTax),
        infFare: num(solution.infFare),
        infTax: num(solution.infTax),
        ...(solution.brandFare ? { brandFare: solution.brandFare } : {}),
        multiTags: tagsForBooking(solution.multiTags),
        journeys: journeysForRequest(raw),
      },
      contact: {
        name: `${contact.firstName}${contact.lastName}`,
        email: contact.email,
        telCode: contact.phoneCountryCode,
        mobile: contact.phone,
      },
    };

    const data = await this.#client.post<PkFlightData & { orderNum: string; pnr?: string }>('/json/preciseBooking_V8', {
      booking,
    });
    const booked = data.solution ? toOffer(rawFor(data.solution, data), offer.passengers) : offer;
    return {
      provider: this.name,
      id: data.orderNum,
      status: 'booked',
      pnr: data.pnr || undefined,
      passengers: passengers.map((p) => ({ type: p.type, firstName: p.firstName, lastName: p.lastName, ticketNumbers: [] })),
      itineraries: booked.itineraries,
      price: booked.price,
      ticketingDeadline: booked.lastTicketingDate,
      raw: data,
    };
  }

  async issueTicket(orderNum: string): Promise<Booking> {
    // OrderPricing is mandatory before Ticketing: it checks the PNR and price are still valid.
    const orderPricing = await this.#client.post<{ orderResult?: { pnr?: string } }>('/json/orderPricingV6', {
      orderPricing: { orderNum },
    });
    const pnr = orderPricing?.orderResult?.pnr;
    const ticketing = await this.#client.post<{ payAmount?: number }>(
      '/json/ticketing',
      { ticketing: { orderNum, ...(pnr ? { PNR: pnr } : {}) } },
      'authentication',
    );
    // Tickets are issued in the background; read the order to show its new status.
    try {
      const booking = await this.getBooking(orderNum);
      return { ...booking, raw: { orderPricing, ticketing, orderDetail: booking.raw } };
    } catch {
      return {
        provider: this.name,
        id: orderNum,
        status: 'ticketing',
        pnr,
        passengers: [],
        itineraries: [],
        raw: { orderPricing, ticketing },
      };
    }
  }

  async getBooking(orderNum: string): Promise<Booking> {
    const data = await this.#client.post<{ originOrder?: PkOrder } & Partial<PkOrder>>('/json/orderDetail/V14', {
      data: { orderNum, includeFields: 'passengers,journeys,solutions' },
    });
    // V12+ wraps the order in originOrder; older examples in the docs return it directly in data.
    const order = data?.originOrder ?? data ?? {};
    return orderToBooking({ ...order, orderNum: order.orderNum ?? orderNum }, data);
  }

  async cancel(orderNum: string): Promise<CancelResult> {
    const data = await this.#client.post<unknown>('/json/cancel', { cancel: { orderNum } });
    return { provider: this.name, id: orderNum, status: 'cancelled', raw: data ?? null };
  }
}
