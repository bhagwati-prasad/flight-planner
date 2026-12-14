# Flight Planner: Project Plan

A small Express app (Node 26, TypeScript run directly by Node, no build step) for testing the
**PKFare** and **Amadeus** flight APIs through one shared booking interface.

Status legend: **Done**, **To Do**, **Later** (planned but not in the first release).
Points use a 1, 2, 3, 5, 8 scale.

---

## 1. Decisions

| Topic | Decision | Why |
| --- | --- | --- |
| Runtime | Node 26, TypeScript run directly by Node (`node src/server.ts`) | Node strips the types itself, so there is no build step and the interface is a real `interface`. Only type-only syntax: no `enum`, no `namespace`, no constructor parameter properties. |
| Web framework | Express 5 | Async handlers and errors work without wrappers. |
| Dependencies | `express` only. Dev: `typescript`, `@types/node`, `@types/express` (type checking only) | Keep it simple. Uses Node's built-in `fetch`, `node:crypto`, `node:test` and `--env-file`. |
| Providers | `pkfare`, `amadeus`, `mock`, one provider per request | Each API is tested on its own. The mock lets the UI and tests run with no credentials. |
| PKFare auth | Both legacy `sign = MD5(partnerId + partnerKey)` and Signature V2 (HMAC-SHA256 `X-PK-*` headers), chosen with `PKFARE_AUTH` | The account manager sets the mode per Partner ID. |
| Amadeus | Enterprise (`test.travel.api.amadeus.com`), OAuth2 client credentials | This matches the swagger files in `docs/amadeus-api` and includes ticket issuance. |
| State | Search and priced offers are kept in memory for 30 minutes. Bookings are always read from the provider; the app also records the ones it has seen in SQLite, only to list them (FP-E10). | Restarting the server just means searching again. |
| UI | One static HTML page with plain browser JavaScript, served by Express, calling the same REST API | Nothing to build. The page shows every provider request and response. |
| Scope | Core flow first. Fare rules, ancillaries and void/refund are later epics. | You chose "core first, extras next". |

## 2. The booking flow and how each provider maps to it

`BookingProvider` (in `src/booking/types.ts`) is the shared interface:

| Interface method | Meaning | PKFare API | Amadeus API |
| --- | --- | --- | --- |
| `search(request)` | Find offers | `POST /json/shoppingV10` | `POST /v2/shopping/flight-offers` |
| `price(offer)` | Confirm the price and seats of one offer | `POST /json/precisePricing_V12` | `POST /v1/shopping/flight-offers/pricing` |
| `book({offer, passengers, contact})` | Create a held booking (PNR) | `POST /json/preciseBooking_V8` | `POST /v1/booking/flight-orders` |
| `issueTicket(bookingId)` | Pay and issue tickets | `POST /json/orderPricingV6`, then `POST /json/ticketing` (OrderPricing is mandatory before ticketing) | `POST /v1/booking/flight-orders/{id}/issuance` |
| `getBooking(bookingId)` | Read the current state | `POST /json/orderDetail/v14` | `GET /v1/booking/flight-orders/{id}` |
| `cancel(bookingId)` | Cancel an unticketed booking | `POST /json/cancel` | `DELETE /v1/booking/flight-orders/{id}` |

Normalized booking status: `pending`, `booked`, `ticketing`, `ticketed`, `cancelled`, `failed`,
`other`. The provider's own status is always returned too, as `providerStatus`.

Every normalized object keeps the provider's original payload in `raw`, so the next step can
send exactly what the provider expects and nothing gets lost in the mapping.

## 3. REST API

All responses look like `{ "data": ..., "calls": [...] }`. Errors look like
`{ "error": { "code", "message", "provider", "details" }, "calls": [...] }`.
`calls` lists every request made to the provider while handling the call (URL, status,
time taken, request and response bodies, with secrets masked).

