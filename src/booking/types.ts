// The shared booking interface and the normalized models every provider maps to.
// Providers (PKFare, Amadeus, mock) implement BookingProvider; the REST API and the
// web page only ever see these types.

export type PassengerType = 'ADT' | 'CHD' | 'INF';
export type Cabin = 'ECONOMY' | 'PREMIUM_ECONOMY' | 'BUSINESS' | 'FIRST';

export interface PassengerCounts {
  adults: number;
  children: number;
  /** Infants without a seat, on an adult's lap. */
  infants: number;
}

/** One leg: a one-way trip has 1, a return trip has 2. */
export interface SearchLeg {
  /** IATA airport or city code, e.g. "SIN". */
  origin: string;
  destination: string;
  /** Departure date, "YYYY-MM-DD". */
  date: string;
}

export interface SearchRequest {
  legs: SearchLeg[];
  passengers: PassengerCounts;
  cabin?: Cabin;
  nonStop?: boolean;
  /** Upper limit on the number of offers returned. */
  maxResults?: number;
}

export interface Segment {
  carrier: string;
  flightNumber: string;
  origin: string;
  destination: string;
  /** Local time at the airport, "YYYY-MM-DDTHH:mm". */
  departure: string;
  arrival: string;
  cabin?: string;
  /** Booking class (RBD), e.g. "Y". */
  bookingClass?: string;
  operatingCarrier?: string;
  aircraft?: string;
  durationMinutes?: number;
}

/** One direction of travel: the outbound or the return, with its connections. */
export interface Itinerary {
  segments: Segment[];
  durationMinutes?: number;
}

export interface Money {
  amount: number;
  currency: string;
}

export interface Price {
  /** Total for all passengers, as the provider will charge it. */
  total: number;
  currency: string;
  base?: number;
  taxes?: number;
}

export interface Offer {
  /** Unique within this server; the REST API assigns it when storing the offer. */
  id: string;
  provider: string;
  itineraries: Itinerary[];
  price: Price;
  passengers: PassengerCounts;
  validatingCarrier?: string;
  /** Last date to issue tickets, when the provider says. */
  lastTicketingDate?: string;
  seatsLeft?: number;
  /** The provider's own data for this offer, sent back on the next step. */
  raw: unknown;
}

export interface PricedOffer extends Offer {
  priced: true;
  /** True when passengers need passport details to book. */
  documentRequired: boolean;
}

export interface TravelDocument {
  /** Passport number. */
  number: string;
  /** "YYYY-MM-DD". */
  expiryDate: string;
  /** 2-letter ISO country code of the issuing country. */
  issuingCountry: string;
}

export interface Passenger {
  type: PassengerType;
  firstName: string;
  lastName: string;
  gender: 'M' | 'F';
  /** "YYYY-MM-DD". */
  dateOfBirth: string;
  /** 2-letter ISO country code. */
  nationality: string;
  document?: TravelDocument;
  /** Bags and seats for this passenger, chosen from getAncillaries. Not for infants. */
  ancillaries?: AncillaryOption[];
}

export interface Contact {
  firstName: string;
  lastName: string;
  email: string;
  /** Country calling code without "+", e.g. "65". */
  phoneCountryCode: string;
  phone: string;
  /** Required by Amadeus (see `BookingProvider.contactAddressRequired`); optional elsewhere. */
  address?: Address;
}

/** A postal address, with the field names Amadeus uses. */
export interface Address {
  /** Street address, then optionally apartment, unit, building or floor (at most 2 lines). */
  lines: string[];
  /** Letters, spaces and hyphens, up to 35, e.g. "Singapore". */
  cityName: string;
  postalCode?: string;
  /** ISO 3166-1 alpha-2, e.g. "SG". */
  countryCode: string;
}

/**
 * Infants are paired with adults in order: the first infant travels with the first
 * adult, the second with the second, and so on.
 */
export interface BookRequest {
  offer: PricedOffer;
  passengers: Passenger[];
  contact: Contact;
}

