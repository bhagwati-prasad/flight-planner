// PKFare implementation of the booking flow:
//   search       -> Shopping V10
//   price        -> PrecisePricing V12
//   book         -> PreciseBooking V8
//   issueTicket  -> OrderPricing V6, then Ticketing, then OrderDetail V14
//   getBooking   -> OrderDetail V14
//   cancel       -> CancelOrder
//   getFareRules -> miniRuleMap from PrecisePricing, plus Penalty V4 text
//   getAncillaries -> AncillaryPricing V7 (bags and seats); chosen ones go into PreciseBooking
//   voidTicket   -> OrderDetail, then VoidRequest (voiding/v2)
//   quoteRefund  -> OrderDetail, then RefundPricing (or CheckRefundPricing with a quote id)
//   refund       -> OrderDetail, then RefundRequest
//   uploadDocument -> UploadAttachmentFile (multipart/form-data)
//   getAfterSalesStatus -> CheckRefund and CheckReimbursed
//   checkPrice   -> OrderPricing V6 (also run by issueTicket)
//   getWalletBalance -> WalletBalance
//   markIssuedForTesting -> ModifyOrderStatus (sandbox only)
//   downloadDocument -> DownloadAttachmentFile
// API docs: docs/pkfare/API Docs/API Reference/Air ticket booking APIs/

import { ProviderError, ValidationError } from '../../booking/errors.ts';
import { numberPassengers, type NumberedPassenger } from '../../booking/passengers.ts';
import type {
  AfterSalesOrder,
  AfterSalesStatus,
  AfterSalesResult,
  AncillaryOption,
  BookedAncillary,
  BookRequest,
  Booking,
  BookingProvider,
  BookingStatus,
  CancelResult,
  DocumentFile,
  DownloadedFile,
  FareRules,
  FareRuleText,
  Itinerary,
  Offer,
  PassengerCounts,
  PassengerType,
  PenaltyRule,
  Price,
  PricedOffer,
  PriceCheck,
  RefundQuote,
  RefundReason,
  RefundRequest,
  SearchRequest,
  Segment,
  UploadedDocument,
  VoidRequest,
  Voucher,
  Wallet,
  WalletBalance,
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
  /** OrderPricing names the bag's flights "journeys". */
  journeys?: PkAncillarySegment[];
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
  /** OrderDetail has one segment here, OrderPricing a list. */
  segment?: PkAncillarySegment | PkAncillarySegment[];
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

interface PkOrderPassenger {
  passengerIndex?: number;
  firstName: string;
  lastName: string;
  psgType: PassengerType;
  birthday?: string;
  sex?: string;
  cardType?: string;
  cardNum?: string;
  ticketNum?: string | null;
}

/** Ticket numbers per segment, as OrderDetail lists them. */
interface PkPnrSegment {
  segmentNo?: number;
  departure: string;
  arrival: string;
  flightNum: string;
  cabinClass?: string;
  bookingCode?: string;
  pnr?: string;
  airPnr?: string;
  ticketNums?: Array<{ passengerIndex?: number; ticketNum?: string }>;
}

interface PkOrder {
  orderNum: string;
  orderStatus?: string;
  pnr?: string;
  airPnr?: string;
  lastTktTime?: string;
  passengers?: PkOrderPassenger[];
  journeys?: Array<{ journeyTime?: number; segments: PkOrderSegment[] }>;
  solutions?: PkSolution[];
  ancillaryItems?: PkAncillaryOrderItem[];
  pnrList?: PkPnrSegment[];
}

/** A change, refund or void order in OrderDetail's lists. */
interface PkAfterSalesOrder {
  orderNum: string;
  orderStatus?: string;
  createdTime?: string;
  passengers?: Array<{ firstName: string; lastName: string }>;
}

type PkOrderDetail = { originOrder?: PkOrder } & Partial<PkOrder> & {
  changeOrderList?: PkAfterSalesOrder[];
  refundOrderList?: PkAfterSalesOrder[];
  voidOrderList?: PkAfterSalesOrder[];
};

/** RefundPricing, CheckRefundPricing and RefundRequest answers (the fields this app reads). */
interface PkRefundData {
  orderNum?: string;
  orderStatus?: string;
  refundPriceId?: string;
  refundPricingStatus?: string | number;
  needUploadFileId?: number;
  /** The examples spell it lastConfirmTime, the schema lastComfirmTime. */
  lastConfirmTime?: string;
  lastComfirmTime?: string;
  passengerPriceList?: Array<{
    firstName?: string;
    lastName?: string;
    solutions?: Array<
      { currency: string; refundAmount?: number; nonRefundableAmount?: number; formOfPayment?: string } & PkVoucherFields & {
        voucherFileId?: string;
      }
    >;
  }>;
}

/** Voucher fields as CheckRefund and CheckReimbursed give them (they type useFor and usageLimitation differently). */
interface PkVoucherFields {
  voucherNumber?: string;
  voucherCurrency?: string;
  voucherAmount?: number;
  voucherValidFrom?: string;
  voucherValidEnd?: string;
  useFor?: string | number | Array<string | number>;
}

interface PkReimbursedData {
  reimbursedOrderNum?: string;
  reimbursedOrderStatus?: string;
  payGate?: string;
  paySerialNum?: string;
  currency?: string;
  reimbursedAmount?: number;
  voucherList?: Array<PkVoucherFields & { firstName?: string; lastName?: string }>;
  voucherFileId?: string[];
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
        // "sex" is not in the schema, but the request example has it.
        ancillaryPassenger: { firstName: p.firstName, lastName: p.lastName, psgType: p.type, sex: p.gender },
        ancillaries: { ...(bags.length ? { baggage: bags } : {}), ...(seats.length ? { seat: seats } : {}) },
      };
    });
}

