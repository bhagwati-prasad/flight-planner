// Checks the JSON sent to the REST API and turns it into the shared booking types.
// All problems are collected and reported together in one 400 response.

import { ValidationError } from '../booking/errors.ts';
import type {
  AncillaryOption,
  Cabin,
  DocumentFile,
  QueueQuery,
  RefundReason,
  RefundRequest,
  VoidRequest,
  Address,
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

const REFUND_REASONS: RefundReason[] = ['PERSONAL', 'ILLNESS', 'SCHEDULE_CHANGE', 'CRISIS', 'VISA_REFUSAL'];

/** Optional list of 1-based numbers, e.g. passengers: [1, 3]. Empty means "all". */
function numberList(value: unknown, field: string, problems: Problems): number[] | undefined {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (!Array.isArray(value) || value.some((n) => !Number.isInteger(n) || n < 1)) {
    problems.add(`${field} must be a list of numbers starting from 1`);
    return undefined;
  }
  if (new Set(value).size !== value.length) problems.add(`${field} lists a number twice`);
  return [...value].sort((a, b) => a - b);
}

function optionalText(value: unknown, field: string, problems: Problems): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    problems.add(`${field} must be a string`);
    return undefined;
  }
  return value.trim() || undefined;
}

export function parseVoidRequest(body: unknown): VoidRequest {
  const problems = new Problems();
  const passengers = numberList(isObject(body) ? body.passengers : undefined, 'passengers', problems);
  problems.throwIfAny();
  return passengers ? { passengers } : {};
}

/** Refund quote and refund bodies. Defaults: everyone, every segment, voluntary, personal reason. */
export function parseRefundRequest(body: unknown): RefundRequest {
  const problems = new Problems();
  const input = isObject(body) ? body : {};
  const request: RefundRequest = {};

  const passengers = numberList(input.passengers, 'passengers', problems);
  if (passengers) request.passengers = passengers;
  const segments = numberList(input.segments, 'segments', problems);
  if (segments) request.segments = segments;

  const type = input.type ?? 'VOLUNTARY';
  if (type !== 'VOLUNTARY' && type !== 'INVOLUNTARY') problems.add('type must be VOLUNTARY or INVOLUNTARY');
  request.type = type;
  const reason = input.reason ?? (type === 'VOLUNTARY' ? 'PERSONAL' : undefined);
  if (reason === undefined) problems.add(`reason is required for an involuntary refund: one of ${REFUND_REASONS.slice(1).join(', ')}`);
  else if (!REFUND_REASONS.includes(reason)) problems.add(`reason must be one of ${REFUND_REASONS.join(', ')}`);
  else if (type === 'INVOLUNTARY' && reason === 'PERSONAL') problems.add('a personal reason makes it a voluntary refund');
  else request.reason = reason;

  if (input.documentIds !== undefined) {
    if (!Array.isArray(input.documentIds) || input.documentIds.some((id) => typeof id !== 'string' || !id.trim())) {
      problems.add('documentIds must be a list of document ids');
    } else if (input.documentIds.length) {
      request.documentIds = input.documentIds.map((id: string) => id.trim());
    }
  }
  if (input.pnrCancelled !== undefined) {
    if (typeof input.pnrCancelled !== 'boolean') problems.add('pnrCancelled must be true or false');
    else if (input.pnrCancelled) request.pnrCancelled = true;
  }
  const quoteId = optionalText(input.quoteId, 'quoteId', problems);
  if (quoteId) request.quoteId = quoteId;

  problems.throwIfAny();
  return request;
}

/** Office queue query: ?officeId=NCE1A0950&category=0&max=20 */
export function parseQueueQuery(queueId: string, query: Record<string, unknown>): QueueQuery {
  const problems = new Problems();
  if (!/^\d{1,3}$/.test(queueId)) problems.add('the queue must be a queue number, e.g. 50');
  const result: QueueQuery = {};
  const officeId = typeof query.officeId === 'string' ? query.officeId.trim().toUpperCase() : '';
  if (officeId) {
    if (!/^[A-Z0-9]{3,12}$/.test(officeId)) problems.add('officeId must be letters and digits, e.g. NCE1A0950');
    else result.officeId = officeId;
  }
  for (const [key, min, max] of [
    ['category', 0, 255],
    ['max', 1, 250],
  ] as const) {
    const raw = query[key];
    if (raw === undefined || raw === '') continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) problems.add(`${key} must be a whole number from ${min} to ${max}`);
    else result[key] = value;
  }
  problems.throwIfAny();
  return result;
}

/** A document upload: the raw file in the body, its name (and optionally MIME type) in the query. */
export function parseDocumentFile(body: unknown, query: Record<string, unknown>): DocumentFile {
  const problems = new Problems();
  const name = typeof query.name === 'string' ? query.name.trim() : '';
  if (!name) problems.add('name is required in the query, e.g. ?name=passport.pdf');
  if (!(body instanceof Buffer) || body.length === 0) {
    problems.add('send the file as the request body with Content-Type: application/octet-stream');
  }
  const type =
    (typeof query.type === 'string' && query.type.trim()) || MIME_TYPES[name.split('.').pop()!.toLowerCase()] || 'application/octet-stream';
  // The type ends up in a multipart header, so only a plain MIME type is accepted.
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(type)) problems.add('type must be a MIME type such as application/pdf');
  problems.throwIfAny();
  return { name, type, data: new Uint8Array(body as Buffer) };
}

const MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  txt: 'text/plain',
};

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
 * `addressRequiredBy` names the provider when it needs the contact's address.
 */
export function parseBookingDetails(
  body: unknown,
  offer: PricedOffer,
  ancillaries?: AncillaryOption[],
  { addressRequiredBy }: { addressRequiredBy?: string } = {},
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

  const address = parseAddress(c.address, problems);
  if (address) contact.address = address;
  else if (addressRequiredBy) problems.add(`contact.address is required for ${addressRequiredBy}: street (lines), cityName and countryCode`);

  problems.throwIfAny();
  return { passengers, contact };
}

/** An address is optional, but when any part of it is given it must be complete. */
function parseAddress(value: unknown, problems: Problems): Address | undefined {
  const a = isObject(value) ? value : {};
  const lines = (Array.isArray(a.lines) ? a.lines : []).map(text).filter(Boolean);
  const cityName = text(a.cityName);
  const postalCode = text(a.postalCode);
  const countryCode = text(a.countryCode).toUpperCase();
  if (!lines.length && !cityName && !postalCode && !countryCode) return undefined;

  if (!lines.length) problems.add('contact.address.lines must start with the street address');
  if (lines.length > 2) problems.add('contact.address.lines takes at most 2 lines');
  // Amadeus's own pattern for cityName.
  if (!/^[A-Za-z -]{1,35}$/.test(cityName)) problems.add('contact.address.cityName must be 1 to 35 letters, spaces or hyphens');
  if (postalCode && !/^[A-Za-z0-9 -]{2,10}$/.test(postalCode)) problems.add('contact.address.postalCode must be 2 to 10 letters, digits, spaces or hyphens');
  if (!/^[A-Z]{2}$/.test(countryCode)) problems.add('contact.address.countryCode must be a 2-letter country code');
  return { lines, cityName, ...(postalCode ? { postalCode } : {}), countryCode };
}
