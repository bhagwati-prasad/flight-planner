// A pretend provider with made-up data, so the whole flow works without credentials.
// It behaves like a real one: pricing the third offer changes its price, tickets are
// only issued for held bookings, ticketed bookings cannot be cancelled (void or refund
// them instead), and a refund quote is "still pricing" the first time it is asked for.

import { randomInt } from 'node:crypto';
import { ProviderError, ValidationError } from '../../booking/errors.ts';
import type {
  AfterSalesResult,
  AfterSalesStatus,
  AncillaryOption,
  BookRequest,
  Booking,
  BookingProvider,
  CancelResult,
  DocumentFile,
  DownloadedFile,
  FareRules,
  Itinerary,
  Money,
  Offer,
  PenaltyRule,
  PriceCheck,
  PricedOffer,
  RefundQuote,
  RefundRequest,
  SearchRequest,
  UploadedDocument,
  VoidRequest,
  Voucher,
  Wallet,
  WalletBalance,
} from '../../booking/types.ts';
import { callLog } from '../../http.ts';

/** Order statuses a void or refund goes through, one step per status check. */
const LIFECYCLE = {
  VOID: ['VOIDED', 'VOID_TO_BE_REIM', 'VOID_REIMED'],
  REFUND: ['UNDER_REVIEW', 'REFD_PRC', 'REFD_TO_BE_REIM', 'REFD_REIMED'],
};