function bookedBag(b: PkBaggage, passenger: string, trip: Segment[], status?: string): BookedAncillary {
  return {
    passenger,
    type: 'BAG',
    description: bagDescription(b),
    segments: positionsOf(trip, b.ancillaryJourneys ?? b.segments ?? b.journeys),
    price: { amount: Number(b.baggagePrice), currency: b.baggageCurrency },
    ...(status ? { status } : {}),
  };
}

function bookedSeat(seat: PkSeat, passenger: string, trip: Segment[], status?: string): BookedAncillary {
  const segment = seat.ancillarySegment ?? seat.segment;
  const position = positionOf(trip, Array.isArray(segment) ? segment[0] : segment);
  return {
    passenger,
    type: 'SEAT',
    description: seatDescription(seat),
    segments: position ? [position] : [],
    price: { amount: Number(seat.seatPrice), currency: seat.seatCurrency },
    ...(status ? { status } : {}),
  };
}

const AFTER_SALES_LISTS = { changeOrderList: 'CHANGE', refundOrderList: 'REFUND', voidOrderList: 'VOID' } as const;

function afterSalesOf(data: PkOrderDetail): AfterSalesOrder[] {
  return (Object.entries(AFTER_SALES_LISTS) as Array<[keyof typeof AFTER_SALES_LISTS, AfterSalesOrder['type']]>).flatMap(([list, type]) =>
    (data[list] ?? []).map((o) => ({
      type,
      id: o.orderNum,
      status: o.orderStatus,
      createdTime: o.createdTime,
      ...(o.passengers?.length ? { passengers: o.passengers.map((p) => `${p.firstName} ${p.lastName}`) } : {}),
    })),
  );
}

/** Booking passenger numbers (1-based, in order) -> PKFare passengerIndex. All passengers when none are given. */
function chosenPassengerIndexes(order: PkOrder, numbers: number[] | undefined): number[] {
  const indexes = (order.passengers ?? []).map((p, i) => p.passengerIndex ?? i + 1);
  for (const n of numbers ?? []) {
    if (n > indexes.length) throw new ValidationError(`passenger ${n} does not exist: the booking has ${indexes.length}`);
  }
  return numbers?.length ? numbers.map((n) => indexes[n - 1]) : indexes;
}

