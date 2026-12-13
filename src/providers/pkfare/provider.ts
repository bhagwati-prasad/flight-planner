// PKFare implementation of the booking flow:
//   search       -> Shopping V10
//   price        -> PrecisePricing V12
//   book         -> PreciseBooking V8
//   issueTicket  -> OrderPricing V6, then Ticketing, then OrderDetail V14
//   getBooking   -> OrderDetail V14
//   cancel       -> CancelOrder
//   getFareRules -> miniRuleMap from PrecisePricing, plus Penalty V4 text
//   getAncillaries -> AncillaryPricing V7 (bags and seats); chosen ones go into PreciseBooking
// API docs: docs/pkfare/API Docs/API Reference/Air ticket booking APIs/

import { ProviderError } from '../../booking/errors.ts';
import { numberPassengers, type NumberedPassenger } from '../../booking/passengers.ts';
import type {
  AncillaryOption,
  BookedAncillary,
  BookRequest,
  Booking,
  BookingProvider,
  BookingStatus,
  CancelResult,
  FareRules,
  FareRuleText,
  Itinerary,
  Offer,
  PassengerCounts,
  PassengerType,
  PenaltyRule,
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
  miniRuleMap?: PkMiniRuleMap | null;
  otherFareRules?: Partial<Record<PassengerType, Array<{ segmentIndexList?: number[]; detail?: string[] }>>> | null;
}

/** One time window of a mini rule, e.g. from 365 days to 7 days before departure. */
interface PkMiniRuleCondition {
  timeFrom?: number;
  timeFromUnit?: string;
  timeTo?: number;
  timeToUnit?: string;
  isPermitted?: number;
  feeType?: string;
  feeValue?: number;
  currency?: string;
}

interface PkMiniRule {
  /** 0 refund, 1 no-show refund, 2 change, 3 no-show change */
  penaltyType: number;
  /** 0 nothing used yet, 1 outbound used, 2 any time */
  when?: number;
  /** 0 not allowed, 1 allowed, 2 depends on the airline. The examples spell it "isPermited". */
  isPermitted?: number;
  isPermited?: number;
  remark?: string;
  conditions?: PkMiniRuleCondition[];
}

/** Penalty rules from PrecisePricing, per passenger type and group of segments. */
type PkMiniRuleMap = Partial<Record<PassengerType, Array<{ segmentIndex?: number[]; miniRules?: PkMiniRule[] }>>>;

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

/** A segment as the ancillary APIs describe it. */
interface PkAncillarySegment {
  airline: string;
  flightNum: string;
  departure: string;
  departureDate: string;
  departureTime?: string;
  arrival: string;
  arrivalDate: string;
  arrivalTime?: string;
  bookingCode?: string;
  segmentKey?: string;
}

interface PkBaggage {
  ancillaryKey?: string;
  /** The booking response examples call the key ancillaryId. */
  ancillaryId?: string;
  payBaggageType: number | string;
  baggagePiece: number | string;
  baggageWeight: string;
  baggageCurrency: string;
  baggagePrice: number | string;
  description?: string;
  ancillaryJourneys?: PkAncillarySegment[];
  segments?: PkAncillarySegment[];
}

interface PkSeat {
  ancillaryKey?: string;
  ancillaryId?: string;
  seatName: string;
  column: string;
  row: string;
  seatCategory?: string;
  available?: string | boolean;
  seatCurrency: string;
  seatPrice: number | string;
  characteristics?: string[];
  ancillarySegment?: PkAncillarySegment;
  segment?: PkAncillarySegment;
}

/** One item of the AncillaryPricing response: bags for a journey, or seat maps for its segments. */
interface PkAncillaryItem {
  ancillaryType: number;
  ancillary?: {
    journeys?: PkAncillarySegment[];
    ancillaries?: { baggage?: PkBaggage[]; seat?: Array<{ segmentKey?: string; seatMaps?: PkSeat[] }> };
  };
}