| Method and path | Body | Returns |
| --- | --- | --- |
| `GET /api/providers` | | Providers and whether each one is configured |
| `POST /api/:provider/search` | `SearchRequest` | `Offer[]` |
| `POST /api/:provider/price` | `{ offerId }` | `PricedOffer` (with `priceChanged`) |
| `POST /api/:provider/fare-rules` | `{ offerId }` (`offerId` of a priced offer) | `FareRules` |
| `POST /api/:provider/bookings` | `{ offerId, passengers, contact }` (`offerId` of a priced offer) | `Booking` |
| `GET /api/:provider/bookings/:id` | | `Booking` |
| `POST /api/:provider/bookings/:id/price-check` | | `PriceCheck` |
| `POST /api/:provider/bookings/:id/ticket` | | `Booking` |
| `POST /api/:provider/bookings/:id/mark-issued` | | `Booking` (PKFare sandbox only) |
| `GET /api/:provider/wallet` | | `WalletBalance` |
| `DELETE /api/:provider/bookings/:id` | | `CancelResult` |

---

## 4. Epics and stories

### FP-E1: Project foundation (Done)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-1 | As a developer, I can install and start the app with Node 26 and one command. | 2 | Done |
| FP-2 | As a developer, I configure credentials in a `.env` file, with a documented `.env.example`. | 1 | Done |
| FP-3 | As a developer, I get consistent JSON errors, including provider error codes. | 2 | Done |
| FP-4 | As a developer, I can run type checking and tests with `npm run check`. | 2 | Done |

Acceptance criteria:
- FP-1: `npm install && npm start` serves the app on `PORT` (default 3000). `engines.node` is `>=26`. `.nvmrc` pins 26.
- FP-2: Node's `--env-file-if-exists=.env` loads the file, so there is no dotenv dependency. A missing variable for a provider marks that provider "not configured" and says which variable is missing; it does not crash the server.
- FP-3: Invalid input gives 400 with a readable message. Provider errors give 502 with the provider's own code and message (for example PKFare `B003 Illegal sign`). An unknown provider gives 404.
- FP-4: `npm run typecheck` (`tsc --noEmit`) and `npm test` (`node --test`) both pass.

### FP-E2: Booking interface and REST API (Done)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-5 | Define normalized models (`SearchRequest`, `Offer`, `PricedOffer`, `Passenger`, `Contact`, `Booking`) and the `BookingProvider` interface. | 3 | Done |
| FP-6 | Provider registry: build each provider from the environment and report which ones are configured. | 2 | Done |
| FP-7 | In-memory offer store with a 30-minute expiry, so clients pass short `offerId`s instead of whole offers. | 2 | Done |
| FP-8 | REST routes for search, price, book, get, ticket and cancel, with input validation. | 3 | Done |
| FP-9 | Record each provider HTTP call (request, response, status, time) and return it as `calls`, with secrets masked. | 3 | Done |

Acceptance criteria:
- FP-5: Providers only import from `src/booking`, never from each other. Passenger types are `ADT`, `CHD` and `INF`. Infants are paired with adults in order: the first infant travels with the first adult.
- FP-7: Booking requires an offer that was priced first. An expired or unknown `offerId` gives 404 "offer not found or expired, search again".
- FP-8: Searches allow 1 or 2 legs (one-way, return or open-jaw), 1 to 9 seated passengers, infants no more than adults, IATA codes of 3 letters, and dates as `YYYY-MM-DD`.
- FP-9: The PKFare `sign`, Signature V2 headers, Amadeus `client_secret` and bearer token never appear in `calls` or in logs.

### FP-E3: Mock provider (Done)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-10 | As a tester, I can run the whole flow with no credentials, using made-up but realistic data. | 3 | Done |

Acceptance criteria:
- Search returns 3 offers for the requested legs. Pricing the third offer changes its price, so the UI's price-change warning can be seen.
- Book, then ticket, then get and cancel all work and change status as a real provider would: `booked`, then `ticketed` with ticket numbers, or `cancelled`. Cancelling a ticketed booking fails, as it would with a real provider.