const REFUND_REASON_CODES: Record<RefundReason, number> = {
  PERSONAL: 0,
  ILLNESS: 1,
  SCHEDULE_CHANGE: 2,
  CRISIS: 3,
  VISA_REFUSAL: 4,
};

/**
 * The fields RefundPricing and RefundRequest share: what to refund (pnrList, filtered to the
 * chosen passengers and segments) and why. The two APIs differ in a few names and types.
 */
function refundFields(order: PkOrder, request: RefundRequest, api: 'pricing' | 'request') {
  const pnrSegments = order.pnrList ?? [];
  if (!pnrSegments.length) {
    throw new ProviderError('pkfare', 'NO_TICKETS', `Order ${order.orderNum} has no ticketed segments; only ticketed orders can be refunded`);
  }
  const passengerIndexes = chosenPassengerIndexes(order, request.passengers);
  const segmentCount =
    (order.journeys ?? []).flatMap((j) => j.segments).length || Math.max(...pnrSegments.map((s, i) => s.segmentNo ?? i + 1));
  for (const n of request.segments ?? []) {
    if (n > segmentCount) throw new ValidationError(`segment ${n} does not exist: the booking has ${segmentCount}`);
  }
  const segments = request.segments?.length ? new Set(request.segments) : undefined;
  const people = new Map((order.passengers ?? []).map((p, i) => [p.passengerIndex ?? i + 1, p]));

  const pnrList = pnrSegments
    .map((s, i) => ({ s, segmentNo: s.segmentNo ?? i + 1 }))
    .filter(({ segmentNo }) => !segments || segments.has(segmentNo))
    .map(({ s, segmentNo }) => ({
      // RefundPricing wants a number here, RefundRequest a string.
      segmentNo: api === 'request' ? String(segmentNo) : segmentNo,
      departure: s.departure,
      arrival: s.arrival,
      flightNum: s.flightNum,
      cabinClass: s.cabinClass,
      bookingCode: s.bookingCode,
      pnr: s.pnr,
      airPnr: s.airPnr,
      ticketNums: (s.ticketNums ?? [])
        .filter((t) => passengerIndexes.includes(t.passengerIndex ?? 0))
        .map((t) => {
          const p = people.get(t.passengerIndex ?? 0);
          return {
            ticketNum: t.ticketNum,
            lastName: p?.lastName,
            firstName: p?.firstName,
            ...(p?.cardNum ? { cardType: p.cardType, cardNum: p.cardNum } : {}),
            birthday: p?.birthday,
            sex: p?.sex,
            // RefundPricing's schema has the PNRs on the segment, its example on each ticket: send both.
            ...(api === 'pricing' ? { pnr: s.pnr, airPnr: s.airPnr } : {}),
          };
        }),
    }))
    .filter((s) => s.ticketNums.length);
  if (!pnrList.length) throw new ValidationError('None of the chosen passengers has a ticket on the chosen segments');

  // allPaxOfOrder = 1 makes PKFare check that every passenger and every segment is included (B136).
  const everyone = passengerIndexes.length === people.size && (!segments || segments.size === segmentCount);
  const reason = REFUND_REASON_CODES[request.reason ?? 'PERSONAL'];
  const documents = request.documentIds?.length ? request.documentIds : undefined;
  return {
    allPaxOfOrder: everyone ? 1 : 0,
    refundType: request.type === 'INVOLUNTARY' ? 1 : 0,
    // RefundPricing documents the reason as a string, RefundRequest as a number.
    refundReason: api === 'request' ? reason : String(reason),
    // And they name the document list differently.
    ...(documents ? { [api === 'request' ? 'uploadFilesIds' : 'uploadedFileIds']: documents } : {}),
    ...(request.pnrCancelled ? { canceledReservationBeforeDeparture: 1 } : {}),
    pnrList,
  };
}

