# flight-planner

A small Express app for testing the **PKFare** and **Amadeus** flight booking APIs through
one shared booking interface. It has a web page that walks through the whole flow, and it
shows every request sent to the provider and every response.

Flow: **search → price → (fare rules, bags and seats) → book → issue ticket → view booking → cancel, void or refund**

The plan (epics and stories) is in [PLAN.md](PLAN.md). The provider API docs are in `docs/`.

## Requirements

- Node.js 26 (`.nvmrc` pins it). Node runs the TypeScript files directly, so there is no build step.
- Sandbox credentials for PKFare and/or Amadeus Enterprise. Without them you can still try
  everything with the built-in **mock** provider.

## Run it

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in the credentials in `.env`, then:

```bash
npm start
```

Open http://localhost:3000. Use `npm run dev` instead to restart automatically when a file changes.

## Configuration (`.env`)

| Variable | Used for |
| --- | --- |
| `PORT` | Port to listen on (default 3000) |
| `HTTP_TIMEOUT_MS` | Timeout for each provider call (default 60000) |
| `DB_PATH` | The SQLite database for the booking list (default `data/flight-planner.db`) |
| `PKFARE_BASE_URL` | Default `https://api.pkfare.com` (sandbox). PKFare gives you the production host after UAT. |
| `PKFARE_AUTH` | `legacy` (default): `sign = MD5(partnerId + partnerKey)` in the body. `v2`: Signature V2 HMAC headers. Your PKFare account manager sets which one your Partner ID accepts. |
| `PKFARE_PARTNER_ID` | Always |
| `PKFARE_PARTNER_KEY` | Legacy auth only |
| `PKFARE_KEY_ID`, `PKFARE_SECRET` | Signature V2 only |
| `AMADEUS_BASE_URL` | Default `https://test.travel.api.amadeus.com` (Enterprise test) |
| `AMADEUS_CLIENT_ID`, `AMADEUS_CLIENT_SECRET` | OAuth2 client credentials |
| `AMADEUS_PAYMENT_METHOD` | Form of payment when issuing tickets (default `CASH`) |
| `AMADEUS_CURRENCY` | Optional currency for search results, e.g. `EUR` |

A provider whose variables are missing still appears in the page, marked "not configured",
with the names of the variables to set.

## The booking interface

`src/booking/types.ts` defines the shared models and the interface every provider implements:

```ts
interface BookingProvider {
  search(request: SearchRequest): Promise<Offer[]>;
  price(offer: Offer): Promise<PricedOffer>;
  book(request: BookRequest): Promise<Booking>;
  issueTicket(bookingId: string): Promise<Booking>;
  getBooking(bookingId: string): Promise<Booking>;
  cancel(bookingId: string): Promise<CancelResult>;

  // optional: the API answers 501 for a provider without it
  getFareRules?(offer: PricedOffer): Promise<FareRules>;
  getAncillaries?(offer: PricedOffer): Promise<AncillaryOption[]>;
  voidTicket?(bookingId: string, request?: VoidRequest): Promise<AfterSalesResult>;
  quoteRefund?(bookingId: string, request?: RefundRequest): Promise<RefundQuote>;
  refund?(bookingId: string, request?: RefundRequest): Promise<AfterSalesResult>;
  uploadDocument?(file: DocumentFile): Promise<UploadedDocument>;
  getAfterSalesStatus?(orderId: string): Promise<AfterSalesStatus>;
  downloadDocument?(fileId: string): Promise<DownloadedFile>;
  getQueue?(queueId: string, query?: QueueQuery): Promise<QueuedBooking[]>;
  checkPrice?(bookingId: string): Promise<PriceCheck>;
  getWalletBalance?(): Promise<WalletBalance>;
  markIssuedForTesting?(bookingId: string): Promise<Booking>; // sandbox only
}
```

| Step | PKFare | Amadeus |
| --- | --- | --- |
| search | Shopping V10 | Flight Offers Search v2 |
| price | PrecisePricing V12 | Flight Offers Price |
| book | PreciseBooking V8 | Flight Create Orders |
| issueTicket | OrderPricing V6, then Ticketing, then OrderDetail V14 | Flight Order Issue |
| getBooking | OrderDetail V14 | Flight Order Management (GET) |
| cancel | CancelOrder | Flight Order Management (DELETE) |
| getFareRules | `miniRuleMap` from PrecisePricing, plus Penalty V4 text | Flight Offers Price with `include=detailed-fare-rules` |
| getAncillaries | AncillaryPricing V7 (bags and seats); chosen ones go into PreciseBooking | Flight Offers Price with `include=bags`, and SeatMap Display for seats; chosen bags and seats are priced again before the order |
| voidTicket | OrderDetail, then VoidRequest | not in the specs (501) |
| uploadDocument | UploadAttachmentFile (multipart/form-data) | not in the specs (501) |
| getAfterSalesStatus | CheckRefund and CheckReimbursed | not in the specs (501) |
| downloadDocument | DownloadAttachmentFile | not in the specs (501) |
| quoteRefund | OrderDetail, then RefundPricing; CheckRefundPricing with a `quoteId` | not in the specs (501) |
| refund | OrderDetail, then RefundRequest | not in the specs (501) |
| getQueue | not in the docs (501) | Queue List |
| checkPrice | OrderPricing V6 (price, extras and PNR of a held booking) | not in the specs (501) |
| getWalletBalance | WalletBalance (main wallet and sub-buyer wallets) | not in the specs (501) |
| markIssuedForTesting | ModifyOrderStatus (`/json/buyer/fake/modifyOrder`), then OrderDetail V14; sandbox only | not in the specs (501) |