/** A bag or seat that can be added to a passenger when booking. */
export interface AncillaryOption {
  /** Unique within the offer. The REST API takes it back in passengers[].ancillaryIds. */
  id: string;
  type: 'BAG' | 'SEAT';
  /** e.g. "Checked bag 20KG" or "Seat 12A (window)". */
  description: string;
  price: Money;
  /** Segment numbers (1-based, across the whole trip) it covers: a whole journey for bags, one segment for seats. */
  segments: number[];
  /** For SEAT options. */
  seat?: { number: string; row: string; column: string; available: boolean; characteristics: string[] };
  raw: unknown;
}

/** A bag or seat that is part of a booking. */
export interface BookedAncillary {
  /** Passenger name, "First Last". */
  passenger: string;
  type: 'BAG' | 'SEAT';
  description: string;
  segments?: number[];
  price?: Money;
  /** The provider's status for this item, when it has one. */
  status?: string;
}

export type BookingStatus =
  | 'pending' // being created by the provider
  | 'booked' // held, waiting for payment and ticketing
  | 'ticketing' // payment taken, tickets being issued
  | 'ticketed'
  | 'cancelled'
  | 'failed'
  | 'other'; // anything else (changes, refunds...): see providerStatus

export interface BookedPassenger {
  type: PassengerType;
  firstName: string;
  lastName: string;
  ticketNumbers: string[];
}

/** A void, refund or change order linked to a booking. */
export interface AfterSalesOrder {
  type: 'VOID' | 'REFUND' | 'CHANGE';
  /** The provider's id for this order. */
  id: string;
  /** The provider's status, e.g. "REFD_PRC". */
  status?: string;
  createdTime?: string;
  /** Who it covers, "First Last", when the provider says. */
  passengers?: string[];
}

export interface Booking {
  provider: string;
  /** The provider's booking reference: PKFare order number, Amadeus flight-order id. */
  id: string;
  status: BookingStatus;
  providerStatus?: string;
  /** Reservation record locator. */
  pnr?: string;
  /** The airline's own record locator, when different. */
  airlinePnr?: string;
  passengers: BookedPassenger[];
  itineraries: Itinerary[];
  price?: Price;
  /** Deadline to issue tickets before the booking is released. */
  ticketingDeadline?: string;
  /** Bags and seats in the booking, when the provider reports them. */
  ancillaries?: BookedAncillary[];
  /** Voids, refunds and changes made after ticketing, with their progress. */
  afterSales?: AfterSalesOrder[];
  raw: unknown;
}

export interface CancelResult {
  provider: string;
  id: string;
  status: 'cancelled';
  raw: unknown;
}

export type RefundReason = 'PERSONAL' | 'ILLNESS' | 'SCHEDULE_CHANGE' | 'CRISIS' | 'VISA_REFUSAL';

/** What to void. Every passenger, unless some are listed. */
export interface VoidRequest {
  /** Passenger numbers: 1-based positions in Booking.passengers. */
  passengers?: number[];
}

/** What to refund, and why. Every passenger and segment, unless some are listed. */
export interface RefundRequest {
  /** Passenger numbers: 1-based positions in Booking.passengers. */
  passengers?: number[];
  /** Segment numbers: 1-based positions across Booking.itineraries. */
  segments?: number[];
  /** VOLUNTARY (default) or INVOLUNTARY, e.g. after a schedule change or for illness. */
  type?: 'VOLUNTARY' | 'INVOLUNTARY';
  /** Default PERSONAL, which is only for voluntary refunds. */
  reason?: RefundReason;
  /** Ids from uploadDocument, e.g. a medical certificate or passport copy. */
  documentIds?: string[];
  /** True when the airline already cancelled the PNR before departure. */
  pnrCancelled?: boolean;
  /**
   * An earlier quote: quoteRefund checks it again (other fields are ignored), refund
   * refunds at it.
   */
  quoteId?: string;
}

/** A file to send with an after-sales request. */
export interface DocumentFile {
  name: string;
  /** MIME type, e.g. "application/pdf". */
  type: string;
  data: Uint8Array;
}

/** What ticketing a held booking would charge right now, as the provider confirms it. */
export interface PriceCheck {
  provider: string;
  bookingId: string;
  /** The fare, taxes and fees for every passenger. */
  price?: Price;
  /** Bags and seats in the booking, at their confirmed prices. */
  extras?: BookedAncillary[];
  pnr?: string;
  ticketingDeadline?: string;
  /** Issue tickets before this, or check again (PKFare allows 30 minutes). */
  validUntil?: string;
  raw: unknown;
}