interface MockAfterSalesOrder {
  bookingId: string;
  type: 'VOID' | 'REFUND';
  amount: Money;
  /** Involuntary refunds are paid back as an airline voucher. */
  voucher: boolean;
  passengers: string[];
  step: number;
}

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
  /** The mock wallet tickets are paid from. */
  #walletBalance = 100_000;
  readonly #quotes = new Map<string, { bookingId: string; request: RefundRequest }>();
  /** Booking id -> "passenger:segment" pairs already voided or refunded. */
  readonly #done = new Map<string, Set<string>>();
  /** Uploaded documents and voucher files, by id. */
  readonly #files = new Map<string, DownloadedFile>();
  /** Void and refund orders, followed by getAfterSalesStatus. */
  readonly #orders = new Map<string, MockAfterSalesOrder>();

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
    // Paid from the mock wallet: the fare plus any extras.
    const cost = round2((booking.price?.total ?? 0) + (booking.ancillaries ?? []).reduce((sum, a) => sum + (a.price?.amount ?? 0), 0));
    if (cost > this.#walletBalance) {
      throw new ProviderError(this.name, 'INSUFFICIENT_BALANCE', `The wallet has USD ${this.#walletBalance.toFixed(2)}; these tickets cost USD ${cost.toFixed(2)}`);
    }
    this.#walletBalance = round2(this.#walletBalance - cost);
    booking.status = 'ticketed';
    booking.providerStatus = 'TICKETED';
    for (const passenger of booking.passengers) passenger.ticketNumbers = [`999-${randomDigits(10)}`];
    record('ticket', { bookingId }, { status: booking.providerStatus, paid: cost });
    return structuredClone(booking);
  }

  async checkPrice(bookingId: string): Promise<PriceCheck> {
    const booking = this.#find(bookingId);
    if (booking.status !== 'booked') {
      throw new ProviderError(this.name, 'INVALID_STATUS', `Booking ${bookingId} is ${booking.status}; only held bookings can be price-checked`);
    }
    const check: PriceCheck = {
      provider: this.name,
      bookingId,
      price: booking.price,
      ...(booking.ancillaries?.length ? { extras: booking.ancillaries } : {}),
      pnr: booking.pnr,
      ticketingDeadline: booking.ticketingDeadline,
      validUntil: `${utcTime(0.5)} UTC`,
      raw: { bookingId },
    };
    record('price-check', { bookingId }, { total: booking.price?.total });
    return structuredClone(check);
  }

  async getWalletBalance(): Promise<WalletBalance> {
    const wallet: Wallet = {
      owner: 'MOCK_BUYER',
      main: true,
      status: 'VALID',
      currency: 'USD',
      available: this.#walletBalance,
      withdrawable: this.#walletBalance,
      cash: this.#walletBalance,
      credit: 0,
    };
    record('wallet', {}, { available: this.#walletBalance });
    return { provider: this.name, wallets: [wallet], raw: { available: this.#walletBalance } };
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

  async voidTicket(bookingId: string, request: VoidRequest = {}): Promise<AfterSalesResult> {
    const booking = this.#findTicketed(bookingId, 'voided');
    const chosen = this.#choose(booking, request.passengers);
    const orderId = `VOID${randomDigits(8)}`;
    // Voided passengers lose their tickets; the booking is cancelled once nobody is left.
    for (const n of chosen.passengers) booking.passengers[n - 1].ticketNumbers = [];
    if (this.#markDone(booking, chosen.pairs)) {
      booking.status = 'cancelled';
      booking.providerStatus = 'VOIDED';
    }
    booking.afterSales = [
      ...(booking.afterSales ?? []),
      { type: 'VOID', id: orderId, status: 'VOIDED', createdTime: utcTime(), passengers: chosen.names },
    ];
    const result: AfterSalesResult = {
      provider: this.name,
      bookingId,
      type: 'VOID',
      orderId,
      status: 'VOIDED',
      refundAmount: this.#amounts(booking, chosen.share, { type: 'INVOLUNTARY' }, 0).refund, // a void pays it all back
      raw: { orderId, passengers: chosen.passengers },
    };
    this.#orders.set(orderId, { bookingId, type: 'VOID', amount: result.refundAmount!, voucher: false, passengers: chosen.names, step: 0 });
    record('void', { bookingId, ...request }, { orderId, status: 'VOIDED' });
    return result;
  }

  async quoteRefund(bookingId: string, request: RefundRequest = {}): Promise<RefundQuote> {
    // Like PKFare, a new quote is "still pricing"; asking again with its quote id gives the amount.
    if (request.quoteId) {
      const quote = this.#quote(request.quoteId, bookingId);
      const booking = this.#find(bookingId);
      const chosen = this.#choose(booking, quote.request.passengers, quote.request.segments, false);
      const { refund, penalty } = this.#amounts(booking, chosen.share, quote.request, chosen.passengers.length);
      const priced: RefundQuote = {
        provider: this.name,
        bookingId,
        quoteId: request.quoteId,
        ready: true,
        status: 'PRICED',
        refundAmount: refund,
        nonRefundable: penalty,
        refundMethod: 'Original form of payment',
        documentsRequired: quote.request.type === 'INVOLUNTARY' && !quote.request.documentIds?.length,
        confirmBy: utcTime(2),
        raw: { quoteId: request.quoteId, request: quote.request },
      };
      record('refund-quote', { bookingId, quoteId: request.quoteId }, { status: 'PRICED', refund });
      return priced;
    }
    const booking = this.#findTicketed(bookingId, 'refunded');
    this.#choose(booking, request.passengers, request.segments);
    const quoteId = `RQ${randomDigits(8)}`;
    this.#quotes.set(quoteId, { bookingId, request });
    record('refund-quote', { bookingId, ...request }, { quoteId, status: 'PRICING' });
    return {
      provider: this.name,
      bookingId,
      quoteId,
      ready: false,
      status: 'PRICING',
      documentsRequired: request.type === 'INVOLUNTARY' && !request.documentIds?.length,
      raw: { quoteId },
    };
  }

  async refund(bookingId: string, request: RefundRequest = {}): Promise<AfterSalesResult> {
    const booking = this.#findTicketed(bookingId, 'refunded');
    // At a quote, the refund covers what the quote covered, with any documents added since.
    const quoted = request.quoteId ? this.#quote(request.quoteId, bookingId).request : undefined;
    const asked: RefundRequest = quoted ? { ...quoted, documentIds: request.documentIds ?? quoted.documentIds } : request;
    if (asked.type === 'INVOLUNTARY' && !asked.documentIds?.length) {
      throw new ProviderError(this.name, 'DOCUMENTS_REQUIRED', 'An involuntary refund needs supporting documents. Upload them first.');
    }
    const unknown = (asked.documentIds ?? []).find((id) => !this.#files.has(id));
    if (unknown) throw new ProviderError(this.name, 'DOCUMENT_NOT_FOUND', `No uploaded document ${unknown}`);

    const chosen = this.#choose(booking, asked.passengers, asked.segments);
    const orderId = `REFUND${randomDigits(8)}`;
    // As with real providers, refunded tickets cannot be used again; once all are refunded, neither can the booking.
    if (this.#markDone(booking, chosen.pairs)) {
      booking.status = 'other';
      booking.providerStatus = 'REFUND_REQUESTED';
    }
    booking.afterSales = [
      ...(booking.afterSales ?? []),
      { type: 'REFUND', id: orderId, status: 'UNDER_REVIEW', createdTime: utcTime(), passengers: chosen.names },
    ];
    const result: AfterSalesResult = {
      provider: this.name,
      bookingId,
      type: 'REFUND',
      orderId,
      status: 'UNDER_REVIEW',
      refundAmount: this.#amounts(booking, chosen.share, asked, chosen.passengers.length).refund,
      raw: { orderId, request: asked },
    };
    this.#orders.set(orderId, {
      bookingId,
      type: 'REFUND',
      amount: result.refundAmount!,
      voucher: asked.type === 'INVOLUNTARY',
      passengers: chosen.names,
      step: 0,
    });
    record('refund', { bookingId, ...request }, { orderId, status: 'UNDER_REVIEW' });
    return result;
  }

  async uploadDocument(file: DocumentFile): Promise<UploadedDocument> {
    const id = `DOC${randomDigits(8)}`;
    this.#files.set(id, { name: file.name, type: file.type, data: file.data });
    record('upload-document', { name: file.name, type: file.type, bytes: file.data.length }, { id });
    return { id, name: file.name, raw: { id, type: file.type, bytes: file.data.length } };
  }

  async getAfterSalesStatus(orderId: string): Promise<AfterSalesStatus> {
    const order = this.#orders.get(orderId);
    if (!order) throw new ProviderError(this.name, 'NOT_FOUND', `No void or refund order ${orderId}`);
    // Each check moves the order one step on, so the whole lifecycle can be followed by clicking.
    const steps = LIFECYCLE[order.type];
    order.step = Math.min(order.step + 1, steps.length - 1);
    const status = steps[order.step];
    const booking = this.#bookings.get(order.bookingId);
    const listed = booking?.afterSales?.find((o) => o.id === orderId);
    if (listed) listed.status = status;

    const result: AfterSalesStatus = { provider: this.name, orderId, type: order.type, status, refundAmount: order.amount, raw: { orderId, step: order.step } };
    if (order.step === steps.length - 1) {
      result.reimbursement = {
        status: 'Reimbursed',
        method: order.voucher ? 'Voucher' : 'Prepay',
        amount: order.amount,
        reference: `${order.voucher ? 'VOUCHER' : 'PREPAY'}-${orderId}`,
      };
      if (order.voucher) result.vouchers = [this.#voucher(orderId, order)];
    }
    record('after-sales-status', { orderId }, { status, reimbursed: !!result.reimbursement });
    return result;
  }

  async downloadDocument(fileId: string): Promise<DownloadedFile> {
    const file = this.#files.get(fileId);
    if (!file) throw new ProviderError(this.name, 'NOT_FOUND', `No file ${fileId}`);
    record('download', { fileId }, { file: `${file.name} (${file.type}, ${file.data.length} bytes)` });
    return file;
  }

  /** The airline voucher an involuntary refund is paid back with, and its file. */
  #voucher(orderId: string, order: MockAfterSalesOrder): Voucher {
    const fileId = `VCH${orderId.replace(/\D/g, '')}`;
    const number = `999${orderId.replace(/\D/g, '').padStart(10, '0')}`;
    const validUntil = utcTime(24 * 365).slice(0, 10);
    if (!this.#files.has(fileId)) {
      const text = [
        'MOCK AIRLINE VOUCHER',
        `Voucher number: ${number}`,
        `For: ${order.passengers.join(', ')}`,
        `Amount: ${order.amount.currency} ${order.amount.amount.toFixed(2)}`,
        `Valid until: ${validUntil}`,
      ].join('\n');
      this.#files.set(fileId, { name: `voucher-${number}.txt`, type: 'text/plain', data: new TextEncoder().encode(text + '\n') });
    }
    return {
      passenger: order.passengers.join(', '),
      number,
      amount: order.amount,
      validFrom: utcTime().slice(0, 10),
      validUntil,
      usableFor: ['tickets', 'changes'],
      fileId,
    };
  }

  #findTicketed(bookingId: string, action: string): Booking {
    const booking = this.#find(bookingId);
    if (booking.status !== 'ticketed') {
      throw new ProviderError(this.name, 'NOT_TICKETED', `Booking ${bookingId} is ${booking.status}; only ticketed bookings can be ${action}`);
    }
    return booking;
  }

  #quote(quoteId: string, bookingId: string) {
    const quote = this.#quotes.get(quoteId);
    if (quote?.bookingId !== bookingId) {
      throw new ProviderError(this.name, 'QUOTE_NOT_FOUND', `No refund quote ${quoteId} for booking ${bookingId}`);
    }
    return quote;
  }

  /**
   * The passenger and segment numbers asked for (all when none are listed), checked against
   * the booking and, unless `checkDone` is false, against what was already voided or refunded.
   */
  #choose(booking: Booking, passengers?: number[], segments?: number[], checkDone = true) {
    const passengerCount = booking.passengers.length;
    const segmentCount = booking.itineraries.flatMap((it) => it.segments).length;
    for (const n of passengers ?? []) {
      if (n > passengerCount) throw new ValidationError(`passenger ${n} does not exist: the booking has ${passengerCount}`);
    }
    for (const n of segments ?? []) {
      if (n > segmentCount) throw new ValidationError(`segment ${n} does not exist: the booking has ${segmentCount}`);
    }
    const chosenPassengers = passengers?.length ? passengers : booking.passengers.map((_, i) => i + 1);
    const chosenSegments = segments?.length ? segments : Array.from({ length: segmentCount }, (_, i) => i + 1);
    const pairs = chosenPassengers.flatMap((p) => chosenSegments.map((s) => `${p}:${s}`));
    const done = this.#done.get(booking.id) ?? new Set<string>();
    const again = checkDone ? pairs.find((pair) => done.has(pair)) : undefined;
    if (again) {
      const [p, s] = again.split(':');
      throw new ProviderError(this.name, 'ALREADY_DONE', `Passenger ${p} on segment ${s} was already voided or refunded`);
    }
    return {
      passengers: chosenPassengers,
      pairs,
      share: pairs.length / (passengerCount * segmentCount),
      names: chosenPassengers.map((n) => `${booking.passengers[n - 1].firstName} ${booking.passengers[n - 1].lastName}`),
    };
  }

  /** Records passenger/segment pairs as voided or refunded; true once every pair is. */
  #markDone(booking: Booking, pairs: string[]): boolean {
    const done = this.#done.get(booking.id) ?? new Set<string>();
    for (const pair of pairs) done.add(pair);
    this.#done.set(booking.id, done);
    return done.size === booking.passengers.length * booking.itineraries.flatMap((it) => it.segments).length;
  }

  /** Share of the price; a voluntary refund keeps up to 100 per passenger as a penalty. */
  #amounts(booking: Booking, share: number, request: RefundRequest, passengers: number) {
    const currency = booking.price?.currency ?? 'USD';
    const value = round2((booking.price?.total ?? 0) * share);
    const penalty = request.type === 'INVOLUNTARY' ? 0 : Math.min(value, 100 * passengers);
    return { refund: { amount: round2(value - penalty), currency }, penalty: { amount: penalty, currency } };
  }

  #find(bookingId: string): Booking {
    const booking = this.#bookings.get(bookingId);
    if (!booking) throw new ProviderError(this.name, 'NOT_FOUND', `No booking ${bookingId}`);
    return booking;
  }
}
