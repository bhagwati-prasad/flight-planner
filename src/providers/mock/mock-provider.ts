// A pretend provider with made-up data, so the whole flow works without credentials.
// It behaves like a real one: pricing the third offer changes its price, tickets are
// only issued for held bookings, ticketed bookings cannot be cancelled (void or refund
// them instead), and a refund quote is "still pricing" the first time it is asked for.

import { randomInt } from 'node:crypto';
import { ProviderError } from '../../booking/errors.ts';
import type {
  AfterSalesResult,
  AncillaryOption,
  BookRequest,
  Booking,
  BookingProvider,
  CancelResult,
  FareRules,
  Itinerary,
  Offer,
  PenaltyRule,
  PricedOffer,
  RefundQuote,
  SearchRequest,
} from '../../booking/types.ts';
import { callLog } from '../../http.ts';

interface MockRaw {
  offerNumber: number;
  repriced: boolean;
}

const CARRIERS = ['ZZ', 'ZY', 'ZX'];

const round2 = (value: number) => Math.round(value * 100) / 100;

/** Adds minutes to a local "YYYY-MM-DDTHH:mm" time. */
function addMinutes(local: string, minutes: number): string {
  const date = new Date(`${local}:00Z`);
  date.setUTCMinutes(date.getUTCMinutes() + minutes);
  return date.toISOString().slice(0, 16);
}