### FP-E4: PKFare provider (Done; not yet tested against the live sandbox)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-11 | PKFare HTTP client with legacy MD5 `sign` authentication. | 2 | Done |
| FP-12 | Signature V2 (HMAC-SHA256 `X-PK-*` headers), checked against the test vector in the docs. | 3 | Done |
| FP-13 | Search: Shopping V10 to `Offer[]` (solutions, then flights, then segments). | 3 | Done |
| FP-14 | Price: PrecisePricing V12, including the `documentRequired` flag (`bookingWithoutCard`). | 3 | Done |
| FP-15 | Book: PreciseBooking V8 (passengers, passports, contact). | 3 | Done |
| FP-16 | Ticket: OrderPricing V6, then Ticketing, then OrderDetail to return the new state. | 3 | Done |
| FP-17 | Get booking: OrderDetail V14, with order status mapped to normalized status. | 2 | Done |
| FP-18 | Cancel: CancelOrder. | 1 | Done |
| FP-19 | Run the full flow in the PKFare sandbox (recommended test airlines: AK, UO, TG) and fix any mapping problems. First run: search worked, pricing failed with P006 because the request sent `Authentication`; fixed (see below), and pricing now works live. Fetching a booking then failed with HTTP 404 (wrong case in the OrderDetail path); fixed, and booking and fetching a booking now work live. Still to try live: fare rules, bags and seats, price check, wallet balance, ticketing, mark issued, cancel, void and refund. | 3 | In progress (you are testing) |

Acceptance criteria:
- Any response with `errorCode` other than `"0"` becomes a provider error with that code and message.
- Total price = (fare + tax + `tktFee`) × passengers of each type, plus `platformServiceFee` and `merchantFee`, as in "Price Breakdown Explanation".
- If OrderPricing fails with B103, B107 or B109 (the PNR is not ready yet), the error says to retry in about two minutes, as the docs advise.
- Unit tests cover the signature test vector and every request and response mapping, using a fake `fetch`.

Live findings (FP-19):
- PKFare wants `authentication` (lowercase) on every request. Many schemas say `Authentication`, but every request example says `authentication`, and the capitalized name was answered with P006 "Invalid parameter" on PrecisePricing V12 (search, which already used lowercase, worked). All requests now send lowercase; a test checks all 16 endpoints.
- OrderDetail answered HTTP 404 on `/json/orderDetail/V14`: the V14 spec's path has a capital V, but its versioning table (and every older version) says `/json/orderDetail/v14`, and PKFare's paths are case-sensitive. Fixed; the other 15 paths were checked against their docs and a test pins all 16. (The older doc pages list the refund, void and file APIs without `/json`; those are the form-encoded `param=` versions, so the `/json` paths are the right ones for JSON.)
- After that, every request was compared with its documented example. Two more changes, to match the examples where they add to the schema: RefundPricing sends `pnr`/`airPnr` on each ticket as well as on the segment, and PreciseBooking sends `sex` in `ancillaryPassenger`. Other differences are optional fields, or numbers sent where examples use strings (search proves PKFare accepts either).