Every offer and booking keeps the provider's original payload in `raw`, so the next step sends
exactly what the provider expects. Infants are paired with adults in order: the first infant
travels with the first adult.

## REST API

Every response is `{ "data": ..., "calls": [...] }`. On failure it is
`{ "error": { "code", "message", "provider", "details" }, "calls": [...] }`. `calls` lists
the provider requests made for that call, with secrets masked.

| Method and path | Body |
| --- | --- |
| `GET /api/providers` | |
| `GET /api/:provider/bookings` | No body. The bookings made or opened through this app, latest first, with their last known status |
| `GET /api/:provider/queues/:queueId?officeId=&category=&max=` | No body. Amadeus only: the PNRs on an office queue (open one with `GET /api/amadeus/bookings/<PNR>`) |
| `GET /api/:provider/wallet` | No body. Wallet balances: available, withdrawable, cash, credit, temporary credit, deposit |
| `POST /api/:provider/search` | `{ legs: [{ origin, destination, date }], passengers: { adults, children, infants }, cabin?, nonStop?, maxResults? }` |
| `POST /api/:provider/price` | `{ offerId }` |
| `POST /api/:provider/fare-rules` | `{ offerId }`, where `offerId` comes from `/price`. Returns `{ penalties, texts }`. |
| `POST /api/:provider/ancillaries` | `{ offerId }`, where `offerId` comes from `/price`. Returns bag and seat options; book them with `passengers[].ancillaryIds`. |
| `POST /api/:provider/bookings` | `{ offerId, passengers: [...], contact: {...} }`, where `offerId` comes from `/price`. `contact.address` (`{ lines, cityName, postalCode?, countryCode }`) is **required for Amadeus** and optional elsewhere. |
| `GET /api/:provider/bookings/:id` | |
| `POST /api/:provider/bookings/:id/price-check` | No body. The current price of a held booking, with its extras, PNR and ticketing deadline (`PriceCheck`). Changes nothing. |
| `POST /api/:provider/bookings/:id/ticket` | |
| `POST /api/:provider/bookings/:id/mark-issued` | No body. **PKFare sandbox only:** marks a paid booking that is waiting for its tickets as issued, so void and refund can be tried. Returns the `Booking`. |
| `DELETE /api/:provider/bookings/:id` | |
| `POST /api/:provider/bookings/:id/void` | `{ passengers? }` (all when left out) |
| `POST /api/:provider/bookings/:id/refund-quote` | `{ passengers?, segments?, type?, reason?, documentIds?, pnrCancelled? }` for a new quote, or `{ quoteId }` to check one that was not ready |
| `POST /api/:provider/bookings/:id/refund` | The same, plus `quoteId` to refund at a quote. **The refunded tickets are cancelled at once and cannot be restored.** |
| `POST /api/:provider/documents?name=passport.pdf` | The file itself, with `Content-Type: application/octet-stream` (up to 5 MB). Returns `{ id }` for `documentIds`. |
| `GET /api/:provider/after-sales/:orderId` | No body. Status of a void or refund order (ids from `afterSales`): refund amount, reimbursement, vouchers |
| `GET /api/:provider/documents/:fileId` | No body. Returns the file itself (a voucher, EMD or uploaded document); provider calls are in the `X-Provider-Calls` header, base64 JSON |

Price check, wallet and sandbox issue:

- "Check price" (on a held booking) runs PKFare's OrderPricing on its own and shows the fare, the
  extras, the PNR and the ticketing deadline, and says so if the price changed. PKFare wants tickets
  issued within 30 minutes of OrderPricing, so Issue ticket still runs it again first.
- "Wallet balance" (top of the page) shows the PKFare main wallet and any sub-buyer wallets. PKFare
  gives sub-buyer amounts without a currency, and shared sub-buyer wallets without amounts (they use
  the main wallet). The mock has a USD 100,000 wallet that ticketing pays from.