/** One wallet of the buyer's account with the provider. */
export interface Wallet {
  /** The buyer code it belongs to. */
  owner: string;
  /** The main buyer's wallet, or a sub-buyer's. */
  main: boolean;
  status?: string;
  /** For sub-buyers: SHARED uses the main wallet's money, SEPARATE has its own. */
  sharing?: 'SHARED' | 'SEPARATE';
  currency?: string;
  available?: number;
  withdrawable?: number;
  cash?: number;
  credit?: number;
  temporaryCredit?: number;
  deposit?: number;
}

export interface WalletBalance {
  provider: string;
  wallets: Wallet[];
  raw: unknown;
}

/** A booking (PNR) waiting on an office queue. Open it with getBooking(pnr). */
export interface QueuedBooking {
  pnr: string;
  createdAt?: string;
  passengers: string[];
  /** e.g. "SIN→BKK", when the provider says. */
  route?: string;
  /** e.g. ["TR636 SIN→BKK 2027-01-13T17:40"] */
  flights: string[];
  raw: unknown;
}

export interface QueueQuery {
  /** Office whose queue to read, when it is not the default one. */
  officeId?: string;
  /** Queue category, default 0. */
  category?: number;
  /** Most bookings to return. */
  max?: number;
}

/** A file downloaded from the provider, e.g. an airline voucher. */
export interface DownloadedFile {
  name: string;
  type: string;
  data: Uint8Array;
}

/** An airline voucher (or EMD) given instead of money. */
export interface Voucher {
  passenger?: string;
  number?: string;
  amount?: Money;
  validFrom?: string;
  validUntil?: string;
  /** What it can pay for, e.g. "tickets", "changes", "ancillaries". */
  usableFor?: string[];
  /** Download it with downloadDocument. */
  fileId?: string;
}

/** How far a refund or void order has got, down to the money (or vouchers) paid back. */
export interface AfterSalesStatus {
  provider: string;
  /** The refund or void order id, as in Booking.afterSales. */
  orderId: string;
  type?: 'REFUND' | 'VOID';
  /** The provider's status for the order, e.g. "Under review". */
  status?: string;
  refundAmount?: Money;
  /** Paid back yet? How, how much, and the payment reference. */
  reimbursement?: { status?: string; method?: string; amount?: Money; reference?: string };
  vouchers?: Voucher[];
  /** Voucher or EMD files to download that are not tied to one voucher above. */
  fileIds?: string[];
  raw: unknown;
}

export interface UploadedDocument {
  /** Pass it in RefundRequest.documentIds. */
  id: string;
  name: string;
  raw: unknown;
}

/** What a refund would pay back. */
export interface RefundQuote {
  provider: string;
  bookingId: string;
  /** Pass it to refund(), or back to quoteRefund() to check a quote that is not ready. */
  quoteId?: string;
  /** False while the provider is still working out the amount: ask again later with quoteId. */
  ready: boolean;
  status?: string;
  refundAmount?: Money;
  /** Penalties, non-refundable taxes and fees. */
  nonRefundable?: Money;
  /** How the money comes back, e.g. "Airline voucher". */
  refundMethod?: string;
  /** True when the provider needs documents (e.g. a passport copy) with the refund request. */
  documentsRequired: boolean;
  /** Last time to request the refund at this quote. */
  confirmBy?: string;
  raw: unknown;
}

/** A void or refund request the provider accepted. Its progress shows in getBooking's afterSales. */
export interface AfterSalesResult {
  provider: string;
  bookingId: string;
  type: 'VOID' | 'REFUND';
  /** The provider's id for the void or refund order. */
  orderId?: string;
  status?: string;
  refundAmount?: Money;
  raw: unknown;
}