### FP-E5: Amadeus provider (Done; live testing in progress)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-20 | OAuth2 client-credentials token, cached until shortly before it expires. | 2 | Done |
| FP-21 | Search: Flight Offers Search v2 (POST with `X-HTTP-Method-Override: GET`) to `Offer[]`. | 3 | Done |
| FP-22 | Price: Flight Offers Price, including `bookingRequirements` mapped to `documentRequired`. | 2 | Done |
| FP-23 | Book: Flight Create Orders (travelers, documents, contact). | 3 | Done |
| FP-24 | Ticket: Flight Order Issue, with the form of payment set by `AMADEUS_PAYMENT_METHOD` (default `CASH`). | 2 | Done |
| FP-25 | Get booking (Flight Order Management GET) and cancel (DELETE). | 2 | Done |
| FP-26 | Run the full flow in the Amadeus Enterprise test environment and fix any mapping problems (office ID, ticketing agreement, form of payment). First run: booking failed with 32171 MANDATORY DATA MISSING, "address needed" at `/data/contacts[0]/address`; fixed by FP-53. | 3 | In progress (you are testing) |
| FP-53 | Contact address: `contact.address` (`lines`, `cityName`, `postalCode`, `countryCode`, Amadeus's own names), sent as `contacts[0].address`. Required for Amadeus: the API answers 400 without it and Amadeus is not called. Optional elsewhere; PKFare takes it as its `address` and `postcode`. The page has an Address section marked "required for Amadeus". | 1 | Done |

Acceptance criteria:
- Amadeus `errors[]` responses become provider errors (code, title and detail).
- A 401 response clears the cached token and retries once.
- Traveler IDs in the order match the `travelerPricings` of the priced offer.
- The order's contact carries an address: street (1 or 2 lines), city (Amadeus's pattern: letters, spaces, hyphens, up to 35), optional postal code, 2-letter country code. A partly filled address is checked in full for every provider.
- Unit tests cover the token cache and every request and response mapping, using a fake `fetch`.

### FP-E6: Test web page (Done)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-27 | Choose a provider and search (one-way or return, passengers, cabin, non-stop). | 2 | Done |
| FP-28 | See offers, then select one to price it, with a warning when the price changed. | 2 | Done |
| FP-29 | Passenger and contact form generated from the passenger counts, with a "Fill test data" button. | 3 | Done |
| FP-30 | Booking panel with Refresh, Issue ticket and Cancel, plus a "look up a booking by ID" box. | 2 | Done |
| FP-31 | "Provider calls" panel showing every request and response from the last action. | 2 | Done |

### FP-E7: Fare rules and penalties (Done; not yet tested against the live providers)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-32 | Add an optional `getFareRules(offer)` to the interface, with `FareRules` (structured `penalties` plus rule `texts`). `POST /api/:provider/fare-rules` returns 501 for providers that lack it. The mock has it. | 2 | Done |
| FP-33 | PKFare: structured rules from the PrecisePricing `miniRuleMap` (including time windows and fees), plus the rule text from Penalty V4. | 3 | Done |
| FP-34 | Amadeus: pricing with `include=detailed-fare-rules`, mapping `fareRules.rules` and the detailed fare notes. | 3 | Done |
| FP-35 | UI: "Fare rules" button on a priced offer, showing a rules table and the rule text. | 1 | Done |

Acceptance criteria:
- Fare rules need a priced offer, just like booking. An unpriced `offerId` gives 400.
- Each penalty says whether a refund or change is allowed (yes, no, or depends on the airline), the fee (fixed, maximum, or percentage), when it applies, and which passenger types and segments it covers.
- PKFare: PKFare asks for Penalty V4 within 30 minutes of PrecisePricing, which matches the offer store's 30-minute expiry. Rules that repeat for several segments or passenger types are merged into one row.
- Amadeus: `notApplicable: true` means not allowed, and `maxPenaltyAmount` is shown as "up to". The spec has no example with fare rules, so the tests build one from the documented schema.