/** Adds up refund amounts over passengers. Quotes still being priced have none. */
function refundAmounts(data: PkRefundData | undefined) {
  const solutions = (data?.passengerPriceList ?? []).flatMap((p) => p.solutions ?? []);
  if (!solutions.length) return {};
  const currency = solutions[0].currency;
  const total = (key: 'refundAmount' | 'nonRefundableAmount') =>
    solutions.some((s) => typeof s[key] === 'number')
      ? { amount: round2(solutions.reduce((sum, s) => sum + num(s[key]), 0)), currency }
      : undefined;
  return { refundAmount: total('refundAmount'), nonRefundable: total('nonRefundableAmount'), refundMethod: solutions[0].formOfPayment };
}

const REFUND_PRICING_STATUS: Record<string, string> = { '1': 'Pricing', '2': 'Priced', '3': 'Cancelled' };

const VOUCHER_USES: Record<string, string> = { '1': 'tickets', '2': 'changes', '3': 'ancillaries' };

function toVoucher(v: PkVoucherFields & { firstName?: string; lastName?: string }, fileId?: string): Voucher {
  const uses = (Array.isArray(v.useFor) ? v.useFor : String(v.useFor ?? '').split(','))
    .map((u) => VOUCHER_USES[String(u).trim()])
    .filter(Boolean);
  return {
    ...(v.firstName || v.lastName ? { passenger: `${v.firstName ?? ''} ${v.lastName ?? ''}`.trim() } : {}),
    number: v.voucherNumber,
    ...(v.voucherAmount !== undefined && v.voucherCurrency ? { amount: { amount: v.voucherAmount, currency: v.voucherCurrency } } : {}),
    validFrom: v.voucherValidFrom,
    validUntil: v.voucherValidEnd,
    ...(uses.length ? { usableFor: uses } : {}),
    ...(fileId ? { fileId } : {}),
  };
}

/** Vouchers from CheckReimbursed and CheckRefund, merged by voucher number. */
function vouchersOf(refund: PkRefundData | undefined, reimbursed: PkReimbursedData | undefined): Voucher[] {
  const vouchers = new Map<string, Voucher>();
  for (const v of reimbursed?.voucherList ?? []) vouchers.set(v.voucherNumber ?? `#${vouchers.size}`, toVoucher(v));
  for (const p of refund?.passengerPriceList ?? []) {
    for (const s of p.solutions ?? []) {
      if (!s.voucherNumber && !s.voucherFileId) continue;
      const key = s.voucherNumber ?? `#${vouchers.size}`;
      const fromRefund = toVoucher({ ...s, firstName: p.firstName, lastName: p.lastName }, s.voucherFileId);
      // Keep what CheckReimbursed said, and add what only CheckRefund knows (e.g. the file id).
      vouchers.set(key, { ...fromRefund, ...withoutEmpty(vouchers.get(key) ?? {}), ...(s.voucherFileId ? { fileId: s.voucherFileId } : {}) });
    }
  }
  return [...vouchers.values()];
}

function withoutEmpty<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>;
}

/** What to keep in `raw` when one of the status calls failed. */
function failure(reason: unknown) {
  return reason instanceof ProviderError ? { error: { code: reason.code, message: reason.message } } : { error: String(reason) };
}

const FILE_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'text/plain': '.txt',
};

/** Bags and seats per passenger (PreciseBooking, OrderPricing) -> booked extras. */
function bookedExtras(list: PkPassengerAncillaries[] | undefined, trip: Segment[]): BookedAncillary[] {
  return (list ?? []).flatMap((a) => {
    const name = `${a.firstName} ${a.lastName}`;
    return [
      ...(a.ancillaries?.baggage ?? []).map((b) => bookedBag(b, name, trip)),
      ...(a.ancillaries?.seat ?? []).map((seat) => bookedSeat(seat, name, trip)),
    ];
  });
}

interface PkOrderPricingData {
  pricingResult?: PkFlightData & { ancillary?: PkPassengerAncillaries[] };
  orderResult?: { orderNum?: string; pnr?: string };
}

interface PkWalletData {
  mainWallet?: Array<{
    buyerCode: string;
    currency?: string;
    accountStatus?: string;
    availableBalance?: number;
    withdrawableBalance?: number;
    cashBalance?: number;
    creditBalance?: number;
    temporaryCreditBalance?: number;
    depositBalance?: number;
  }>;
  subBuyerWallets?: Array<{
    buyerCode: string;
    status?: string;
    type?: string;
    creditBalance?: number;
    cashBalance?: number;
    availableBalance?: number;
    withdrawableBalance?: number;
  }>;
}

