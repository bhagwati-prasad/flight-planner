import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { Booking } from '../src/booking/types.ts';
import { BookingHistory } from '../src/db/booking-history.ts';
import { migrate, openDatabase } from '../src/db/database.ts';

const booking = (overrides: Partial<Booking> = {}): Booking => ({
  provider: 'pkfare',
  id: '917972831324518201',
  status: 'booked',
  providerStatus: 'TO_BE_PAID',
  pnr: 'ABC123',
  passengers: [
    { type: 'ADT', firstName: 'James', lastName: 'Walker', ticketNumbers: [] },
    { type: 'ADT', firstName: 'Emily', lastName: 'Walker', ticketNumbers: [] },
  ],
  itineraries: [
    {
      segments: [
        { carrier: 'TR', flightNumber: '636', origin: 'SIN', destination: 'BKK', departure: '2027-01-13T17:40', arrival: '2027-01-13T19:15' },
      ],
    },
    {
      segments: [
        { carrier: 'TR', flightNumber: '637', origin: 'BKK', destination: 'KUL', departure: '2027-01-20T08:00', arrival: '2027-01-20T11:00' },
        { carrier: 'TR', flightNumber: '455', origin: 'KUL', destination: 'SIN', departure: '2027-01-20T13:00', arrival: '2027-01-20T14:00' },
      ],
    },
  ],
  price: { total: 412.5, currency: 'USD' },
  raw: null,
  ...overrides,
});

describe('database migrations', () => {
  it('applies each migration once, in name order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    writeFileSync(join(dir, '002_add_note.sql'), 'ALTER TABLE things ADD COLUMN note TEXT;');
    writeFileSync(join(dir, '001_create_things.sql'), 'CREATE TABLE things (id INTEGER PRIMARY KEY);');
    const db = new DatabaseSync(':memory:');
    assert.deepEqual(migrate(db, dir), ['001_create_things.sql', '002_add_note.sql']);
    assert.deepEqual(migrate(db, dir), []);
    db.prepare('INSERT INTO things (id, note) VALUES (1, ?)').run('ok');
  });

  it('rolls back a failing migration and says which one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    writeFileSync(join(dir, '001_bad.sql'), 'CREATE TABLE a (id INTEGER); CREATE TABLE oops (;');
    const db = new DatabaseSync(':memory:');
    assert.throws(() => migrate(db, dir), /Migration 001_bad\.sql failed/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'a'").get()!.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM schema_migrations').get()!.n, 0);
  });

  it('creates the bookings table from migrations/', () => {
    const db = openDatabase(':memory:');
    const columns = db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
    assert.ok(columns.includes('booking_id') && columns.includes('passengers') && columns.includes('updated_at'));
  });
});

describe('booking history', () => {
  it('records a booking with its passengers, route, departure and price', () => {
    const history = new BookingHistory(openDatabase(':memory:'));
    history.save(booking());
    const [row] = history.list('pkfare');
    assert.deepEqual({ ...row, createdAt: undefined, updatedAt: undefined }, {
      provider: 'pkfare',
      bookingId: '917972831324518201',
      pnr: 'ABC123',
      airlinePnr: undefined,
      status: 'booked',
      providerStatus: 'TO_BE_PAID',
      passengers: 'James Walker, Emily Walker',
      route: 'SIN→BKK, BKK→SIN',
      departure: '2027-01-13T17:40',
      price: { total: 412.5, currency: 'USD' },
      createdAt: undefined,
      updatedAt: undefined,
    });
  });

  it('updates a booking seen again, keeping what the new answer leaves out', () => {
    const history = new BookingHistory(openDatabase(':memory:'));
    history.save(booking());
    const first = history.list('pkfare')[0];
    // e.g. an answer with only the status and no passengers or journeys
    history.save(booking({ status: 'ticketing', providerStatus: 'ISS_PRC', passengers: [], itineraries: [], price: undefined, pnr: undefined }));
    const [row] = history.list('pkfare');
    assert.deepEqual([row.status, row.providerStatus, row.passengers, row.route, row.pnr, row.price?.total], [
      'ticketing',
      'ISS_PRC',
      'James Walker, Emily Walker',
      'SIN→BKK, BKK→SIN',
      'ABC123',
      412.5,
    ]);
    assert.equal(row.createdAt, first.createdAt);
    assert.equal(history.list('pkfare').length, 1);
  });

  it('records a cancellation, and lists each provider separately, latest first', async () => {
    const history = new BookingHistory(openDatabase(':memory:'));
    history.save(booking({ id: 'A' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    history.save(booking({ id: 'B' }));
    history.save(booking({ provider: 'amadeus', id: 'eJzTd9cPDPMwcQ8BAAtXAmE' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    history.setStatus('pkfare', 'A', 'cancelled');
    assert.deepEqual(
      history.list('pkfare').map((r) => [r.bookingId, r.status]),
      [
        ['A', 'cancelled'],
        ['B', 'booked'],
      ],
    );
    assert.deepEqual(history.list('amadeus').map((r) => r.bookingId), ['eJzTd9cPDPMwcQ8BAAtXAmE']);
    assert.deepEqual(history.list('mock'), []);
  });
});