### FP-E8: Ancillaries: bags and seats (Done; not yet tested against the live providers)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-36 | Add optional `getAncillaries(offer)` to the interface, with `AncillaryOption` (bag or seat, price, segments, seat details). Passengers carry their chosen `ancillaries`, and `Booking.ancillaries` lists booked extras. REST: `POST /api/:provider/ancillaries`, then `passengers[].ancillaryIds` when booking. The mock has bags and a small seat map. | 3 | Done |
| FP-37 | PKFare: bags and seats from AncillaryPricing V7, sent with the passenger in PreciseBooking. Booked extras are read from the PreciseBooking response and from OrderDetail (`ancillaryItems`). | 5 | Done |
| FP-38 | Amadeus bags: pricing with `include=bags`. Chosen bags go into each traveler's `fareDetailsBySegment[].additionalServices`, and the offer is priced again before the order is created. Booked bags and seats are read from the order. | 3 | Done |
| FP-44 | Amadeus seats: SeatMap Display (`POST /v1/shopping/seatmaps`) gives one seat option per seat and segment, open to the travelers the seat map says. Chosen seats go into the traveler's `fareDetailsBySegment[].additionalServices.chargeableSeat`, and the offer is priced again before the order, as for bags. Built on the public Self-Service SeatMap Display spec, because the Enterprise one is not in `docs/` (see `docs/amadeus-api/README.md`). | 5 | Done |
| FP-39 | UI: "Bags and seats" button. Each passenger except infants gets a dropdown per journey for bags and per segment for seats (free seats only), with a running total. The booking panel lists booked extras. | 3 | Done |

Acceptance criteria:
- Extras need a priced offer, and they must be loaded (`POST /ancillaries`) before they can be booked. They are kept with the offer for 30 minutes.
- Booking checks the chosen ids: no extras for infants, at most one bag option per journey and one seat per segment for each passenger, no taken seats, and no seat chosen twice. Unknown ids are refused.
- `Booking.price` stays the fare. Extras are listed separately with their own prices, because providers report them separately.
- PKFare: AncillaryPricing must follow PrecisePricing within 30 minutes. The booking example names the key `ancillaryId` where pricing says `ancillaryKey`, so both are read.
- Amadeus: a bag offered only to some travelers is refused for the others with a 400, before anything is sent. The spec has no example with bag options, so the tests build one from the documented schema.
- Amadeus seats: a seat is offered if any traveler may take it, at that traveler's price (no price means free). Booking checks that the chosen seat is open to that passenger. Bags and seat maps are asked for in parallel; if one fails the other is still offered (some flights have no seat map), and only both failing is an error.
- The SeatMap Display spec in `docs/amadeus-api` is the public Self-Service one (version 1.9.2, from the amadeus4dev GitHub repository). The Enterprise version may differ; replace the file with the Enterprise spec if you have it, and check the mapping against it.

### FP-E9: Void and refund (Done for PKFare and the mock; not yet tested against the live provider)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-40 | Add optional `voidTicket(bookingId)`, `quoteRefund(bookingId, quoteId?)` and `refund(bookingId, quoteId?)` to the interface, plus `Booking.afterSales` listing void, refund and change orders. REST: `POST /api/:provider/bookings/:id/void`, `/refund-quote` and `/refund`, 501 for providers without them. The mock has all three. | 3 | Done |
| FP-41 | PKFare: VoidRequest, RefundPricing (and CheckRefundPricing for a quote that is not ready) and RefundRequest, all built from OrderDetail. OrderDetail now also asks for change, refund and void orders, so refreshing a booking shows their progress. | 5 | Done |
| FP-42 | Amadeus: void and refund are not in the provided specs, so the routes answer 501. | 1 | Done |
| FP-43 | UI: "Void tickets", "Refund quote" and "Request refund" on ticketed bookings, with clear warnings; the quote, its "Check again" button, and the after-sales orders are shown in the booking panel. | 2 | Done |
| FP-45 | Partial voids and refunds (some passengers or segments), involuntary refunds with a reason, and supporting documents (UploadAttachmentFile). Void takes `{ passengers }`; refund quote and refund take `{ passengers, segments, type, reason, documentIds, pnrCancelled, quoteId }`. Documents: `POST /api/:provider/documents?name=…` with the raw file. The page has a "Void and refund options" section. | 5 | Done |
| FP-46 | Follow refunds to the end. `getAfterSalesStatus(orderId)` (`GET /api/:provider/after-sales/:orderId`) gives a void or refund order's status, refund amount, reimbursement and vouchers; `downloadDocument(fileId)` (`GET /api/:provider/documents/:fileId`) returns a voucher, EMD or uploaded file. PKFare: CheckRefund and CheckReimbursed (in parallel), DownloadAttachmentFile. The page has "Check status" per after-sales order and download buttons. | 3 | Done |