function orderToBooking(order: PkOrder, raw: unknown): Booking {
  // Live orders can leave out or null what the docs show as always there, so read defensively.
  const passengers = (order.passengers ?? []).map((p) => ({
    type: p.psgType,
    firstName: p.firstName,
    lastName: p.lastName,
    ticketNumbers: String(p.ticketNum ?? '').split('/').map((t) => t.trim()).filter(Boolean),
  }));
  const pax: PassengerCounts = {
    adults: passengers.filter((p) => p.type === 'ADT').length,
    children: passengers.filter((p) => p.type === 'CHD').length,
    infants: passengers.filter((p) => p.type === 'INF').length,
  };
  const solution = order.solutions?.[0];
  const itineraries: Itinerary[] = (order.journeys ?? []).map((j) => ({
    durationMinutes: j.journeyTime,
    segments: (j.segments ?? []).map((s) => ({
      carrier: s.airline,
      flightNumber: s.flightNum,
      origin: s.departure,
      destination: s.arrival,
      departure: [s.departureDate, s.departureTime].filter(Boolean).join('T'),
      arrival: [s.arrivalDate, s.arrivalTime].filter(Boolean).join('T'),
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
        // Optional for PKFare: one line of text, and the postcode on its own.
        ...(contact.address
          ? withoutEmpty({
              address: [...contact.address.lines, contact.address.cityName, contact.address.countryCode].join(', '),
              postcode: contact.address.postalCode,
            })
          : {}),
      },
      ...(ancillary.length ? { ancillary } : {}),
    };

    const data = await this.#client.post<
      PkFlightData & { orderNum: string; pnr?: string; ancillary?: PkPassengerAncillaries[] }
    >('/json/preciseBooking_V8', { booking });
    const booked = data.solution ? toOffer(rawFor(data.solution, data), offer.passengers) : offer;
    const trip = booked.itineraries.flatMap((it) => it.segments);
    const ancillaries = bookedExtras(data.ancillary, trip);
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

  async checkPrice(orderNum: string): Promise<PriceCheck> {
    // The same OrderPricing that issueTicket runs first: PKFare wants tickets issued within
    // 30 minutes of it, so issueTicket checks again rather than relying on this one.
    const data = await this.#client.post<PkOrderPricingData>('/json/orderPricingV6', { orderPricing: { orderNum } });
    const result = data?.pricingResult;
    const priced = result?.solution ? toOffer(rawFor(result.solution, result), countsOf(result.solution)) : undefined;
    const extras = bookedExtras(result?.ancillary, priced?.itineraries.flatMap((it) => it.segments) ?? []);
    return {
      provider: this.name,
      // The id asked for, so the answer matches the booking it was asked about.
      bookingId: orderNum,
      price: priced?.price,
      ...(extras.length ? { extras } : {}),
      pnr: data?.orderResult?.pnr,
      ticketingDeadline: priced?.lastTicketingDate,
      validUntil: `${new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
      raw: data,
    };
  }

  async getWalletBalance(): Promise<WalletBalance> {
    const data = await this.#client.post<PkWalletData>('/json/walletBalance', {});
    const wallets: Wallet[] = [
      ...(data?.mainWallet ?? []).map((w) =>
        withoutEmpty({
          owner: w.buyerCode,
          main: true,
          status: w.accountStatus,
          currency: w.currency,
          available: w.availableBalance,
          withdrawable: w.withdrawableBalance,
          cash: w.cashBalance,
          credit: w.creditBalance,
          temporaryCredit: w.temporaryCreditBalance,
          deposit: w.depositBalance,
        }) as Wallet,
      ),
      // Sub-buyer wallets have no currency of their own in the answer; SHARED ones have no balances.
      ...(data?.subBuyerWallets ?? []).map((w) =>
        withoutEmpty({
          owner: w.buyerCode,
          main: false,
          status: w.status?.toUpperCase(),
          sharing: (w.type?.toUpperCase() as Wallet['sharing']) || undefined,
          available: w.availableBalance,
          withdrawable: w.withdrawableBalance,
          cash: w.cashBalance,
          credit: w.creditBalance,
        }) as Wallet,
      ),
    ];
    return { provider: this.name, wallets, raw: data };
  }

  async markIssuedForTesting(orderNum: string): Promise<Booking> {
    // ModifyOrderStatus: sandbox only, for a paid order waiting for its tickets.
    let modified: unknown;
    try {
      modified = await this.#client.post<unknown>('/json/buyer/fake/modifyOrder', { fakeModifyOrder: { orderNum } });
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'B034') {
        throw new ProviderError(
          this.name,
          'B034',
          'Order status is invalid. Only a paid order waiting for its tickets can be marked issued, and only in the sandbox.',
          err.details,
        );
      }
      throw err;
    }
    try {
      const booking = await this.getBooking(orderNum);
      return { ...booking, raw: { modifyOrder: modified ?? null, orderDetail: booking.raw } };
    } catch {
      return { provider: this.name, id: orderNum, status: 'ticketed', providerStatus: 'ISSED', passengers: [], itineraries: [], raw: { modifyOrder: modified ?? null } };
    }
  }

  async getBooking(orderNum: string): Promise<Booking> {
    const { data, order } = await this.#orderDetail(orderNum);
    const booking = orderToBooking(order, data);
    const afterSales = afterSalesOf(data);
    return afterSales.length ? { ...booking, afterSales } : booking;
  }

  /** OrderDetail with the original order and its change, refund and void orders. */
  async #orderDetail(orderNum: string): Promise<{ data: PkOrderDetail; order: PkOrder }> {
    // The V14 spec's path says "V14", but PKFare only answers on "v14" (its versioning table; a 404 live).
    const data =
      (await this.#client.post<PkOrderDetail>('/json/orderDetail/v14', {
        data: { orderNum, includeFields: 'passengers,journeys,solutions,ancillary', includeOrderTypes: ['O', 'C', 'R', 'V'] },
      })) ?? {};
    // V12+ wraps the order in originOrder; older examples in the docs return it directly in data.
    const order = data.originOrder ?? data;
    return { data, order: { ...order, orderNum: order.orderNum ?? orderNum } };
  }

  async voidTicket(orderNum: string, request: VoidRequest = {}): Promise<AfterSalesResult> {
    const { order } = await this.#orderDetail(orderNum);
    const chosen = chosenPassengerIndexes(order, request.passengers);
    const passengers = (order.passengers ?? [])
      .filter((p, i) => chosen.includes(p.passengerIndex ?? i + 1))
      .map((p) => ({ lastName: p.lastName, firstName: p.firstName, birthday: p.birthday, sex: p.sex }));
    // The VoidRequest schema and its example disagree. This follows the example
    // (voidRequest.passengers with names), which matches the API description.
    const data = await this.#client.post<{ orderNum?: string; voidOrderNum?: string }>(
      '/json/voiding/v2',
      { voidRequest: { orderNum, passengers } },
    );
    return { provider: this.name, bookingId: orderNum, type: 'VOID', orderId: data?.voidOrderNum, raw: data };
  }

  async quoteRefund(orderNum: string, request: RefundRequest = {}): Promise<RefundQuote> {
    const { quoteId } = request;
    let data: PkRefundData;
    if (quoteId) {
      data = await this.#client.post<PkRefundData>('/json/refundPricing/check', { data: { refundPricingId: quoteId } });
    } else {
      const { order } = await this.#orderDetail(orderNum);
      const { allPaxOfOrder, ...fields } = refundFields(order, request, 'pricing');
      data = await this.#client.post<PkRefundData>('/json/refundPricing/generate', { data: { allPaxOfOrder, orderNum, ...fields } });
    }
    // The schema says 1/2/3; the examples say "refund pricing" / "refund_priced".
    const status = String(data?.refundPricingStatus ?? '');
    return {
      provider: this.name,
      bookingId: orderNum,
      quoteId: data?.refundPriceId ?? quoteId,
      ready: status === '2' || /priced/i.test(status),
      status: REFUND_PRICING_STATUS[status] ?? status,
      ...refundAmounts(data),
      documentsRequired: Number(data?.needUploadFileId) === 1,
      confirmBy: data?.lastConfirmTime ?? data?.lastComfirmTime,
      raw: data,
    };
  }

  async refund(orderNum: string, request: RefundRequest = {}): Promise<AfterSalesResult> {
    // PKFare cancels the PNR as soon as the refund request is accepted.
    const { order } = await this.#orderDetail(orderNum);
    const { allPaxOfOrder, ...fields } = refundFields(order, request, 'request');
    const data = await this.#client.post<PkRefundData>('/json/refund-api/refundRequest', {
      data: {
        allPaxOfOrder,
        ...(request.quoteId ? { refundPricingId: request.quoteId } : {}),
        orderNum,
        ...fields,
      },
    });
    return {
      provider: this.name,
      bookingId: orderNum,
      type: 'REFUND',
      orderId: data?.orderNum,
      status: data?.orderStatus,
      refundAmount: refundAmounts(data).refundAmount,
      raw: data,
    };
  }

  async getAfterSalesStatus(orderId: string): Promise<AfterSalesStatus> {
    // CheckRefund covers refund orders, CheckReimbursed refund and void orders: ask both and
    // use whatever answers.
    const [refund, reimbursed] = await Promise.allSettled([
      this.#client.post<PkRefundData>('/json/refund-api/checkRefund', { data: { orderNum: orderId } }),
      this.#client.post<PkReimbursedData>('/json/refundReimburse/check', { data: { orderNum: orderId } }),
    ]);
    if (refund.status === 'rejected' && reimbursed.status === 'rejected') throw refund.reason;
    const r = refund.status === 'fulfilled' ? refund.value : undefined;
    const m = reimbursed.status === 'fulfilled' ? reimbursed.value : undefined;

    const vouchers = vouchersOf(r, m);
    const attached = new Set(vouchers.map((v) => v.fileId));
    const fileIds = (m?.voucherFileId ?? []).filter((id) => !attached.has(id));
    return {
      provider: this.name,
      orderId,
      ...(r ? { type: 'REFUND' as const } : {}),
      status: r?.orderStatus ?? m?.reimbursedOrderStatus,
      refundAmount: refundAmounts(r).refundAmount,
      ...(m
        ? {
            reimbursement: {
              status: m.reimbursedOrderStatus,
              method: m.payGate,
              ...(m.reimbursedAmount !== undefined && m.currency ? { amount: { amount: m.reimbursedAmount, currency: m.currency } } : {}),
              reference: m.paySerialNum,
            },
          }
        : {}),
      ...(vouchers.length ? { vouchers } : {}),
      ...(fileIds.length ? { fileIds } : {}),
      raw: {
        checkRefund: refund.status === 'fulfilled' ? refund.value : failure(refund.reason),
        checkReimbursed: reimbursed.status === 'fulfilled' ? reimbursed.value : failure(reimbursed.reason),
      },
    };
  }

  async downloadDocument(fileId: string): Promise<DownloadedFile> {
    const file = await this.#client.download('/json/downloadAttachmentFile', { data: { fileId } });
    const type = file.type.split(';')[0].trim();
    return { name: file.name ?? `${fileId}${FILE_EXTENSIONS[type] ?? ''}`, type: file.type, data: file.data };
  }

  async uploadDocument(file: DocumentFile): Promise<UploadedDocument> {
    const data = await this.#client.upload<{ fileId: string; fileName?: string }>('/json/uploadAttachmentFile', file);
    return { id: data.fileId, name: data.fileName ?? file.name, raw: data };
  }

  async cancel(orderNum: string): Promise<CancelResult> {
    const data = await this.#client.post<unknown>('/json/cancel', { cancel: { orderNum } });
    return { provider: this.name, id: orderNum, status: 'cancelled', raw: data ?? null };
  }
}