/** Ancillaries per passenger, as PreciseBooking returns them. */
interface PkPassengerAncillaries {
  firstName: string;
  lastName: string;
  psgType?: string;
  ancillaries?: { baggage?: PkBaggage[]; seat?: PkSeat[] };
}

/** OrderDetail ancillaryItems. */
interface PkAncillaryOrderItem {
  itemStatus?: string;
  ancillaryInfo?: Array<{
    baggage?: PkBaggage & { firstName: string; lastName: string };
    seat?: PkSeat & { firstName: string; lastName: string };
  }>;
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
  ancillaryItems?: PkAncillaryOrderItem[];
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

const SITUATIONS: Record<number, string> = {
  0: 'Before any flight is used',
  1: 'After the outbound flight is used',
  2: 'Any time',
};
const TIME_UNITS: Record<string, string> = { M: 'minute', H: 'hour', D: 'day' };

/** -7, "D" -> "7 days before departure"; 0 -> "departure" */
function timePoint(value: number | undefined, unit: string | undefined): string {
  if (!value) return 'departure';
  const n = Math.abs(value);
  const word = TIME_UNITS[unit ?? ''] ?? unit ?? '';
  return `${n} ${word}${n === 1 ? '' : 's'} ${value < 0 ? 'before' : 'after'} departure`;
}

function permitted(value: number | undefined): boolean | undefined {
  if (value === 0) return false;
  if (value === 1) return true;
  return undefined; // 2 = depends on the airline
}

/** Merges rules that are equal once `field` is left out, combining their `field` lists. */
function mergeOn<K extends 'segments' | 'passengerTypes'>(rules: PenaltyRule[], field: K): PenaltyRule[] {
  const merged = new Map<string, PenaltyRule>();
  for (const rule of rules) {
    const { [field]: _values, ...rest } = rule;
    const key = JSON.stringify(rest);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...rule });
      continue;
    }
    const values = [...new Set([...(existing[field] ?? []), ...(rule[field] ?? [])])] as PenaltyRule[K];
    existing[field] = field === 'segments' ? ((values as number[]).sort((a, b) => a - b) as PenaltyRule[K]) : values;
  }
  return [...merged.values()];
}

/**
 * PrecisePricing miniRuleMap -> structured penalties, one per time window. Rules that
 * repeat for several segments or passenger types are merged into one.
 */
export function pkfarePenalties(map: PkMiniRuleMap | null | undefined, currency: string): PenaltyRule[] {
  const penalties: PenaltyRule[] = [];
  for (const [passengerType, groups] of Object.entries(map ?? {}) as Array<[PassengerType, NonNullable<PkMiniRuleMap['ADT']>]>) {
    for (const group of groups ?? []) {
      for (const rule of group.miniRules ?? []) {
        const situation = SITUATIONS[rule.when ?? 2] ?? SITUATIONS[2];
        const windows = rule.conditions?.length ? rule.conditions : [undefined];
        for (const window of windows) {
          const allowedCode = window?.isPermitted ?? rule.isPermitted ?? rule.isPermited;
          const penalty: PenaltyRule = {
            type: rule.penaltyType <= 1 ? 'REFUND' : 'CHANGE',
            noShow: rule.penaltyType === 1 || rule.penaltyType === 3,
            allowed: permitted(allowedCode),
            when: window
              ? `${situation}, from ${timePoint(window.timeFrom, window.timeFromUnit)} to ${timePoint(window.timeTo, window.timeToUnit)}`
              : situation,
            passengerTypes: [passengerType],
            segments: group.segmentIndex,
          };
          if (window?.feeValue !== undefined && window.feeType === 'fixed') {
            penalty.fee = { amount: window.feeValue, currency: window.currency || currency };
          }
          if (window?.feeValue !== undefined && window.feeType === 'percent') penalty.feePercent = window.feeValue;
          const note = [allowedCode === 2 ? 'Depends on the airline' : '', rule.remark ?? ''].filter(Boolean).join('. ');
          if (note) penalty.note = note;
          penalties.push(penalty);
        }
      }
    }
  }
  // Segments first, then passenger types: only rules that really are the same get merged.
  return mergeOn(mergeOn(penalties, 'segments'), 'passengerTypes');
}

