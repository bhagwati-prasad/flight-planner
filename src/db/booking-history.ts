// The bookings this app has made or opened, per provider, kept in SQLite so they can be
// listed later: neither PKFare nor Amadeus has an API that lists all of a buyer's bookings.

import type { DatabaseSync } from 'node:sqlite';
import type { Booking, BookingStatus } from '../booking/types.ts';

export interface BookingRecord {
  provider: string;
  bookingId: string;
  pnr?: string;
  airlinePnr?: string;
  status?: string;
  providerStatus?: string;
  passengers: string;
  route: string;
  departure?: string;
  price?: { total: number; currency: string };
  createdAt: string;
  updatedAt: string;
}

interface Row {
  provider: string;
  booking_id: string;
  pnr: string | null;
  airline_pnr: string | null;
  status: string | null;
  provider_status: string | null;
  passengers: string;
  route: string;
  departure: string | null;
  price_total: number | null;
  price_currency: string | null;
  created_at: string;
  updated_at: string;
}

function toRecord(row: Row): BookingRecord {
  return {
    provider: row.provider,
    bookingId: row.booking_id,
    pnr: row.pnr ?? undefined,
    airlinePnr: row.airline_pnr ?? undefined,
    status: row.status ?? undefined,
    providerStatus: row.provider_status ?? undefined,
    passengers: row.passengers,
    route: row.route,
    departure: row.departure ?? undefined,
    price: row.price_total === null || row.price_currency === null ? undefined : { total: row.price_total, currency: row.price_currency },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BookingHistory {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /**
   * Records a booking as last seen. What the new answer leaves out (e.g. passengers when a
   * provider returns only a status) keeps its earlier value.
   */
  save(booking: Booking) {
    const segments = booking.itineraries.flatMap((it) => it.segments);
    const route = booking.itineraries
      .filter((it) => it.segments.length)
      .map((it) => `${it.segments[0].origin}→${it.segments.at(-1)!.destination}`)
      .join(', ');
    const now = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO bookings (provider, booking_id, pnr, airline_pnr, status, provider_status, passengers, route,
                               departure, price_total, price_currency, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider, booking_id) DO UPDATE SET
           pnr = COALESCE(excluded.pnr, pnr),
           airline_pnr = COALESCE(excluded.airline_pnr, airline_pnr),
           status = COALESCE(excluded.status, status),
           provider_status = COALESCE(excluded.provider_status, provider_status),
           passengers = COALESCE(NULLIF(excluded.passengers, ''), passengers),
           route = COALESCE(NULLIF(excluded.route, ''), route),
           departure = COALESCE(excluded.departure, departure),
           price_total = COALESCE(excluded.price_total, price_total),
           price_currency = COALESCE(excluded.price_currency, price_currency),
           updated_at = excluded.updated_at`,
      )
      .run(
        booking.provider,
        booking.id,
        booking.pnr ?? null,
        booking.airlinePnr ?? null,
        booking.status,
        booking.providerStatus ?? null,
        booking.passengers.map((p) => `${p.firstName} ${p.lastName}`.trim()).join(', '),
        route,
        segments[0]?.departure ?? null,
        booking.price?.total ?? null,
        booking.price?.currency ?? null,
        now,
        now,
      );
  }

  /** Records a new status for a booking, e.g. after cancelling it. */
  setStatus(provider: string, bookingId: string, status: BookingStatus) {
    this.save({ provider, id: bookingId, status, passengers: [], itineraries: [], raw: null });
  }

  /** A provider's bookings, most recently seen first. */
  list(provider: string): BookingRecord[] {
    return (
      this.#db.prepare('SELECT * FROM bookings WHERE provider = ? ORDER BY updated_at DESC').all(provider) as unknown as Row[]
    ).map(toRecord);
  }
}
