-- Bookings made or opened through this app: one row per provider booking.
-- Only what the booking list shows is kept. No passports, birth dates, emails or phone numbers:
-- data/flight-planner.db is committed to the repository.
CREATE TABLE bookings (
  provider        TEXT NOT NULL,             -- pkfare, amadeus, mock
  booking_id      TEXT NOT NULL,             -- PKFare order number, Amadeus flight-order id
  pnr             TEXT,
  airline_pnr     TEXT,
  status          TEXT,                      -- booked, ticketed, cancelled, ... (last known)
  provider_status TEXT,                      -- the provider's own status, e.g. TO_BE_PAID
  passengers      TEXT NOT NULL DEFAULT '',  -- "James Walker, Emily Walker"
  route           TEXT NOT NULL DEFAULT '',  -- "SIN→BKK, BKK→SIN"
  departure       TEXT,                      -- first departure, local time
  price_total     REAL,
  price_currency  TEXT,
  created_at      TEXT NOT NULL,             -- first seen by this app (UTC, ISO 8601)
  updated_at      TEXT NOT NULL,             -- last seen
  PRIMARY KEY (provider, booking_id)
);

CREATE INDEX bookings_by_provider ON bookings (provider, updated_at DESC);