Acceptance criteria:
- By default void and refund cover the whole booking, and refunds are voluntary for a personal reason. Passengers and segments are numbered from 1, in the order the booking lists them; numbers the booking does not have give 400.
- An involuntary refund needs a reason other than personal (illness, schedule change, crisis, visa refusal). Documents are uploaded first, then sent by id.
- PKFare: `allPaxOfOrder` is 1 only when every passenger and every segment is included, otherwise PKFare rejects it (B136). Some GDS orders can only be refunded for whole journeys (B166). The two refund APIs name the documents differently (`uploadedFileIds` for pricing, `uploadFilesIds` for the request) and type the reason differently (string, number); both are followed.
- PKFare uploads are `multipart/form-data` with a JSON `param` part, built by hand to match the docs. With Signature V2 the `param` is `{}` and the signature uses `UNSIGNED-PAYLOAD`; the docs do not say whether `param` may be empty, so check this when testing V2 live.
- At a quote, the mock refunds what the quote covered. PKFare checks the request against the quote itself.
- Refund follow-up: CheckRefund only knows refund orders and CheckReimbursed knows refund and void orders, so both are asked and whichever answers is used; the status fails only if both fail. Vouchers listed by both are merged by voucher number (the two APIs type `useFor` differently; both are read). The CheckRefund docs have no example response, so its fixture is built from the schema.
- Downloads come back as the raw file. The provider calls are sent in an `X-Provider-Calls` header (base64 JSON) so the page can still show them. A JSON answer from PKFare to a download is treated as an error.
- The mock moves an order one status on each time it is checked (e.g. UNDER_REVIEW, REFD_PRC, REFD_TO_BE_REIM, REFD_REIMED), and pays involuntary refunds back as a voucher with a file to download.
- A refund quote can be "not ready" (PKFare prices some refunds in the background). Asking again with its `quoteId` checks it; PKFare suggests every 10 minutes.
- The page warns before a refund that the PNR is cancelled at once and the tickets cannot be used again, even if the refund is refused. PKFare's guide says so.
- Buttons follow the status: issue tickets for a held booking, cancel an unpaid one, void or refund a ticketed one.
- PKFare's docs disagree with themselves in places; the code follows the version noted here:
  - VoidRequest: the schema has `VoidRequest.passenger` as a list of strings; the example and description have `voidRequest.passengers` with name, birthday and sex. The example is followed.
  - RefundPricing status: the schema says `1`/`2`/`3`, the examples say "refund pricing"/"refund_priced". Both are read.
  - `lastConfirmTime` (examples) and `lastComfirmTime` (schema) are both read.

---

### FP-E10: Booking lists (Done; Amadeus queues not yet tested live)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-47 | Keep the bookings made or opened through the app in SQLite (Node's built-in `node:sqlite`, no dependency). Schema in `migrations/001_create_bookings.sql`, applied by a small runner when the app starts and by `npm run db:migrate`. The database, `data/flight-planner.db`, is committed. | 3 | Done |
| FP-48 | `GET /api/:provider/bookings` and "Show all PKFare / Amadeus / Mock bookings" buttons: booking id, PNR, passengers, route, departure, last known status, price, last seen, and Open (reads the live booking). Works without the provider's credentials. | 2 | Done |
| FP-49 | Amadeus office queues: `GET /api/:provider/queues/:queueId?officeId=&category=&max=` (Queue List) lists the PNRs on a queue, including bookings made outside the app. Open a PNR through `GET /v1/booking/flight-orders/by-reference`; "Open booking" takes an Amadeus PNR too. | 3 | Done |

