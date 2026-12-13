// Checks the JSON sent to the REST API and turns it into the shared booking types.
// All problems are collected and reported together in one 400 response.

import { ValidationError } from '../booking/errors.ts';
import type {
  AncillaryOption,
  Cabin,
  Contact,
  Passenger,
  PassengerCounts,
  PassengerType,
  PricedOffer,
  SearchLeg,
  SearchRequest,
} from '../booking/types.ts';

const CABINS: Cabin[] = ['ECONOMY', 'PREMIUM_ECONOMY', 'BUSINESS', 'FIRST'];
const PASSENGER_TYPES: PassengerType[] = ['ADT', 'CHD', 'INF'];

type Json = Record<string, any>;

class Problems {
  list: string[] = [];
  add(message: string) {
    this.list.push(message);
  }
  throwIfAny() {
    if (this.list.length) throw new ValidationError(this.list.join('; '), this.list);
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function count(value: unknown, fallback: number): number {
  return value === undefined || value === null || value === '' ? fallback : Number(value);
}

export function parseSearchRequest(body: unknown): SearchRequest {
  const problems = new Problems();
  const input = isObject(body) ? body : {};
  const rawLegs: unknown[] = Array.isArray(input.legs) ? input.legs : [];

  if (rawLegs.length < 1 || rawLegs.length > 2) {
    problems.add('legs must have 1 entry (one-way) or 2 entries (return or open-jaw)');
  }
  const legs: SearchLeg[] = rawLegs.map((raw, i) => {
    const leg = isObject(raw) ? raw : {};
    const origin = text(leg.origin).toUpperCase();
    const destination = text(leg.destination).toUpperCase();
    const date = text(leg.date);
    if (!/^[A-Z]{3}$/.test(origin)) problems.add(`legs[${i}].origin must be a 3-letter IATA code`);
    if (!/^[A-Z]{3}$/.test(destination)) problems.add(`legs[${i}].destination must be a 3-letter IATA code`);
    if (!isDate(date)) problems.add(`legs[${i}].date must be a date as YYYY-MM-DD`);
    return { origin, destination, date };
  });

  const pax = isObject(input.passengers) ? input.passengers : {};
  const passengers: PassengerCounts = {
    adults: count(pax.adults, 1),
    children: count(pax.children, 0),
    infants: count(pax.infants, 0),
  };
  for (const [key, value] of Object.entries(passengers)) {
    if (!Number.isInteger(value) || value < 0) problems.add(`passengers.${key} must be a whole number of 0 or more`);
  }
  if (passengers.adults < 1) problems.add('passengers.adults must be at least 1');
  if (passengers.adults + passengers.children > 9) problems.add('at most 9 passengers with a seat (adults + children)');
  if (passengers.infants > passengers.adults) problems.add('passengers.infants cannot be more than adults');

  const request: SearchRequest = { legs, passengers };
  if (input.cabin !== undefined && input.cabin !== '') {
    if (!CABINS.includes(input.cabin)) problems.add(`cabin must be one of ${CABINS.join(', ')}`);
    else request.cabin = input.cabin;
  }
  if (input.nonStop !== undefined) {
    if (typeof input.nonStop !== 'boolean') problems.add('nonStop must be true or false');
    else request.nonStop = input.nonStop;
  }
  if (input.maxResults !== undefined) {
    const max = Number(input.maxResults);
    if (!Number.isInteger(max) || max < 1 || max > 250) problems.add('maxResults must be a whole number from 1 to 250');
    else request.maxResults = max;
  }

  problems.throwIfAny();
  return request;
}

export function parseOfferId(body: unknown): string {
  const offerId = isObject(body) ? text(body.offerId) : '';
  if (!offerId) throw new ValidationError('offerId is required');
  return offerId;
}

/** Optional quoteId from a refund quote. */
export function parseQuoteId(body: unknown): string | undefined {
  if (!isObject(body) || body.quoteId === undefined || body.quoteId === '') return undefined;
  if (typeof body.quoteId !== 'string') throw new ValidationError('quoteId must be a string');
  return body.quoteId.trim() || undefined;
}

/** Turns a passenger's ancillaryIds into the options loaded for the offer, one per journey (bags) or segment (seats). */
function parseAncillaryIds(
  value: unknown,
  passenger: Passenger,
  options: AncillaryOption[] | undefined,
  where: string,
  problems: Problems,
): AncillaryOption[] | undefined {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return undefined;
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
    problems.add(`${where}.ancillaryIds must be a list of option ids`);
    return undefined;
  }
  if (passenger.type === 'INF') {
    problems.add(`${where}: infants cannot have bags or seats`);
    return undefined;
  }
  if (!options) {
    problems.add(`${where}.ancillaryIds: load the extras for this offer first (POST /api/:provider/ancillaries)`);
    return undefined;
  }
  const chosen: AncillaryOption[] = [];
  const groups = new Set<string>();
  for (const id of value as string[]) {
    const option = options.find((o) => o.id === id);
    if (!option) {
      problems.add(`${where}.ancillaryIds: unknown option "${id}"`);
      continue;
    }
    if (option.seat && !option.seat.available) problems.add(`${where}: seat ${option.seat.number} is taken`);
    const group = `${option.type}:${option.segments.join(',')}`;
    if (groups.has(group)) {
      problems.add(`${where}: choose at most one ${option.type === 'BAG' ? 'bag option per journey' : 'seat per segment'}`);
    }
    groups.add(group);
    chosen.push(option);
  }
  return chosen.length ? chosen : undefined;
}

/**
 * Checks passengers and contact against the priced offer being booked.
 * `ancillaries` are the bags and seats loaded for the offer, if any.
 */
export function parseBookingDetails(
  body: unknown,
  offer: PricedOffer,
  ancillaries?: AncillaryOption[],
): { passengers: Passenger[]; contact: Contact } {
  const problems = new Problems();
  const input = isObject(body) ? body : {};
  const rawPassengers: unknown[] = Array.isArray(input.passengers) ? input.passengers : [];

  const passengers: Passenger[] = rawPassengers.map((raw, i) => {
    const p = isObject(raw) ? raw : {};
    const where = `passengers[${i}]`;
    const passenger: Passenger = {
      type: p.type,
      firstName: text(p.firstName),
      lastName: text(p.lastName),
      gender: p.gender,
      dateOfBirth: text(p.dateOfBirth),
      nationality: text(p.nationality).toUpperCase(),
    };
    if (!PASSENGER_TYPES.includes(passenger.type)) problems.add(`${where}.type must be ADT, CHD or INF`);
    if (!/^[A-Za-z][A-Za-z -]*$/.test(passenger.firstName)) problems.add(`${where}.firstName must be letters only`);
    if (!/^[A-Za-z][A-Za-z -]*$/.test(passenger.lastName)) problems.add(`${where}.lastName must be letters only`);
    if (passenger.gender !== 'M' && passenger.gender !== 'F') problems.add(`${where}.gender must be M or F`);
    if (!isDate(passenger.dateOfBirth)) problems.add(`${where}.dateOfBirth must be a date as YYYY-MM-DD`);
    if (!/^[A-Z]{2}$/.test(passenger.nationality)) problems.add(`${where}.nationality must be a 2-letter country code`);

    const doc = isObject(p.document) ? p.document : undefined;
    if (doc && (text(doc.number) || text(doc.expiryDate) || text(doc.issuingCountry))) {
      passenger.document = {
        number: text(doc.number),
        expiryDate: text(doc.expiryDate),
        issuingCountry: text(doc.issuingCountry).toUpperCase(),
      };
      if (!/^[A-Za-z0-9]{4,20}$/.test(passenger.document.number)) problems.add(`${where}.document.number must be 4 to 20 letters or digits`);
      if (!isDate(passenger.document.expiryDate)) problems.add(`${where}.document.expiryDate must be a date as YYYY-MM-DD`);
      if (!/^[A-Z]{2}$/.test(passenger.document.issuingCountry)) problems.add(`${where}.document.issuingCountry must be a 2-letter country code`);
    } else if (offer.documentRequired) {
      problems.add(`${where}.document is required: this offer needs passport details`);
    }

    const chosen = parseAncillaryIds(p.ancillaryIds, passenger, ancillaries, where, problems);
    if (chosen) passenger.ancillaries = chosen;
    return passenger;
  });

  const seats = passengers.flatMap((p) => p.ancillaries ?? []).filter((o) => o.type === 'SEAT');
  for (const seat of seats.filter((s, i) => seats.findIndex((other) => other.id === s.id) !== i)) {
    problems.add(`seat ${seat.seat?.number ?? seat.id} is chosen for more than one passenger`);
  }

  const wanted = offer.passengers;
  const got = {
    adults: passengers.filter((p) => p.type === 'ADT').length,
    children: passengers.filter((p) => p.type === 'CHD').length,
    infants: passengers.filter((p) => p.type === 'INF').length,
  };
  if (got.adults !== wanted.adults || got.children !== wanted.children || got.infants !== wanted.infants) {
    problems.add(
      `passengers must match the offer: ${wanted.adults} ADT, ${wanted.children} CHD, ${wanted.infants} INF ` +
        `(got ${got.adults} ADT, ${got.children} CHD, ${got.infants} INF)`,
    );
  }

  const c = isObject(input.contact) ? input.contact : {};
  const contact: Contact = {
    firstName: text(c.firstName),
    lastName: text(c.lastName),
    email: text(c.email),
    phoneCountryCode: text(c.phoneCountryCode).replace(/^\+/, ''),
    phone: text(c.phone).replace(/[\s-]/g, ''),
  };
  if (!contact.firstName || !contact.lastName) problems.add('contact.firstName and contact.lastName are required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) problems.add('contact.email must be an email address');
  if (!/^\d{1,4}$/.test(contact.phoneCountryCode)) problems.add('contact.phoneCountryCode must be 1 to 4 digits, e.g. 65');
  if (!/^\d{4,15}$/.test(contact.phone)) problems.add('contact.phone must be 4 to 15 digits');

  problems.throwIfAny();
  return { passengers, contact };
}