/** Penalty V4 text blocks start with the fare component's route, e.g. "HKG-MNL :". */
function penaltyTexts(data: { penalties?: string[]; remark?: string }): FareRuleText[] {
  const texts = (data.penalties ?? []).map((text, i) => {
    const [first, ...rest] = text.split('\n');
    const route = first.trim().match(/^([A-Z]{3}-[A-Z]{3})\s*:?$/)?.[1];
    return route ? { title: `Fare rules ${route}`, text: rest.join('\n') } : { title: `Fare rules ${i + 1}`, text };
  });
  if (data.remark) texts.push({ title: 'Remark', text: data.remark });
  return texts;
}

function otherRuleTexts(rules: PkSolution['otherFareRules']): FareRuleText[] {
  return Object.entries(rules ?? {}).flatMap(([passengerType, groups]) =>
    (groups ?? []).map((g) => ({
      title: `Other rules (${passengerType}${g.segmentIndexList?.length ? `, segments ${g.segmentIndexList.join(', ')}` : ''})`,
      text: (g.detail ?? []).join('\n'),
    })),
  );
}

/** 1-based position of an ancillary segment in the trip, or 0 if it is not found. */
function positionOf(trip: Segment[], s: PkAncillarySegment | undefined): number {
  if (!s) return 0;
  return (
    trip.findIndex(
      (t) => t.carrier === s.airline && t.flightNumber === s.flightNum && t.origin === s.departure && t.departure.startsWith(s.departureDate),
    ) + 1
  );
}

function positionsOf(trip: Segment[], segments: PkAncillarySegment[] | undefined): number[] {
  return (segments ?? []).map((s) => positionOf(trip, s)).filter((n) => n > 0);
}

/** The segment fields the booking request expects (no segmentKey or cabin). */
function requestSegment(s: PkAncillarySegment) {
  const { airline, departure, departureDate, departureTime, arrival, arrivalDate, arrivalTime, bookingCode, flightNum } = s;
  return { airline, departure, departureDate, departureTime, arrival, arrivalDate, arrivalTime, bookingCode, flightNum };
}