Acceptance criteria:
- Neither provider has an API that lists all of a buyer's bookings (PKFare: none in its docs; Amadeus: only Queue List, per office queue), so the list is the app's own record. Bookings made elsewhere appear only on an Amadeus queue.
- A booking is recorded when it is made, opened, refreshed or ticketed, and its status when it is cancelled. A later answer that leaves fields out keeps the earlier values. A database problem is logged and never fails the booking call.
- Only what the list shows is stored: no passports, birth dates, emails or phone numbers, because the database file is committed. Passenger names and booking references are stored; commit the file only with test bookings in it.
- Tests use in-memory databases, so running them never changes the committed file.
- Queue List: the spec's schema has lists where its example has single objects, writes `dateTime` where the example writes `datetime`, and its example links to `/v1/queue-list/pnr?queueNumber=` while the operation is `GET /office/queues/{queue-id}`. The operation's path is used and both shapes are read; check the path when testing live.

### FP-E11: Price check, wallet and sandbox issue (Done; not yet tested against the live provider)

| Key | Story | Points | Status |
| --- | --- | --- | --- |
| FP-50 | Check the price of a held booking without paying: `checkPrice(bookingId)`, `POST /api/:provider/bookings/:id/price-check`. PKFare: OrderPricing V6 (`/json/orderPricingV6`), mapped to the fare, the booked extras, the PNR and the ticketing deadline. The page has "Check price" on a held booking and says when the price changed. | 2 | Done |
| FP-51 | Wallet balance: `getWalletBalance()`, `GET /api/:provider/wallet`. PKFare: WalletBalance (`/json/walletBalance`), the main wallet and sub-buyer wallets. The mock has a USD 100,000 wallet that ticketing pays from, and refuses to ticket when it runs out. A "Wallet balance" button at the top of the page. | 2 | Done |
| FP-52 | Sandbox issue: `markIssuedForTesting(bookingId)`, `POST /api/:provider/bookings/:id/mark-issued`. PKFare: ModifyOrderStatus (`/json/buyer/fake/modifyOrder`), which marks a paid order waiting for its tickets as issued, so that void and refund can be tried in the sandbox; then OrderDetail for the new state. The page has "Mark issued (sandbox)" for a booking in `ticketing`, behind a confirmation. | 2 | Done |

Acceptance criteria:
- None of these is a step of the booking flow, so all three are optional in the interface; Amadeus answers 501 (not in its specs).
- OrderPricing must be at most 30 minutes old when tickets are issued, so Issue ticket keeps running its own OrderPricing first; the price check says until when its price holds.
- OrderPricing writes bags' flights as `journeys` and a seat's segment as a list, unlike PreciseBooking; both are read.
- WalletBalance: sub-buyer amounts come without a currency, and SHARED sub-buyer wallets without amounts; the page says so instead of guessing.
- ModifyOrderStatus answers B034 for an order that is not paid and waiting for tickets; the error says that. The booking it returns is recorded in the bookings list.
- Every PKFare request still carries the lowercase `authentication` object (the test covering every endpoint now has 18 paths).

## 5. Risks and open questions

1. **No live calls from the development container.** PKFare and Amadeus hosts are not reachable
   from the cloud session this was built in. Both providers are tested against the request and
   response shapes in `docs/` using a fake `fetch`. FP-19 and FP-26 need to be run on your machine.
2. **PKFare production host.** The docs only give `https://api.pkfare.com` (sandbox). Production
   is issued after UAT, so it is configurable (`PKFARE_BASE_URL`).
3. **Amadeus Enterprise settings.** Some offices need a `queuingOfficeId`, a ticketing
   agreement, or a different form of payment at issuance. Only the form of payment is
   configurable for now. Others will be added in FP-26 if your office needs them.
4. **Duplicate bookings (PKFare B029).** PKFare refuses a second booking of the same flight for
   the same passengers. Cancel the first booking before re-testing.
