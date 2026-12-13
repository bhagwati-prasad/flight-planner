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
}

export interface Contact {
  firstName: string;
  lastName: string;
  email: string;
  /** Country calling code without "+", e.g. "65". */
  phoneCountryCode: string;
  phone: string;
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
  raw: unknown;
}

export interface CancelResult {
  provider: string;
  id: string;
  status: 'cancelled';
  raw: unknown;
}

/** The booking flow every provider implements. */
export interface BookingProvider {
  readonly name: string;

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
}