/** One refund or change rule, e.g. "changes allowed up to 7 days before departure for USD 140". */
export interface PenaltyRule {
  /** REFUND, CHANGE (exchange, reissue, rebook) or OTHER. */
  type: 'REFUND' | 'CHANGE' | 'OTHER';
  /** True when the rule is about not showing up for the flight. */
  noShow: boolean;
  /** false: not allowed. true: allowed, possibly for a fee. undefined: depends on the airline, or not stated. */
  allowed?: boolean;
  /** Fixed fee. With `maxFee` set it is only the maximum. */
  fee?: Money;
  maxFee?: boolean;
  /** Fee as a percentage of the fare. */
  feePercent?: number;
  /** When the rule applies, in words, e.g. "Before any flight is used, from 7 days before departure to departure". */
  when?: string;
  /** Passenger types the rule covers; undefined means all. */
  passengerTypes?: PassengerType[];
  /** Segment numbers (1-based, across the whole trip) the rule covers, when the provider says. */
  segments?: number[];
  note?: string;
}

/** A block of fare rule text, as the airline or GDS writes it. */
export interface FareRuleText {
  title: string;
  text: string;
}

export interface FareRules {
  provider: string;
  /** Structured refund and change rules, when the provider gives them. */
  penalties: PenaltyRule[];
  /** The full rule text. */
  texts: FareRuleText[];
  raw: unknown;
}

/** The booking flow every provider implements. */
export interface BookingProvider {
  readonly name: string;

  /**
   * True when book() needs `contact.address`. Amadeus does: without one its orders fail with
   * 32171 "MANDATORY DATA MISSING: address needed".
   */
  readonly contactAddressRequired?: boolean;

  /** Find offers for the requested legs and passengers. */
  search(request: SearchRequest): Promise<Offer[]>;

  /** Confirm the current price and availability of one offer before booking. */
  price(offer: Offer): Promise<PricedOffer>;

  /** Create a held booking (PNR). Nothing is paid yet. */
  book(request: BookRequest): Promise<Booking>;

  /** Pay for the booking and issue the tickets. */
  issueTicket(bookingId: string): Promise<Booking>;

  /** Read the current state of a booking. */
  getBooking(bookingId: string): Promise<Booking>;

  /** Cancel a booking that has not been ticketed. */
  cancel(bookingId: string): Promise<CancelResult>;

  // ---- Optional steps. The REST API answers 501 for a provider that does not have them. ----

  /** Refund and change rules for a priced offer. */
  getFareRules?(offer: PricedOffer): Promise<FareRules>;

  /** Bags and seats that can be added to a priced offer. Chosen ones go in BookRequest passengers[].ancillaries. */
  getAncillaries?(offer: PricedOffer): Promise<AncillaryOption[]>;

  /** Void tickets: every passenger's, or those listed. Airlines usually allow this only on the day of ticketing. */
  voidTicket?(bookingId: string, request?: VoidRequest): Promise<AfterSalesResult>;

  /** Quote a refund (the whole booking, voluntary, unless the request says otherwise). With quoteId, check that quote again. */
  quoteRefund?(bookingId: string, request?: RefundRequest): Promise<RefundQuote>;

  /** Request a refund, at a quote if the request has one. */
  refund?(bookingId: string, request?: RefundRequest): Promise<AfterSalesResult>;

  /** Upload a supporting document for a refund. */
  uploadDocument?(file: DocumentFile): Promise<UploadedDocument>;

  /** Follow a refund or void order (an id from Booking.afterSales) through to reimbursement. */
  getAfterSalesStatus?(orderId: string): Promise<AfterSalesStatus>;

  /** Download a file by id: a voucher, an EMD, or an uploaded document. */
  downloadDocument?(fileId: string): Promise<DownloadedFile>;

  /** The bookings (PNRs) on an office queue, including ones made outside this app. */
  getQueue?(queueId: string, query?: QueueQuery): Promise<QueuedBooking[]>;

  /** Confirm what issuing tickets for a held booking would charge now, before paying. */
  checkPrice?(bookingId: string): Promise<PriceCheck>;

  /** The balance of the account tickets are paid from. */
  getWalletBalance?(): Promise<WalletBalance>;

  /** Sandbox only: mark a paid booking as ticketed, since the sandbox does not issue tickets itself. */
  markIssuedForTesting?(bookingId: string): Promise<Booking>;
}