- "Mark issued (sandbox)" calls PKFare's ModifyOrderStatus, which only works in the sandbox and only
  for a paid booking that is waiting for its tickets (status `ticketing`). PKFare answers B034 for any
  other booking. The mock issues its tickets straight away, so it has no such button (501).

Refund options: `passengers` and `segments` are 1-based numbers in the order the booking lists them
(left out = all); `type` is `VOLUNTARY` (default) or `INVOLUNTARY`; `reason` is `PERSONAL` (default,
voluntary only), `ILLNESS`, `SCHEDULE_CHANGE`, `CRISIS` or `VISA_REFUSAL`; `pnrCancelled: true` when the
airline already cancelled the PNR.

`:provider` is `pkfare`, `amadeus` or `mock`. Offers are kept in memory for 30 minutes.

Example with curl:

```bash
curl -s localhost:3000/api/mock/search -H 'content-type: application/json' -d '{"legs":[{"origin":"SIN","destination":"BKK","date":"2027-02-10"}],"passengers":{"adults":1}}'
```

```bash
curl -s localhost:3000/api/mock/price -H 'content-type: application/json' -d '{"offerId":"<id from search>"}'
```

```bash
curl -s localhost:3000/api/mock/bookings -H 'content-type: application/json' -d '{"offerId":"<id from price>","passengers":[{"type":"ADT","firstName":"James","lastName":"Walker","gender":"M","dateOfBirth":"1990-01-15","nationality":"SG","document":{"number":"E1234567","expiryDate":"2031-01-01","issuingCountry":"SG"}}],"contact":{"firstName":"James","lastName":"Walker","email":"james@example.com","phoneCountryCode":"65","phone":"91234567"}}'
```

## Booking lists and the database

Neither PKFare nor Amadeus can list all of your bookings, so the app keeps its own record: every
booking it makes, opens, refreshes, tickets or cancels goes into an SQLite database (Node's built-in
`node:sqlite`). The "Show all … bookings" buttons on the page list them, and Open reads the live
booking. For Amadeus you can also list the bookings on an office queue, which includes ones made
elsewhere, and open them by PNR.

- The database is `data/flight-planner.db` (or `DB_PATH`), and it is committed to the repository.
  It stores booking ids, PNRs, passenger names, route, status and price, but no passports, dates of
  birth, emails or phone numbers. Commit it only with test bookings in it.
- The schema is in `migrations/`, one `.sql` file per change, applied in name order. The app applies
  new migrations when it starts; you can also run them yourself:

```bash
npm run db:migrate
```

To add a table or column, add the next file (e.g. `migrations/002_add_notes.sql`) rather than
editing an applied one.

## Tests

```bash
npm run check
```

This runs the type check (`tsc --noEmit`) and the tests (`node --test`). The provider tests use a
fake `fetch` that answers with the example responses from the docs (`test/fixtures`). They
check every request this app builds and every response it reads, plus the Signature V2 test
vector from the PKFare docs.

## Testing against the real sandboxes

The providers have been checked against the request and response formats in `docs/`, but not
yet against the live PKFare sandbox or Amadeus test environment (stories FP-19 and FP-26 in the
plan). Points to watch:

- **PKFare:** the docs recommend testing with airlines AK, UO and TG in the sandbox. Use real-looking
  names, not "TEST". Booking the same flight twice for the same passengers fails with `B029`, so cancel
  first. Right after booking, ticketing can fail with `B103`, `B107` or `B109` while the airline PNR is
  created; wait about two minutes and try again. Voids are usually only possible on the day of
  ticketing. A refund request cancels the PNR at once, so only refund test bookings you no longer need.
- **Amadeus Enterprise:** some offices need a queuing office id, a ticketing agreement, or a different
  form of payment. Only the form of payment is configurable for now (`AMADEUS_PAYMENT_METHOD`).

## Project layout

```
src/
  server.ts              start the server
  app.ts                 Express app: JSON, static page, API routes, errors
  http.ts                outbound HTTP, call recording, secret masking
  booking/               shared interface, models, errors, passenger numbering
  api/                   REST routes, input validation, in-memory offer store
  db/                    SQLite: migration runner, booking history, migrate script
  providers/
    index.ts             builds the providers from .env
    mock/                made-up data, no credentials needed
    pkfare/              client (legacy + Signature V2 auth), signature, provider mapping
    amadeus/             client (OAuth2 token), provider mapping
migrations/              SQL migrations, applied in name order
data/flight-planner.db   the SQLite database (committed)
public/                  the test page (plain HTML, CSS and JavaScript)
test/                    node:test tests and fixtures taken from the docs
```

To add a provider, implement `BookingProvider` in `src/providers/<name>/` and register it
in `src/providers/index.ts`. The API and the page pick it up automatically.