/** "YYYY-MM-DD HH:mm" in UTC, `hoursFromNow` ahead. */
function utcTime(hoursFromNow = 0): string {
  return new Date(Date.now() + hoursFromNow * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function randomLetters(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(65 + randomInt(26))).join('');
}

function randomDigits(length: number): string {
  return Array.from({ length }, () => randomInt(10)).join('');
}

/** Shows the mock's work in the "provider calls" list, like a real HTTP call. */
function record(operation: string, request: unknown, response: unknown) {
  callLog.getStore()?.push({
    provider: 'mock',
    method: 'MOCK',
    url: `mock://${operation}`,
    status: 200,
    ms: 0,
    requestBody: request,
    responseBody: response,
  });
}

export class MockProvider implements BookingProvider {
  readonly name = 'mock';
  readonly #bookings = new Map<string, Booking>();
  /** Refund quote id -> booking id. */
  readonly #quotes = new Map<string, string>();

  async search(request: SearchRequest): Promise<Offer[]> {
    const { adults, children, infants } = request.passengers;
    const offers: Offer[] = [];
    for (let n = 0; n < 3; n++) {
      const carrier = CARRIERS[n];
      const stops = n === 1 ? 1 : 0;
      if (request.nonStop && stops > 0) continue;

      const itineraries: Itinerary[] = request.legs.map((leg, legIndex) => {
        const start = `${leg.date}T${['08:00', '13:30', '21:15'][n]}`;
        const flightNumber = String(100 + n * 10 + legIndex);
        if (stops === 0) {
          return {
            durationMinutes: 185,
            segments: [
              {
                carrier,
                flightNumber,
                origin: leg.origin,
                destination: leg.destination,
                departure: start,
                arrival: addMinutes(start, 185),
                cabin: request.cabin ?? 'ECONOMY',
                bookingClass: 'Y',
                aircraft: '320',
                durationMinutes: 185,
              },
            ],
          };
        }
        const landing = addMinutes(start, 95);
        const onward = addMinutes(landing, 70);
        return {
          durationMinutes: 95 + 70 + 120,
          segments: [
            { carrier, flightNumber, origin: leg.origin, destination: 'HUB', departure: start, arrival: landing, cabin: request.cabin ?? 'ECONOMY', bookingClass: 'M', aircraft: '738', durationMinutes: 95 },
            { carrier, flightNumber: String(Number(flightNumber) + 500), origin: 'HUB', destination: leg.destination, departure: onward, arrival: addMinutes(onward, 120), cabin: request.cabin ?? 'ECONOMY', bookingClass: 'M', aircraft: '738', durationMinutes: 120 },
          ],
        };
      });

      const perAdult = [240, 180, 210][n] * request.legs.length;
      const base = round2(perAdult * adults + perAdult * 0.75 * children + perAdult * 0.1 * infants);
      const taxes = 45 * request.legs.length * (adults + children);
      offers.push({
        id: `mock-${n + 1}`,
        provider: this.name,
        itineraries,
        price: { total: round2(base + taxes), base, taxes, currency: 'USD' },
        passengers: { ...request.passengers },
        validatingCarrier: carrier,
        seatsLeft: 9 - n * 3,
        raw: { offerNumber: n + 1, repriced: false } satisfies MockRaw,
      });
    }
    record('search', request, { offers: offers.length });
    return offers;
  }

  async price(offer: Offer): Promise<PricedOffer> {
    const raw = offer.raw as MockRaw;
    // The third offer "sells out" its fare class, so pricing finds a dearer one.
    const changes = raw.offerNumber === 3 && !raw.repriced;
    const total = changes ? round2(offer.price.total * 1.08) : offer.price.total;
    const priced: PricedOffer = {
      ...offer,
      price: { ...offer.price, total },
      raw: { ...raw, repriced: true } satisfies MockRaw,
      priced: true,
      documentRequired: raw.offerNumber !== 2,
    };
    record('price', { offer: raw }, { total, currency: priced.price.currency, documentRequired: priced.documentRequired });
    return priced;
  }

  async getFareRules(offer: PricedOffer): Promise<FareRules> {
    const { offerNumber } = offer.raw as MockRaw;
    const currency = offer.price.currency;
    const before = 'Before departure';
    // Offer 1 is semi-flexible, offer 2 is a saver fare, offer 3 is fully flexible.
    const penalties: PenaltyRule[] = {
      1: [
        { type: 'REFUND', noShow: false, allowed: true, fee: { amount: 100, currency }, when: before },
        { type: 'CHANGE', noShow: false, allowed: true, fee: { amount: 50, currency }, when: before },
        { type: 'REFUND', noShow: true, allowed: false },
      ],
      2: [
        { type: 'REFUND', noShow: false, allowed: false, when: before },
        { type: 'CHANGE', noShow: false, allowed: true, fee: { amount: 75, currency }, when: 'From booking to 7 days before departure' },
        { type: 'CHANGE', noShow: false, allowed: false, when: 'From 7 days before departure to departure' },
      ],
      3: [
        { type: 'REFUND', noShow: false, allowed: true, fee: { amount: 0, currency }, when: before },
        { type: 'CHANGE', noShow: false, allowed: true, fee: { amount: 0, currency }, when: before },
      ],
    }[offerNumber as 1 | 2 | 3] as PenaltyRule[];
    const text = penalties
      .map((p) => `${p.noShow ? 'NO-SHOW ' : ''}${p.type}: ${p.allowed ? `PERMITTED, CHARGE ${currency} ${p.fee?.amount ?? 0}` : 'NOT PERMITTED'}${p.when ? ` (${p.when.toUpperCase()})` : ''}`)
      .join('\n');
    const rules: FareRules = {
      provider: this.name,
      penalties,
      texts: [{ title: `${CARRIERS[offerNumber - 1]} fare rules: penalties`, text: `PE.PENALTIES\n${text}` }],
      raw: { offerNumber },
    };
    record('fare-rules', { offer: offer.raw }, { penalties: penalties.length });
    return rules;
  }

  async getAncillaries(offer: PricedOffer): Promise<AncillaryOption[]> {
    const currency = offer.price.currency;
    const options: AncillaryOption[] = [];
    let position = 0;
    offer.itineraries.forEach((itinerary, journey) => {
      const segments = itinerary.segments.map(() => ++position);
      for (const [kg, amount] of [
        [20, 30],
        [30, 45],
      ]) {
        options.push({
          id: `bag-${journey + 1}-${kg}`,
          type: 'BAG',
          description: `Checked bag ${kg}KG`,
          price: { amount, currency },
          segments,
          raw: { journey: journey + 1, kg },
        });
      }
      // A small cabin per segment: rows 10-13, seats A-F, row 12 is an exit row, a few seats taken.
      for (const segment of segments) {
        for (const row of ['10', '11', '12', '13']) {
          for (const column of ['A', 'B', 'C', 'D', 'E', 'F']) {
            const characteristics = [
              'AF'.includes(column) ? 'window' : 'CD'.includes(column) ? 'aisle' : 'middle',
              ...(row === '12' ? ['exit row'] : []),
            ];
            const number = `${row}${column}`;
            options.push({
              id: `seat-${segment}-${number}`,
              type: 'SEAT',
              description: `Seat ${number} (${characteristics.join(', ')})`,
              price: { amount: (characteristics[0] === 'middle' ? 8 : 12) + (row === '12' ? 10 : 0), currency },
              segments: [segment],
              seat: { number, row, column, available: !['10C', '11D', '12A'].includes(number), characteristics },
              raw: { segment, number },
            });
          }
        }
      }
    });
    record('ancillaries', { offer: offer.raw }, { bags: options.filter((o) => o.type === 'BAG').length, seats: options.length });
    return options;
  }

  async book({ offer, passengers, contact }: BookRequest): Promise<Booking> {
    const deadline = utcTime(24);
    const booking: Booking = {
      provider: this.name,
      id: `MOCK${randomDigits(8)}`,
      status: 'booked',
      providerStatus: 'HELD',
      pnr: randomLetters(6),
      airlinePnr: randomLetters(6),
      passengers: passengers.map((p) => ({ type: p.type, firstName: p.firstName, lastName: p.lastName, ticketNumbers: [] })),
      itineraries: offer.itineraries,
      price: offer.price,
      ticketingDeadline: deadline,
      ancillaries: passengers.flatMap((p) =>
        (p.ancillaries ?? []).map((o) => ({
          passenger: `${p.firstName} ${p.lastName}`,
          type: o.type,
          description: o.description,
          segments: o.segments,
          price: o.price,
        })),
      ),
      raw: { contact },
    };
    this.#bookings.set(booking.id, booking);
    record('book', { offer: offer.raw, passengers, contact }, { id: booking.id, pnr: booking.pnr });
    return structuredClone(booking);
  }

  async issueTicket(bookingId: string): Promise<Booking> {
    const booking = this.#find(bookingId);
    if (booking.status !== 'booked') {
      throw new ProviderError(this.name, 'INVALID_STATUS', `Booking ${bookingId} is ${booking.status}; only held bookings can be ticketed`);
    }
    booking.status = 'ticketed';
    booking.providerStatus = 'TICKETED';
    for (const passenger of booking.passengers) passenger.ticketNumbers = [`999-${randomDigits(10)}`];
    record('ticket', { bookingId }, { status: booking.providerStatus });
    return structuredClone(booking);
  }

  async getBooking(bookingId: string): Promise<Booking> {
    const booking = this.#find(bookingId);
    record('get', { bookingId }, { status: booking.providerStatus });
    return structuredClone(booking);
  }

  async cancel(bookingId: string): Promise<CancelResult> {
    const booking = this.#find(bookingId);
    if (booking.status === 'ticketed') {
      throw new ProviderError(this.name, 'ALREADY_TICKETED', 'Ticketed bookings cannot be cancelled. Void or refund them instead.');
    }
    if (booking.status === 'cancelled') {
      throw new ProviderError(this.name, 'ALREADY_CANCELLED', `Booking ${bookingId} is already cancelled`);
    }
    booking.status = 'cancelled';
    booking.providerStatus = 'CANCELLED';
    record('cancel', { bookingId }, { status: booking.providerStatus });
    return { provider: this.name, id: bookingId, status: 'cancelled', raw: { status: booking.providerStatus } };
  }

  async voidTicket(bookingId: string): Promise<AfterSalesResult> {
    const booking = this.#findTicketed(bookingId, 'voided');
    const orderId = `VOID${randomDigits(8)}`;
    booking.status = 'cancelled';
    booking.providerStatus = 'VOIDED';
    booking.afterSales = [...(booking.afterSales ?? []), { type: 'VOID', id: orderId, status: 'VOIDED', createdTime: utcTime() }];
    const result: AfterSalesResult = {
      provider: this.name,
      bookingId,
      type: 'VOID',
      orderId,
      status: 'VOIDED',
      refundAmount: booking.price && { amount: booking.price.total, currency: booking.price.currency },
      raw: { orderId },
    };
    record('void', { bookingId }, { orderId, status: 'VOIDED' });
    return result;
  }

  async quoteRefund(bookingId: string, quoteId?: string): Promise<RefundQuote> {
    const booking = this.#findTicketed(bookingId, 'refunded');
    // Like PKFare, the first answer is "still pricing"; asking again with the quote id gives the amount.
    if (!quoteId) {
      const id = `RQ${randomDigits(8)}`;
      this.#quotes.set(id, bookingId);
      record('refund-quote', { bookingId }, { quoteId: id, status: 'PRICING' });
      return { provider: this.name, bookingId, quoteId: id, ready: false, status: 'PRICING', documentsRequired: false, raw: { quoteId: id } };
    }
    this.#checkQuote(quoteId, bookingId);
    const currency = booking.price?.currency ?? 'USD';
    const total = booking.price?.total ?? 0;
    const penalty = Math.min(total, 100);
    const quote: RefundQuote = {
      provider: this.name,
      bookingId,
      quoteId,
      ready: true,
      status: 'PRICED',
      refundAmount: { amount: round2(total - penalty), currency },
      nonRefundable: { amount: penalty, currency },
      refundMethod: 'Original form of payment',
      documentsRequired: false,
      confirmBy: utcTime(2),
      raw: { quoteId },
    };
    record('refund-quote', { bookingId, quoteId }, { status: 'PRICED', refund: quote.refundAmount });
    return quote;
  }

  async refund(bookingId: string, quoteId?: string): Promise<AfterSalesResult> {
    const booking = this.#findTicketed(bookingId, 'refunded');
    if (quoteId) this.#checkQuote(quoteId, bookingId);
    const orderId = `REFUND${randomDigits(8)}`;
    // As with real providers, the booking cannot be used once a refund is requested.
    booking.status = 'other';
    booking.providerStatus = 'REFUND_REQUESTED';
    booking.afterSales = [...(booking.afterSales ?? []), { type: 'REFUND', id: orderId, status: 'UNDER_REVIEW', createdTime: utcTime() }];
    const total = booking.price?.total ?? 0;
    const result: AfterSalesResult = {
      provider: this.name,
      bookingId,
      type: 'REFUND',
      orderId,
      status: 'UNDER_REVIEW',
      refundAmount: { amount: round2(total - Math.min(total, 100)), currency: booking.price?.currency ?? 'USD' },
      raw: { orderId, quoteId },
    };
    record('refund', { bookingId, quoteId }, { orderId, status: 'UNDER_REVIEW' });
    return result;
  }

  #findTicketed(bookingId: string, action: string): Booking {
    const booking = this.#find(bookingId);
    if (booking.status !== 'ticketed') {
      throw new ProviderError(this.name, 'NOT_TICKETED', `Booking ${bookingId} is ${booking.status}; only ticketed bookings can be ${action}`);
    }
    return booking;
  }

  #checkQuote(quoteId: string, bookingId: string) {
    if (this.#quotes.get(quoteId) !== bookingId) {
      throw new ProviderError(this.name, 'QUOTE_NOT_FOUND', `No refund quote ${quoteId} for booking ${bookingId}`);
    }
  }

  #find(bookingId: string): Booking {
    const booking = this.#bookings.get(bookingId);
    if (!booking) throw new ProviderError(this.name, 'NOT_FOUND', `No booking ${bookingId}`);
    return booking;
  }
}