function bagDescription(b: PkBaggage): string {
  const pieces = Number(b.baggagePiece);
  const size = [b.baggageWeight, pieces > 0 ? `${pieces} piece${pieces > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ');
  const kind = Number(b.payBaggageType) === 2 ? 'Cabin bag' : 'Checked bag';
  return `${kind} ${size}${b.description ? ` (${b.description})` : ''}`.trim();
}

function seatDescription(seat: PkSeat): string {
  const traits = seat.characteristics ?? [];
  return `Seat ${seat.seatName}${traits.length ? ` (${traits.join(', ')})` : ''}`;
}

/** AncillaryPricing items -> one option per bag and per seat. */
export function pkfareAncillaryOptions(items: PkAncillaryItem[], trip: Segment[]): AncillaryOption[] {
  const options: AncillaryOption[] = [];
  for (const item of items ?? []) {
    const journeys = item.ancillary?.journeys ?? [];
    for (const baggage of item.ancillary?.ancillaries?.baggage ?? []) {
      options.push({
        id: baggage.ancillaryKey ?? baggage.ancillaryId ?? '',
        type: 'BAG',
        description: bagDescription(baggage),
        price: { amount: Number(baggage.baggagePrice), currency: baggage.baggageCurrency },
        segments: positionsOf(trip, journeys),
        raw: { baggage, journeys },
      });
    }
    for (const map of item.ancillary?.ancillaries?.seat ?? []) {
      const segment = journeys.find((j) => j.segmentKey === map.segmentKey) ?? journeys[0];
      const position = positionOf(trip, segment);
      for (const seat of map.seatMaps ?? []) {
        options.push({
          id: seat.ancillaryKey ?? seat.ancillaryId ?? `seat-${position}-${seat.seatName}`,
          type: 'SEAT',
          description: seatDescription(seat),
          price: { amount: Number(seat.seatPrice), currency: seat.seatCurrency },
          segments: position ? [position] : [],
          seat: {
            number: seat.seatName,
            row: seat.row,
            column: seat.column,
            available: String(seat.available).toLowerCase() === 'true',
            characteristics: seat.characteristics ?? [],
          },
          raw: { seat, segment },
        });
      }
    }
  }
  return options;
}

/** Chosen options -> the ancillary list of the PreciseBooking request. Infants never have any. */
function ancillariesForBooking(passengers: NumberedPassenger[]) {
  return passengers
    .filter((p) => p.ancillaries?.length)
    .map((p) => {
      const bags = p.ancillaries!.filter((o) => o.type === 'BAG').map((o) => {
        const { baggage, journeys } = o.raw as { baggage: PkBaggage; journeys: PkAncillarySegment[] };
        return {
          ancillaryType: 1,
          ancillaryKey: baggage.ancillaryKey ?? baggage.ancillaryId,
          payBaggageType: String(baggage.payBaggageType),
          baggagePiece: String(baggage.baggagePiece),
          baggageWeight: baggage.baggageWeight,
          baggageCurrency: baggage.baggageCurrency,
          baggagePrice: String(baggage.baggagePrice),
          ...(baggage.description ? { description: baggage.description } : {}),
          ancillaryJourneys: journeys.map(requestSegment),
        };
      });
      const seats = p.ancillaries!.filter((o) => o.type === 'SEAT').map((o) => {
        const { seat, segment } = o.raw as { seat: PkSeat; segment: PkAncillarySegment };
        return {
          ancillaryType: '2',
          ancillaryKey: seat.ancillaryKey ?? seat.ancillaryId,
          seatName: seat.seatName,
          column: seat.column,
          row: seat.row,
          ...(seat.seatCategory ? { seatCategory: seat.seatCategory } : {}),
          seatCurrency: seat.seatCurrency,
          seatPrice: String(seat.seatPrice),
          characteristics: seat.characteristics ?? [],
          ancillarySegment: requestSegment(segment),
        };
      });
      return {
        ancillaryPassenger: { firstName: p.firstName, lastName: p.lastName, psgType: p.type },
        ancillaries: { ...(bags.length ? { baggage: bags } : {}), ...(seats.length ? { seat: seats } : {}) },
      };
    });
}

function bookedBag(b: PkBaggage, passenger: string, trip: Segment[], status?: string): BookedAncillary {
  return {
    passenger,
    type: 'BAG',
    description: bagDescription(b),
    segments: positionsOf(trip, b.ancillaryJourneys ?? b.segments),
    price: { amount: Number(b.baggagePrice), currency: b.baggageCurrency },
    ...(status ? { status } : {}),
  };
}

function bookedSeat(seat: PkSeat, passenger: string, trip: Segment[], status?: string): BookedAncillary {
  const position = positionOf(trip, seat.ancillarySegment ?? seat.segment);
  return {
    passenger,
    type: 'SEAT',
    description: seatDescription(seat),
    segments: position ? [position] : [],
    price: { amount: Number(seat.seatPrice), currency: seat.seatCurrency },
    ...(status ? { status } : {}),
  };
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
  const itineraries: Itinerary[] = (order.journeys ?? []).map((j) => ({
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
  }));
  const trip = itineraries.flatMap((it) => it.segments);
  const ancillaries = (order.ancillaryItems ?? []).flatMap((item) =>
    (item.ancillaryInfo ?? []).flatMap((info) => [
      ...(info.baggage ? [bookedBag(info.baggage, `${info.baggage.firstName} ${info.baggage.lastName}`, trip, item.itemStatus)] : []),
      ...(info.seat ? [bookedSeat(info.seat, `${info.seat.firstName} ${info.seat.lastName}`, trip, item.itemStatus)] : []),
    ]),
  );
  return {
    provider: 'pkfare',
    id: order.orderNum,
    status: STATUS[order.orderStatus ?? ''] ?? 'other',
    providerStatus: order.orderStatus,
    pnr: order.pnr || undefined,
    airlinePnr: order.airPnr || undefined,
    passengers,
    itineraries,
    price: solution ? pkfareTotal(solution, pax) : undefined,
    ticketingDeadline: order.lastTktTime || undefined,
    ...(ancillaries.length ? { ancillaries } : {}),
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

  async getFareRules(offer: PricedOffer): Promise<FareRules> {
    // Structured rules come with PrecisePricing; Penalty V4 adds the rule text.
    // PKFare asks for Penalty within 30 minutes of PrecisePricing.
    const raw = offer.raw as PkOfferRaw;
    const { solution } = raw;
    const penalty: Record<string, unknown> = { solutionId: solution.solutionId, journeys: journeysForRequest(raw) };
    if (solution.brandFare) penalty.brandFare = solution.brandFare;
    if (hasTags(solution.multiTags)) penalty.multiTags = tagsForBooking(solution.multiTags);

    const data = await this.#client.post<{ penalties?: string[]; remark?: string }>('/json/penaltyV4', { penalty });
    return {
      provider: this.name,
      penalties: pkfarePenalties(solution.miniRuleMap, solution.currency),
      texts: [...penaltyTexts(data ?? {}), ...otherRuleTexts(solution.otherFareRules)],
      raw: { penalty: data, miniRuleMap: solution.miniRuleMap ?? null, otherFareRules: solution.otherFareRules ?? null },
    };
  }

  async getAncillaries(offer: PricedOffer): Promise<AncillaryOption[]> {
    // Bags (1) and seats (2) for the priced solution. PKFare asks for this within 30 minutes of PrecisePricing.
    const raw = offer.raw as PkOfferRaw;
    const { solution } = raw;
    const pricing: Record<string, unknown> = {
      solutionId: solution.solutionId,
      journeys: journeysForRequest(raw),
      adults: String(offer.passengers.adults),
      children: String(offer.passengers.children),
      infants: String(offer.passengers.infants),
      ancillary: [1, 2],
    };
    if (solution.brandFare) pricing.brandFare = solution.brandFare;
    if (hasTags(solution.multiTags)) pricing.multiTags = tagsForBooking(solution.multiTags);

    const data = await this.#client.post<PkAncillaryItem[]>('/json/ancillaryPricingV7', { pricing });
    return pkfareAncillaryOptions(data ?? [], offer.itineraries.flatMap((it) => it.segments));
  }

  async book({ offer, passengers, contact }: BookRequest): Promise<Booking> {
    const raw = offer.raw as PkOfferRaw;
    const { solution } = raw;
    const numbered = numberPassengers(passengers);
    const ancillary = ancillariesForBooking(numbered);
    const booking = {
      passengers: numbered.map((p) => ({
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
      ...(ancillary.length ? { ancillary } : {}),
    };

    const data = await this.#client.post<
      PkFlightData & { orderNum: string; pnr?: string; ancillary?: PkPassengerAncillaries[] }
    >('/json/preciseBooking_V8', { booking });
    const booked = data.solution ? toOffer(rawFor(data.solution, data), offer.passengers) : offer;
    const trip = booked.itineraries.flatMap((it) => it.segments);
    const ancillaries = (data.ancillary ?? []).flatMap((a) => {
      const name = `${a.firstName} ${a.lastName}`;
      return [
        ...(a.ancillaries?.baggage ?? []).map((b) => bookedBag(b, name, trip)),
        ...(a.ancillaries?.seat ?? []).map((seat) => bookedSeat(seat, name, trip)),
      ];
    });
    return {
      provider: this.name,
      id: data.orderNum,
      status: 'booked',
      pnr: data.pnr || undefined,
      passengers: passengers.map((p) => ({ type: p.type, firstName: p.firstName, lastName: p.lastName, ticketNumbers: [] })),
      itineraries: booked.itineraries,
      price: booked.price,
      ticketingDeadline: booked.lastTicketingDate,
      ...(ancillaries.length ? { ancillaries } : {}),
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
      data: { orderNum, includeFields: 'passengers,journeys,solutions,ancillary' },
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
