// Test page for the booking flow. Plain browser JavaScript, no build step.
// Every action calls the app's REST API (/api/:provider/...) and shows the provider calls it made.

const $ = (selector) => document.querySelector(selector);

const state = {
  provider: 'mock',
  /** The priced offer being booked. */
  priced: null,
  /** Bags and seats offered for the priced offer, once loaded. */
  extras: null,
  /** The booking on screen. */
  booking: null,
  /** The last refund quote, and the last void or refund request, for the booking on screen. */
  refundQuote: null,
  afterSalesResult: null,
  /** What to void or refund: passengers, segments, type, reason, documents. */
  afterSalesForm: null,
  /** The last status check of a void or refund order of the booking on screen. */
  afterSalesStatus: null,
  /** The last price check of the booking on screen. */
  priceCheck: null,
};

// ---------- small helpers ----------

/** Creates an element. Text is always inserted as text, never as HTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

function addDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function yearsAgo(years) {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  return d.toISOString().slice(0, 10);
}

function formatMoney(price) {
  if (!price) return '';
  return `${price.currency} ${Number(price.total).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatAmount(money) {
  return money ? formatMoney({ total: money.amount, currency: money.currency }) : '';
}

function formatMinutes(minutes) {
  if (!minutes && minutes !== 0) return '';
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function formatTime(local) {
  if (!local) return '';
  const [date, time] = local.split('T');
  const d = new Date(`${date}T00:00:00Z`);
  const day = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${day} ${time ?? ''}`;
}

function json(value) {
  return JSON.stringify(value, null, 2);
}

/** A collapsible JSON block, rendered only when opened (search responses can be large). */
function jsonDetails(label, value) {
  if (value === undefined) return null;
  const pre = h('pre');
  const details = h('details', {}, h('summary', {}, label), pre);
  details.addEventListener('toggle', () => {
    if (details.open && !pre.textContent) pre.textContent = json(value);
  });
  return details;
}

// ---------- API calls ----------

class ApiError extends Error {}

function showError(error) {
  const box = $('#error');
  if (!error) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren(
    h(
      'div',
      {},
      h('strong', {}, `${error.provider ? `${error.provider} ` : ''}${error.code}: `),
      error.message,
      Array.isArray(error.details) ? null : jsonDetails('Details', error.details),
    ),
  );
}

function showCalls(title, calls, append = false) {
  const list = calls.map((call) =>
    h(
      'div',
      { class: 'call' },
      h(
        'div',
        { class: 'call-head' },
        h('span', { class: `status ${call.status && call.status < 400 ? 'ok' : 'bad'}` }, call.status ?? 'failed'),
        h('span', {}, `${call.method} ${call.url}`),
        h('span', { class: 'muted' }, call.ms !== undefined ? `${call.ms} ms` : ''),
      ),
      call.error ? h('div', { class: 'muted' }, call.error) : null,
      jsonDetails('Request headers', call.requestHeaders),
      jsonDetails('Request body', call.requestBody),
      jsonDetails('Response body', call.responseBody),
    ),
  );
  const section = [h('h3', {}, title), ...(list.length ? list : [h('p', { class: 'muted' }, 'No provider calls.')])];
  if (append) $('#calls').append(...section);
  else $('#calls').replaceChildren(...section);
}

/** Calls the app's API. With appendCalls, the provider calls are added to the panel instead of replacing it. */
async function api(method, path, body, { appendCalls = false } = {}) {
  if (!appendCalls) showError(null);
  const buttons = [...document.querySelectorAll('button')];
  buttons.forEach((b) => (b.disabled = true));
  try {
    const res = await fetch(path, {
      method,
      // A File is sent as it is (document uploads); anything else as JSON.
      headers: body instanceof Blob ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {},
      body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => ({ error: { code: `HTTP_${res.status}`, message: 'The server did not return JSON' } }));
    showCalls(`${method} ${path}`, payload.calls ?? [], appendCalls);
    if (payload.error) {
      showError(payload.error);
      throw new ApiError(payload.error.message);
    }
    return payload.data;
  } catch (err) {
    if (!(err instanceof ApiError)) showError({ code: 'NETWORK', message: err.message });
    throw err;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

const providerPath = (path) => `/api/${state.provider}${path}`;

// ---------- rendering ----------

function renderItinerary(itinerary, index, count) {
  const label = count === 2 ? (index === 0 ? 'Outbound' : 'Return') : `Leg ${index + 1}`;
  const stops = itinerary.segments.length - 1;
  return h(
    'div',
    { class: 'itinerary' },
    h('div', { class: 'muted' }, `${label} · ${formatMinutes(itinerary.durationMinutes)} · ${stops === 0 ? 'non-stop' : `${stops} stop${stops > 1 ? 's' : ''}`}`),
    itinerary.segments.map((s) =>
      h(
        'div',
        { class: 'seg' },
        h('b', {}, `${s.carrier}${s.flightNumber}`),
        ` ${s.origin} ${formatTime(s.departure)} → ${s.destination} ${formatTime(s.arrival)}`,
        h('span', { class: 'muted' }, [s.cabin, s.bookingClass && `class ${s.bookingClass}`, s.operatingCarrier && s.operatingCarrier !== s.carrier && `operated by ${s.operatingCarrier}`].filter(Boolean).map((x) => ` · ${x}`).join('')),
      ),
    ),
  );
}

function renderOffers(offers) {
  if (!offers.length) {
    $('#offers').replaceChildren(h('p', { class: 'muted' }, 'No offers found.'));
    return;
  }
  $('#offers').replaceChildren(
    h('p', { class: 'muted' }, `${offers.length} offers. Select one to confirm its price.`),
    ...offers.map((offer) =>
      h(
        'div',
        { class: 'offer' },
        h('div', {}, offer.itineraries.map((it, i) => renderItinerary(it, i, offer.itineraries.length))),
        h(
          'div',
          { class: 'price' },
          h('strong', {}, formatMoney(offer.price)),
          h('div', { class: 'muted' }, [offer.validatingCarrier, offer.seatsLeft && `${offer.seatsLeft} seats`].filter(Boolean).join(' · ')),
          h('div', { class: 'actions' }, h('button', { type: 'button', onclick: () => priceOffer(offer.id) }, 'Select')),
          jsonDetails('Raw offer', offer.raw),
        ),
      ),
    ),
  );
}

const TYPE_NAMES = { ADT: 'Adult', CHD: 'Child', INF: 'Infant' };

function passengerFieldset(type, n, documentRequired) {
  const prefix = `${type}${n}`;
  return h(
    'fieldset',
    { 'data-type': type, 'data-prefix': prefix },
    h('legend', {}, `${TYPE_NAMES[type]} ${n}`),
    h(
      'div',
      { class: 'grid' },
      h('label', {}, 'First name', h('input', { name: `${prefix}.firstName`, required: true })),
      h('label', {}, 'Last name', h('input', { name: `${prefix}.lastName`, required: true })),
      h('label', {}, 'Gender', h('select', { name: `${prefix}.gender` }, h('option', { value: 'M' }, 'Male'), h('option', { value: 'F' }, 'Female'))),
      h('label', {}, 'Date of birth', h('input', { name: `${prefix}.dateOfBirth`, type: 'date', required: true })),
      h('label', {}, 'Nationality', h('input', { name: `${prefix}.nationality`, maxlength: 2, placeholder: 'SG', required: true })),
      h('label', {}, `Passport number${documentRequired ? '' : ' (optional)'}`, h('input', { name: `${prefix}.docNumber`, required: documentRequired })),
      h('label', {}, 'Passport expiry', h('input', { name: `${prefix}.docExpiry`, type: 'date', required: documentRequired })),
      h('label', {}, 'Issuing country', h('input', { name: `${prefix}.docCountry`, maxlength: 2, placeholder: 'SG', required: documentRequired })),
    ),
  );
}

function renderPriced(offer) {
  $('#priced-section').hidden = false;
  const notes = [];
  if (offer.priceChanged) {
    notes.push(h('div', { class: 'notice' }, `The price changed from ${formatMoney(offer.previousPrice)} to ${formatMoney(offer.price)}. Book only if the new price is fine.`));
  }
  $('#fare-rules').replaceChildren();
  clearExtras();
  $('#priced').replaceChildren(
    ...notes,
    h(
      'div',
      { class: 'offer' },
      h('div', {}, offer.itineraries.map((it, i) => renderItinerary(it, i, offer.itineraries.length))),
      h(
        'div',
        { class: 'price' },
        h('strong', {}, formatMoney(offer.price)),
        h('div', { class: 'muted' }, offer.documentRequired ? 'Passport details required' : 'Passport details optional'),
        offer.lastTicketingDate ? h('div', { class: 'muted' }, `Ticket by ${offer.lastTicketingDate}`) : null,
        jsonDetails('Raw priced offer', offer.raw),
      ),
    ),
  );

  // Keep what was typed when the same passengers are priced again.
  const current = $('#passenger-fields').dataset.offerKey;
  const key = json(offer.passengers);
  if (current === key) return;
  $('#passenger-fields').dataset.offerKey = key;
  const sets = [];
  const { adults, children, infants } = offer.passengers;
  for (let i = 1; i <= adults; i++) sets.push(passengerFieldset('ADT', i, offer.documentRequired));
  for (let i = 1; i <= children; i++) sets.push(passengerFieldset('CHD', i, offer.documentRequired));
  for (let i = 1; i <= infants; i++) sets.push(passengerFieldset('INF', i, offer.documentRequired));
  $('#passenger-fields').replaceChildren(...sets);
}

const RULE_TYPES = { REFUND: 'Refund', CHANGE: 'Change', OTHER: 'Other' };

function formatFee(rule) {
  if (rule.feePercent !== undefined) return `${rule.feePercent}% of fare`;
  if (!rule.fee) return '';
  if (rule.fee.amount === 0 && !rule.maxFee) return 'Free';
  return `${rule.maxFee ? 'Up to ' : ''}${formatMoney({ total: rule.fee.amount, currency: rule.fee.currency })}`;
}

function renderFareRules(rules) {
  const allowed = (rule) => (rule.allowed === true ? 'Yes' : rule.allowed === false ? 'No' : 'Depends');
  const penalties = rules.penalties.length
    ? h(
        'table',
        {},
        h(
          'thead',
          {},
          h('tr', {}, ['Passenger', 'Rule', 'When', 'Allowed', 'Fee', 'Segments', 'Note'].map((title) => h('th', {}, title))),
        ),
        h(
          'tbody',
          {},
          rules.penalties.map((rule) =>
            h(
              'tr',
              {},
              h('td', {}, rule.passengerTypes?.join(', ') ?? 'All'),
              h('td', {}, `${RULE_TYPES[rule.type] ?? rule.type}${rule.noShow ? ' (no-show)' : ''}`),
              h('td', {}, rule.when ?? ''),
              h('td', { class: `allowed ${allowed(rule).toLowerCase()}` }, allowed(rule)),
              h('td', {}, formatFee(rule)),
              h('td', {}, rule.segments?.join(', ') ?? ''),
              h('td', {}, rule.note ?? ''),
            ),
          ),
        ),
      )
    : h('p', { class: 'muted' }, 'No structured refund or change rules from this provider.');

  $('#fare-rules').replaceChildren(
    h(
      'div',
      { class: 'rules' },
      h('h3', {}, 'Fare rules'),
      penalties,
      rules.texts.length
        ? rules.texts.map((t) => h('details', {}, h('summary', {}, t.title), h('pre', {}, t.text)))
        : h('p', { class: 'muted' }, 'No rule text from this provider.'),
      jsonDetails('Raw fare rules', rules.raw),
    ),
  );
}

async function loadFareRules() {
  if (!state.priced) return;
  try {
    renderFareRules(await api('POST', providerPath('/fare-rules'), { offerId: state.priced.id }));
    $('#fare-rules').scrollIntoView({ behavior: 'smooth' });
  } catch {
    // error already shown
  }
}

function clearExtras() {
  state.extras = null;
  document.querySelectorAll('#passenger-fields .extras').forEach((el) => el.remove());
  $('#extras-summary').replaceChildren();
}

/** "SIN→BKK (ZZ100)" for segment numbers of the priced offer. */
function describeSegments(numbers) {
  const trip = state.priced.itineraries.flatMap((it) => it.segments);
  const segments = numbers.map((n) => trip[n - 1]).filter(Boolean);
  if (!segments.length) return numbers.length ? `segments ${numbers.join(', ')}` : 'whole trip';
  const route = `${segments[0].origin}→${segments.at(-1).destination}`;
  return `${route} (${segments.map((s) => `${s.carrier}${s.flightNumber}`).join(', ')})`;
}

function renderExtras(options) {
  state.extras = options;
  document.querySelectorAll('#passenger-fields .extras').forEach((el) => el.remove());
  if (!options.length) {
    $('#extras-summary').replaceChildren('No bags or seats are offered for this flight.');
    return;
  }
  // One dropdown per journey for bags and per segment for seats.
  const groups = new Map();
  for (const option of options) {
    const key = `${option.type}:${option.segments.join(',')}`;
    if (!groups.has(key)) groups.set(key, { type: option.type, segments: option.segments, options: [] });
    if (option.type === 'BAG' || option.seat?.available) groups.get(key).options.push(option);
  }
  for (const fieldset of document.querySelectorAll('#passenger-fields fieldset')) {
    if (fieldset.dataset.type === 'INF') continue; // infants cannot have bags or seats
    const selects = [...groups.values()]
      .filter((g) => g.options.length)
      // in trip order, the bag for a journey before its seats
      .sort((a, b) => (a.segments[0] ?? 0) - (b.segments[0] ?? 0) || a.type.localeCompare(b.type))
      .map((g) =>
        h(
          'label',
          {},
          `${g.type === 'BAG' ? 'Extra bag' : 'Seat'} · ${describeSegments(g.segments)}`,
          h(
            'select',
            { class: 'extra', onchange: updateExtrasSummary },
            h('option', { value: '' }, g.type === 'BAG' ? 'No extra bag' : 'No seat'),
            g.options.map((o) =>
              h('option', { value: o.id }, `${o.type === 'SEAT' ? o.description.replace(/^Seat /, '') : o.description} · ${formatAmount(o.price)}`),
            ),
          ),
        ),
      );
    fieldset.append(h('div', { class: 'extras grid' }, selects));
  }
  updateExtrasSummary();
}

function updateExtrasSummary() {
  if (!state.extras) return;
  const chosen = [...document.querySelectorAll('#passenger-fields select.extra')]
    .map((select) => state.extras.find((o) => o.id === select.value))
    .filter(Boolean);
  const byCurrency = new Map();
  for (const o of chosen) byCurrency.set(o.price.currency, (byCurrency.get(o.price.currency) ?? 0) + o.price.amount);
  const fare = state.priced.price;
  const extras = [...byCurrency].map(([currency, amount]) => formatAmount({ amount, currency }));
  let text = `${chosen.length} extra${chosen.length === 1 ? '' : 's'} chosen`;
  if (chosen.length) text += `: ${extras.join(' + ')}`;
  if (chosen.length && byCurrency.size === 1 && byCurrency.has(fare.currency)) {
    text += `. Fare ${formatMoney(fare)} + extras = ${formatMoney({ total: fare.total + byCurrency.get(fare.currency), currency: fare.currency })}`;
  }
  $('#extras-summary').replaceChildren(text);
}

async function loadExtras() {
  if (!state.priced) return;
  try {
    renderExtras(await api('POST', providerPath('/ancillaries'), { offerId: state.priced.id }));
  } catch {
    // error already shown
  }
}

const REFUND_REASONS = {
  PERSONAL: 'Personal reason',
  ILLNESS: 'Illness',
  SCHEDULE_CHANGE: 'Schedule change',
  CRISIS: 'Crisis',
  VISA_REFUSAL: 'Visa refusal',
};

function tripSegments(booking) {
  return (booking.itineraries ?? []).flatMap((it) => it.segments);
}

/** Everyone and everything, voluntary, personal reason: the default refund. */
function newAfterSalesForm(booking) {
  return {
    open: false,
    passengers: booking.passengers.map((_, i) => i + 1),
    segments: tripSegments(booking).map((_, i) => i + 1),
    type: 'VOLUNTARY',
    reason: 'PERSONAL',
    pnrCancelled: false,
    documents: [],
  };
}

/** The refund request for the options chosen; lists are only sent when they are not "all". */
function refundRequestBody() {
  const form = state.afterSalesForm;
  const body = { type: form.type, reason: form.reason };
  if (form.passengers.length !== state.booking.passengers.length) body.passengers = form.passengers;
  const segmentCount = tripSegments(state.booking).length;
  if (segmentCount && form.segments.length !== segmentCount) body.segments = form.segments;
  const documentIds = form.documents.filter((d) => d.include).map((d) => d.id);
  if (documentIds.length) body.documentIds = documentIds;
  if (form.pnrCancelled) body.pnrCancelled = true;
  return body;
}

/** "passengers 1, 2 on segment 1", or "the whole booking". */
function describeScope(body) {
  const who = body.passengers ? `passenger${body.passengers.length > 1 ? 's' : ''} ${body.passengers.join(', ')}` : 'every passenger';
  const where = body.segments ? ` on segment${body.segments.length > 1 ? 's' : ''} ${body.segments.join(', ')}` : '';
  return !body.passengers && !body.segments ? 'the whole booking' : `${who}${where}`;
}

function checkScope() {
  const form = state.afterSalesForm;
  if (!form.passengers.length || !form.segments.length) {
    showError({ code: 'INVALID_REQUEST', message: 'Choose at least one passenger and one segment in the void and refund options.' });
    return false;
  }
  return true;
}

function toggleNumber(list, n, on) {
  return on ? [...new Set([...list, n])].sort((a, b) => a - b) : list.filter((x) => x !== n);
}

function afterSalesSummary() {
  return `Void and refund options: ${describeScope(refundRequestBody())}, ${state.afterSalesForm.type.toLowerCase()}`;
}

function renderAfterSalesForm(booking) {
  const form = state.afterSalesForm;
  // Changes only update the summary line, so files picked for upload are not lost.
  const changed = () => ($('#after-sales-summary').textContent = afterSalesSummary());
  const checkbox = (label, checked, onchange) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e) => (onchange(e.target.checked), changed()) }), label);
  const segments = tripSegments(booking);
  return h(
    'details',
    { class: 'rules', open: form.open, ontoggle: (e) => (form.open = e.target.open) },
    h('summary', { id: 'after-sales-summary' }, afterSalesSummary()),
    h(
      'div',
      { class: 'grid' },
      h(
        'fieldset',
        {},
        h('legend', {}, 'Passengers'),
        booking.passengers.map((p, i) =>
          checkbox(`${i + 1}. ${p.firstName} ${p.lastName} (${p.type})`, form.passengers.includes(i + 1), (on) => {
            form.passengers = toggleNumber(form.passengers, i + 1, on);
          }),
        ),
      ),
      h(
        'fieldset',
        {},
        h('legend', {}, 'Segments (refund only)'),
        segments.map((s, i) =>
          checkbox(`${i + 1}. ${s.origin}→${s.destination} ${s.carrier}${s.flightNumber}`, form.segments.includes(i + 1), (on) => {
            form.segments = toggleNumber(form.segments, i + 1, on);
          }),
        ),
      ),
      h(
        'fieldset',
        {},
        h('legend', {}, 'Refund'),
        h(
          'label',
          {},
          'Type',
          h(
            'select',
            {
              onchange: (e) => {
                form.type = e.target.value;
                // Personal reasons are for voluntary refunds only.
                if (form.type === 'INVOLUNTARY' && form.reason === 'PERSONAL') form.reason = 'SCHEDULE_CHANGE';
                if (form.type === 'VOLUNTARY') form.reason = 'PERSONAL';
                renderBooking(state.booking);
              },
            },
            h('option', { value: 'VOLUNTARY', selected: form.type === 'VOLUNTARY' }, 'Voluntary'),
            h('option', { value: 'INVOLUNTARY', selected: form.type === 'INVOLUNTARY' }, 'Involuntary'),
          ),
        ),
        h(
          'label',
          {},
          'Reason',
          h(
            'select',
            { onchange: (e) => (form.reason = e.target.value) },
            Object.entries(REFUND_REASONS)
              .filter(([code]) => form.type === 'VOLUNTARY' || code !== 'PERSONAL')
              .map(([code, label]) => h('option', { value: code, selected: form.reason === code }, label)),
          ),
        ),
        checkbox('The airline already cancelled the PNR', form.pnrCancelled, (on) => (form.pnrCancelled = on)),
      ),
      h(
        'fieldset',
        {},
        h('legend', {}, 'Documents'),
        h('p', { class: 'muted' }, 'E.g. a medical certificate or passport copy. Involuntary refunds usually need one. Up to 5 MB each.'),
        h('input', { type: 'file', multiple: true, id: 'document-files' }),
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: uploadDocuments }, 'Upload')),
        form.documents.map((d) =>
          h(
            'div',
            { class: 'document' },
            checkbox(`${d.name} (${d.id})`, d.include, (on) => {
              d.include = on;
            }),
            h('button', { type: 'button', class: 'link', onclick: () => downloadFile(d.id) }, 'Download'),
          ),
        ),
      ),
    ),
  );
}

async function uploadDocuments() {
  const files = [...($('#document-files')?.files ?? [])];
  if (!files.length) return;
  const form = state.afterSalesForm;
  for (const file of files) {
    const query = `name=${encodeURIComponent(file.name)}${file.type ? `&type=${encodeURIComponent(file.type)}` : ''}`;
    try {
      const doc = await api('POST', providerPath(`/documents?${query}`), file, { appendCalls: file !== files[0] });
      form.documents.push({ id: doc.id, name: doc.name, include: true });
    } catch {
      break; // error already shown
    }
  }
  form.open = true;
  renderBooking(state.booking);
}

function renderAfterSales(booking) {
  const parts = [];
  if (booking.status === 'ticketed') parts.push(renderAfterSalesForm(booking));
  const result = state.afterSalesResult;
  if (result?.bookingId === booking.id) {
    parts.push(
      h(
        'div',
        { class: 'notice' },
        `${result.type === 'VOID' ? 'Void' : 'Refund'} requested`,
        result.orderId ? ` · order ${result.orderId}` : '',
        result.status ? ` · ${result.status}` : '',
        result.refundAmount ? ` · refund ${formatAmount(result.refundAmount)}` : '',
        '. Refresh to follow its progress.',
      ),
    );
  }
  const quote = state.refundQuote;
  if (quote?.bookingId === booking.id) {
    const facts = [
      ['Quote', `${quote.quoteId ?? '-'} (${quote.status || (quote.ready ? 'ready' : 'pending')})`],
      ['Refund', formatAmount(quote.refundAmount)],
      ['Not refundable', formatAmount(quote.nonRefundable)],
      ['Paid back as', quote.refundMethod],
      ['Documents needed', quote.documentsRequired ? 'Yes: this app cannot upload them yet' : 'No'],
      ['Request by', quote.confirmBy],
    ].filter(([, value]) => value);
    parts.push(
      h(
        'div',
        { class: 'rules' },
        h('h3', {}, 'Refund quote'),
        quote.ready ? null : h('p', { class: 'muted' }, 'The provider is still working out the amount. PKFare suggests checking again every 10 minutes.'),
        h('dl', { class: 'facts' }, facts.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
        h(
          'div',
          { class: 'actions' },
          quote.ready ? null : h('button', { type: 'button', class: 'secondary', onclick: () => quoteRefund(quote.quoteId) }, 'Check again'),
          quote.ready ? h('button', { type: 'button', class: 'danger', onclick: () => requestRefund(quote.quoteId) }, 'Request refund at this quote') : null,
        ),
        jsonDetails('Raw quote', quote.raw),
      ),
    );
  }
  if (booking.afterSales?.length) {
    parts.push(
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['After-sales order', 'Type', 'Passengers', 'Status', 'Created', ''].map((t) => h('th', {}, t)))),
        h(
          'tbody',
          {},
          booking.afterSales.map((o) =>
            h(
              'tr',
              {},
              h('td', {}, o.id),
              h('td', {}, o.type),
              h('td', {}, o.passengers?.join(', ') ?? ''),
              h('td', {}, o.status ?? ''),
              h('td', {}, o.createdTime ?? ''),
              h('td', {}, o.type === 'CHANGE' ? '' : h('button', { type: 'button', class: 'link', onclick: () => checkAfterSales(o.id) }, 'Check status')),
            ),
          ),
        ),
      ),
    );
  }
  const checked = state.afterSalesStatus;
  if (checked && booking.afterSales?.some((o) => o.id === checked.orderId)) parts.push(renderAfterSalesStatus(checked));
  return parts;
}

function renderAfterSalesStatus(st) {
  const r = st.reimbursement;
  const facts = [
    ['Order', `${st.orderId}${st.type ? ` (${st.type})` : ''}`],
    ['Status', st.status],
    ['Refund', formatAmount(st.refundAmount)],
    ['Reimbursement', r?.status],
    ['Paid back as', r?.method],
    ['Paid back', formatAmount(r?.amount)],
    ['Payment reference', r?.reference],
  ].filter(([, value]) => value);
  return h(
    'div',
    { class: 'rules' },
    h('h3', {}, 'Refund and void status'),
    h('dl', { class: 'facts' }, facts.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
    r ? null : h('p', { class: 'muted' }, 'Not paid back yet. PKFare suggests checking once or twice a day.'),
    st.vouchers?.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['Voucher', 'Passenger', 'Amount', 'Valid', 'Use for', ''].map((t) => h('th', {}, t)))),
          h(
            'tbody',
            {},
            st.vouchers.map((v) =>
              h(
                'tr',
                {},
                h('td', {}, v.number ?? ''),
                h('td', {}, v.passenger ?? ''),
                h('td', {}, formatAmount(v.amount)),
                h('td', {}, [v.validFrom, v.validUntil].filter(Boolean).join(' to ')),
                h('td', {}, v.usableFor?.join(', ') ?? ''),
                h('td', {}, v.fileId ? h('button', { type: 'button', class: 'link', onclick: () => downloadFile(v.fileId) }, 'Download') : ''),
              ),
            ),
          ),
        )
      : null,
    st.fileIds?.length
      ? h('p', {}, 'Files: ', st.fileIds.map((id) => h('button', { type: 'button', class: 'link', onclick: () => downloadFile(id) }, id)))
      : null,
    jsonDetails('Raw status', st.raw),
  );
}

async function checkAfterSales(orderId) {
  try {
    const st = await api('GET', providerPath(`/after-sales/${encodeURIComponent(orderId)}`));
    state.afterSalesStatus = st;
    state.afterSalesResult = null; // the request notice is out of date once there is a status
    // Show the new status in the table without reading the whole booking again.
    const listed = state.booking.afterSales?.find((o) => o.id === orderId);
    if (listed && st.status) listed.status = st.status;
    renderBooking(state.booking);
  } catch {
    // error already shown
  }
}

/** Downloads a file through the app and saves it. Provider calls come in the X-Provider-Calls header. */
async function downloadFile(fileId) {
  showError(null);
  const path = providerPath(`/documents/${encodeURIComponent(fileId)}`);
  try {
    const res = await fetch(path);
    if (res.headers.get('content-type')?.includes('json')) {
      const payload = await res.json();
      showCalls(`GET ${path}`, payload.calls ?? []);
      showError(payload.error ?? { code: `HTTP_${res.status}`, message: 'Download failed' });
      return;
    }
    const encoded = res.headers.get('x-provider-calls');
    const calls = encoded ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))) : [];
    showCalls(`GET ${path}`, calls);
    const disposition = res.headers.get('content-disposition') ?? '';
    const encodedName = disposition.match(/filename\*=[\w-]*''([^;]+)/i)?.[1];
    const name = encodedName ? decodeURIComponent(encodedName) : (disposition.match(/filename="?([^";]+)"?/i)?.[1] ?? fileId);
    const url = URL.createObjectURL(await res.blob());
    const link = h('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    showError({ code: 'NETWORK', message: err.message });
  }
}

function renderBooking(booking) {
  if (state.booking?.id !== booking.id) {
    state.refundQuote = null;
    state.afterSalesResult = null;
    state.afterSalesForm = newAfterSalesForm(booking);
    state.afterSalesStatus = null;
    state.priceCheck = null;
  }
  state.booking = booking;
  // Each action only where it makes sense: pay for a held booking, cancel an unpaid one,
  // void or refund a ticketed one.
  const isHeld = booking.status === 'booked';
  const isUnpaid = isHeld || booking.status === 'pending';
  const isTicketed = booking.status === 'ticketed';
  const facts = [
    ['Booking id', booking.id],
    ['Status', h('span', {}, h('span', { class: `badge ${booking.status}` }, booking.status), booking.providerStatus ? h('span', { class: 'muted' }, ` (${booking.providerStatus})`) : null)],
    ['PNR', booking.pnr],
    ['Airline PNR', booking.airlinePnr],
    ['Price', formatMoney(booking.price)],
    ['Ticket by', booking.ticketingDeadline],
  ].filter(([, value]) => value);

  const parts = [
    h('dl', { class: 'facts' }, facts.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
    booking.passengers?.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, h('th', {}, 'Passenger'), h('th', {}, 'Type'), h('th', {}, 'Tickets'))),
          h('tbody', {}, booking.passengers.map((p) => h('tr', {}, h('td', {}, `${p.firstName} ${p.lastName}`), h('td', {}, p.type), h('td', {}, p.ticketNumbers?.join(', ') || '-')))),
        )
      : null,
    booking.ancillaries?.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['Passenger', 'Extra', 'Segments', 'Price', 'Status'].map((t) => h('th', {}, t)))),
          h(
            'tbody',
            {},
            booking.ancillaries.map((a) =>
              h('tr', {}, h('td', {}, a.passenger), h('td', {}, a.description), h('td', {}, a.segments?.join(', ') ?? ''), h('td', {}, formatAmount(a.price)), h('td', {}, a.status ?? '')),
            ),
          ),
        )
      : null,
    booking.itineraries?.length ? h('div', {}, booking.itineraries.map((it, i) => renderItinerary(it, i, booking.itineraries.length))) : null,
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'button', class: 'secondary', onclick: () => loadBooking(booking.id) }, 'Refresh'),
      h('button', { type: 'button', class: 'secondary', onclick: checkPrice, disabled: !isHeld }, 'Check price'),
      h('button', { type: 'button', onclick: issueTicket, disabled: !isHeld }, 'Issue ticket'),
      h('button', { type: 'button', class: 'secondary', onclick: markIssued, disabled: booking.status !== 'ticketing' }, 'Mark issued (sandbox)'),
      h('button', { type: 'button', class: 'danger', onclick: cancelBooking, disabled: !isUnpaid }, 'Cancel booking'),
      h('button', { type: 'button', class: 'danger', onclick: voidTickets, disabled: !isTicketed }, 'Void tickets'),
      h('button', { type: 'button', class: 'secondary', onclick: () => quoteRefund(), disabled: !isTicketed }, 'Refund quote'),
      h('button', { type: 'button', class: 'danger', onclick: () => requestRefund(), disabled: !isTicketed }, 'Request refund'),
    ),
    state.priceCheck?.bookingId === booking.id && booking.status === 'booked' ? renderPriceCheck(state.priceCheck, booking) : null,
    ...renderAfterSales(booking),
    jsonDetails('Raw booking', booking.raw),
  ];
  // Parts left out are null: drop them rather than print them.
  $('#booking').replaceChildren(...parts.filter(Boolean));
}

// ---------- actions ----------

async function loadProviders() {
  const providers = await api('GET', '/api/providers');
  const select = $('#provider');
  select.replaceChildren(
    ...providers.map((p) => h('option', { value: p.name, disabled: !p.configured }, p.configured ? p.label : `${p.label} (not configured)`)),
  );
  const missing = providers.filter((p) => !p.configured).map((p) => `${p.label}: set ${p.missing.join(', ')}`);
  $('#provider-note').textContent = missing.length ? `In .env: ${missing.join(' · ')}` : '';
  const firstReal = providers.find((p) => p.configured && p.name !== 'mock') ?? providers.find((p) => p.configured);
  if (firstReal) select.value = firstReal.name;
  state.provider = select.value;
  state.providers = providers;
  syncAddressRequired();
  $('#booking-list-buttons').replaceChildren(
    ...providers.map((p) => h('button', { type: 'button', class: 'secondary', onclick: () => showBookingList(p) }, `Show all ${p.label} bookings`)),
  );
}

// ---------- booking lists ----------

/** The bookings made or opened through this app for one provider (kept in the app's database). */
async function showBookingList(provider) {
  let rows;
  try {
    rows = await api('GET', `/api/${provider.name}/bookings`);
  } catch {
    return; // error already shown
  }
  const table = rows.length
    ? h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Booking id', 'PNR', 'Passengers', 'Route', 'Departs', 'Status', 'Price', 'Last seen', ''].map((t) => h('th', {}, t)))),
        h(
          'tbody',
          {},
          rows.map((r) =>
            h(
              'tr',
              {},
              h('td', { class: 'id' }, r.bookingId),
              h('td', {}, r.pnr ?? ''),
              h('td', {}, r.passengers),
              h('td', {}, r.route),
              h('td', {}, formatTime(r.departure)),
              h('td', {}, r.status ? h('span', { class: `badge ${r.status}` }, r.status) : '', r.providerStatus ? h('span', { class: 'muted' }, ` ${r.providerStatus}`) : ''),
              h('td', {}, r.price ? formatMoney(r.price) : ''),
              h('td', { class: 'muted' }, r.updatedAt.slice(0, 16).replace('T', ' ')),
              h('td', {}, h('button', { type: 'button', class: 'link', onclick: () => openListedBooking(provider, r.bookingId) }, 'Open')),
            ),
          ),
        ),
      )
    : h('p', { class: 'muted' }, `No ${provider.label} bookings yet. Bookings you make or open here are listed.`);
  $('#booking-list').replaceChildren(
    h(
      'div',
      { class: 'rules' },
      h('h3', {}, `${provider.label} bookings made or opened here`, h('span', { class: 'muted' }, ` · ${rows.length}, last known status`)),
      h('p', { class: 'muted' }, `${provider.label} has no API that lists all bookings, so this is the app's own record. Open a booking to see its live status.`),
      table,
      provider.name === 'amadeus' ? queueForm(provider) : null,
      h('div', { id: 'queue-list' }),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => $('#booking-list').replaceChildren() }, 'Close list')),
    ),
  );
}

/** Amadeus can list the bookings on an office queue, including ones made elsewhere. */
function queueForm(provider) {
  const form = h(
    'form',
    { class: 'grid queue-form' },
    h('label', {}, 'Queue number', h('input', { name: 'queue', required: true, inputmode: 'numeric', placeholder: '50' })),
    h('label', {}, 'Office ID (optional)', h('input', { name: 'officeId', placeholder: 'NCE1A0950' })),
    h('label', {}, 'Category', h('input', { name: 'category', type: 'number', min: 0, value: 0 })),
    h('label', {}, 'Max', h('input', { name: 'max', type: 'number', min: 1, max: 250, value: 20 })),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'secondary' }, 'Show queue')),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    showQueue(provider, new FormData(form));
  });
  return h('fieldset', {}, h('legend', {}, 'Bookings on an Amadeus office queue'), form);
}

async function showQueue(provider, f) {
  const params = new URLSearchParams();
  for (const key of ['officeId', 'category', 'max']) if (String(f.get(key) ?? '').trim()) params.set(key, String(f.get(key)).trim());
  let queued;
  try {
    queued = await api('GET', `/api/${provider.name}/queues/${encodeURIComponent(String(f.get('queue')).trim())}?${params}`);
  } catch {
    return; // error already shown
  }
  $('#queue-list').replaceChildren(
    queued.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['PNR', 'Created', 'Passengers', 'Route', 'Flights', ''].map((t) => h('th', {}, t)))),
          h(
            'tbody',
            {},
            queued.map((q) =>
              h(
                'tr',
                {},
                h('td', {}, q.pnr),
                h('td', {}, q.createdAt ?? ''),
                h('td', {}, q.passengers.join(', ')),
                h('td', {}, q.route ?? ''),
                h('td', {}, q.flights.join(', ')),
                h('td', {}, h('button', { type: 'button', class: 'link', onclick: () => openListedBooking(provider, q.pnr) }, 'Open')),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No bookings on that queue.'),
  );
}

/** Switches to the booking's provider and reads the booking live. */
function openListedBooking(provider, bookingId) {
  if (!provider.configured) {
    showError({ code: 'PROVIDER_NOT_CONFIGURED', message: `${provider.label} is not configured. Set ${provider.missing.join(', ')} in .env` });
    return;
  }
  if (state.provider !== provider.name) {
    $('#provider').value = provider.name;
    state.provider = provider.name;
    resetFlow();
  }
  loadBooking(bookingId).then(() => $('#booking').scrollIntoView({ behavior: 'smooth' }));
}

/** Amadeus orders need the contact's address; the other providers send it only when it is given. */
function syncAddressRequired() {
  const required = state.provider === 'amadeus';
  const form = $('#book-form');
  for (const name of ['addressLine1', 'cityName', 'countryCode']) form.elements[name].required = required;
}

function resetFlow() {
  syncAddressRequired();
  state.priced = null;
  state.extras = null;
  state.booking = null;
  $('#extras-summary').replaceChildren();
  $('#offers').replaceChildren();
  $('#priced-section').hidden = true;
  $('#booking').replaceChildren();
  $('#passenger-fields').dataset.offerKey = '';
}

async function search(event) {
  event.preventDefault();
  const f = new FormData(event.target);
  const legs = [{ origin: f.get('origin'), destination: f.get('destination'), date: f.get('date') }];
  if (f.get('trip') === 'return') {
    legs.push({ origin: f.get('destination'), destination: f.get('origin'), date: f.get('returnDate') });
  }
  const body = {
    legs,
    passengers: { adults: Number(f.get('adults')), children: Number(f.get('children')), infants: Number(f.get('infants')) },
    nonStop: f.get('nonStop') === 'on',
    maxResults: Number(f.get('maxResults')) || undefined,
  };
  if (f.get('cabin')) body.cabin = f.get('cabin');
  resetFlow();
  $('#offers').replaceChildren(h('p', { class: 'muted' }, 'Searching…'));
  try {
    renderOffers(await api('POST', providerPath('/search'), body));
  } catch {
    $('#offers').replaceChildren();
  }
}

async function priceOffer(offerId) {
  try {
    state.priced = await api('POST', providerPath('/price'), { offerId });
    renderPriced(state.priced);
    $('#priced-section').scrollIntoView({ behavior: 'smooth' });
  } catch {
    // error already shown
  }
}

async function book(event) {
  event.preventDefault();
  const f = new FormData(event.target);
  const passengers = [...document.querySelectorAll('#passenger-fields fieldset')].map((set) => {
    const p = set.dataset.prefix;
    const passenger = {
      type: set.dataset.type,
      firstName: f.get(`${p}.firstName`),
      lastName: f.get(`${p}.lastName`),
      gender: f.get(`${p}.gender`),
      dateOfBirth: f.get(`${p}.dateOfBirth`),
      nationality: f.get(`${p}.nationality`),
    };
    if (f.get(`${p}.docNumber`)) {
      passenger.document = { number: f.get(`${p}.docNumber`), expiryDate: f.get(`${p}.docExpiry`), issuingCountry: f.get(`${p}.docCountry`) };
    }
    const ancillaryIds = [...set.querySelectorAll('select.extra')].map((select) => select.value).filter(Boolean);
    if (ancillaryIds.length) passenger.ancillaryIds = ancillaryIds;
    return passenger;
  });
  const contact = {
    firstName: f.get('contactFirstName'),
    lastName: f.get('contactLastName'),
    email: f.get('email'),
    phoneCountryCode: f.get('phoneCountryCode'),
    phone: f.get('phone'),
  };
  const lines = [f.get('addressLine1'), f.get('addressLine2')].map((line) => line.trim()).filter(Boolean);
  const address = { lines, cityName: f.get('cityName').trim(), postalCode: f.get('postalCode').trim(), countryCode: f.get('countryCode').trim() };
  if (lines.length || address.cityName || address.postalCode || address.countryCode) contact.address = address;
  try {
    renderBooking(await api('POST', providerPath('/bookings'), { offerId: state.priced.id, passengers, contact }));
    $('#booking').scrollIntoView({ behavior: 'smooth' });
  } catch {
    // error already shown
  }
}

async function loadBooking(id) {
  try {
    renderBooking(await api('GET', providerPath(`/bookings/${encodeURIComponent(id)}`)));
  } catch {
    // error already shown
  }
}

function renderPriceCheck(check, booking) {
  const changed = check.price && booking.price && (check.price.currency !== booking.price.currency || Math.abs(check.price.total - booking.price.total) > 0.005);
  const extrasTotal = (check.extras ?? []).reduce((sum, e) => sum + (e.price?.amount ?? 0), 0);
  const facts = [
    ['Fare total', formatMoney(check.price)],
    ['Extras', check.extras?.length ? formatAmount({ amount: extrasTotal, currency: check.extras[0].price?.currency ?? check.price?.currency }) : ''],
    ['PNR', check.pnr],
    ['Ticket by', check.ticketingDeadline],
    ['Price holds until', check.validUntil],
  ].filter(([, value]) => value);
  return h(
    'div',
    { class: 'rules' },
    h('h3', {}, 'Price check'),
    changed ? h('div', { class: 'notice' }, `The price changed from ${formatMoney(booking.price)} to ${formatMoney(check.price)}.`) : null,
    h('dl', { class: 'facts' }, facts.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
    check.extras?.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['Passenger', 'Extra', 'Segments', 'Price'].map((t) => h('th', {}, t)))),
          h('tbody', {}, check.extras.map((e) => h('tr', {}, h('td', {}, e.passenger), h('td', {}, e.description), h('td', {}, e.segments?.join(', ') ?? ''), h('td', {}, formatAmount(e.price))))),
        )
      : null,
    h('p', { class: 'muted' }, 'Issue ticket checks the price again first, as PKFare requires.'),
    jsonDetails('Raw price check', check.raw),
  );
}

async function checkPrice() {
  try {
    state.priceCheck = await api('POST', providerPath(`/bookings/${encodeURIComponent(state.booking.id)}/price-check`));
    renderBooking(state.booking);
  } catch {
    // error already shown
  }
}

async function markIssued() {
  if (!confirm(`Mark booking ${state.booking.id} as issued? This only works in the ${state.provider} sandbox, for a paid booking waiting for its tickets.`)) return;
  try {
    renderBooking(await api('POST', providerPath(`/bookings/${encodeURIComponent(state.booking.id)}/mark-issued`)));
  } catch {
    // error already shown
  }
}

async function showWallet() {
  let balance;
  try {
    balance = await api('GET', providerPath('/wallet'));
  } catch {
    return; // error already shown
  }
  const amount = (value, currency) => (value === undefined ? '' : formatAmount({ amount: value, currency: currency ?? '' }).trim());
  const columns = ['Owner', 'Wallet', 'Status', 'Available', 'Withdrawable', 'Cash', 'Credit', 'Temporary credit', 'Deposit'];
  $('#wallet').replaceChildren(
    h(
      'section',
      {},
      h('h2', {}, `${state.provider} wallet`),
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, columns.map((t) => h('th', {}, t)))),
        h(
          'tbody',
          {},
          balance.wallets.map((w) =>
            h(
              'tr',
              {},
              h('td', {}, w.owner),
              h('td', {}, w.main ? 'Main' : `Sub-buyer${w.sharing ? `, ${w.sharing.toLowerCase()}` : ''}`),
              h('td', {}, w.status ?? ''),
              ...[w.available, w.withdrawable, w.cash, w.credit, w.temporaryCredit, w.deposit].map((v) => h('td', {}, amount(v, w.currency))),
            ),
          ),
        ),
      ),
      balance.wallets.some((w) => !w.main && !w.currency) ? h('p', { class: 'muted' }, 'Sub-buyer amounts come without a currency; shared sub-buyer wallets use the main wallet.') : null,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'secondary', onclick: () => $('#wallet').replaceChildren() }, 'Close')),
    ),
  );
}

async function issueTicket() {
  if (!confirm(`Issue tickets for booking ${state.booking.id} on ${state.provider}? This pays for the booking.`)) return;
  try {
    renderBooking(await api('POST', providerPath(`/bookings/${encodeURIComponent(state.booking.id)}/ticket`)));
    state.priceCheck = null;
  } catch {
    // error already shown
  }
}

/** Shows the result of a void or refund, then reads the booking again to show its after-sales orders. */
async function afterSalesDone(result) {
  state.afterSalesResult = result;
  state.refundQuote = null; // used up, or no longer valid after a void
  state.afterSalesForm = newAfterSalesForm(state.booking);
  try {
    renderBooking(await api('GET', providerPath(`/bookings/${encodeURIComponent(result.bookingId)}`), undefined, { appendCalls: true }));
  } catch {
    renderBooking(state.booking);
  }
}

async function voidTickets() {
  if (!checkScope()) return;
  const id = state.booking.id;
  const { passengers } = refundRequestBody();
  const body = passengers ? { passengers } : {};
  const who = passengers ? `the tickets of passenger${passengers.length > 1 ? 's' : ''} ${passengers.join(', ')}` : 'all tickets';
  if (!confirm(`Void ${who} of booking ${id} on ${state.provider}? Airlines usually allow this only on the day the tickets were issued.`)) return;
  try {
    await afterSalesDone(await api('POST', providerPath(`/bookings/${encodeURIComponent(id)}/void`), body));
  } catch {
    // error already shown
  }
}

/** A new quote for the options chosen, or with quoteId, check that quote again. */
async function quoteRefund(quoteId) {
  if (!quoteId && !checkScope()) return;
  const id = state.booking.id;
  try {
    const body = quoteId ? { quoteId } : refundRequestBody();
    state.refundQuote = await api('POST', providerPath(`/bookings/${encodeURIComponent(id)}/refund-quote`), body);
    renderBooking(state.booking);
  } catch {
    // error already shown
  }
}

async function requestRefund(quoteId) {
  if (!checkScope()) return;
  const id = state.booking.id;
  const body = { ...refundRequestBody(), ...(quoteId ? { quoteId } : {}) };
  const warning =
    `Request ${body.type === 'INVOLUNTARY' ? 'an involuntary' : 'a voluntary'} refund of ${describeScope(body)} for booking ${id} on ${state.provider}` +
    `${quoteId ? ` at quote ${quoteId}` : ' without a quote'}?\n\n` +
    'The refunded tickets are cancelled straight away and cannot be used again, even if the refund is refused.';
  if (!confirm(warning)) return;
  try {
    await afterSalesDone(await api('POST', providerPath(`/bookings/${encodeURIComponent(id)}/refund`), body));
  } catch {
    // error already shown
  }
}

async function cancelBooking() {
  if (!confirm(`Cancel booking ${state.booking.id} on ${state.provider}?`)) return;
  try {
    const result = await api('DELETE', providerPath(`/bookings/${encodeURIComponent(state.booking.id)}`));
    renderBooking({ ...state.booking, status: result.status, providerStatus: undefined, raw: result.raw });
  } catch {
    // error already shown
  }
}

const SAMPLE_NAMES = {
  ADT: [['James', 'Walker', 'M'], ['Emily', 'Walker', 'F'], ['Daniel', 'Moore', 'M'], ['Sophie', 'Moore', 'F']],
  CHD: [['Oliver', 'Walker', 'M'], ['Grace', 'Walker', 'F']],
  INF: [['Lucas', 'Walker', 'M'], ['Mia', 'Walker', 'F']],
};
const SAMPLE_AGE = { ADT: 35, CHD: 7, INF: 1 };

function fillTestData() {
  const form = $('#book-form');
  const set = (name, value) => {
    if (form.elements[name]) form.elements[name].value = value;
  };
  for (const fieldset of document.querySelectorAll('#passenger-fields fieldset')) {
    const type = fieldset.dataset.type;
    const n = Number(fieldset.dataset.prefix.slice(3));
    const names = SAMPLE_NAMES[type];
    const [first, last, gender] = names[(n - 1) % names.length];
    const p = fieldset.dataset.prefix;
    set(`${p}.firstName`, first);
    set(`${p}.lastName`, last);
    set(`${p}.gender`, gender);
    set(`${p}.dateOfBirth`, yearsAgo(SAMPLE_AGE[type]));
    set(`${p}.nationality`, 'SG');
    set(`${p}.docNumber`, `E${Math.floor(1000000 + Math.random() * 8999999)}`);
    set(`${p}.docExpiry`, addDays(5 * 365));
    set(`${p}.docCountry`, 'SG');
  }
  set('contactFirstName', 'James');
  set('contactLastName', 'Walker');
  set('email', 'james.walker@example.com');
  set('phoneCountryCode', '65');
  set('phone', '91234567');
  set('addressLine1', '1 Raffles Place');
  set('cityName', 'Singapore');
  set('postalCode', '048616');
  set('countryCode', 'SG');
}

// ---------- start ----------

function toggleReturn() {
  const isReturn = $('#search-form').elements.trip.value === 'return';
  $('.return-only').hidden = !isReturn;
  $('#search-form').elements.returnDate.required = isReturn;
}

$('#search-form').elements.date.value = addDays(30);
$('#search-form').elements.returnDate.value = addDays(37);
$('#search-form').elements.trip.addEventListener('change', toggleReturn);
$('#search-form').addEventListener('submit', search);
$('#book-form').addEventListener('submit', book);
$('#fill-test-data').addEventListener('click', fillTestData);
$('#reprice').addEventListener('click', () => state.priced && priceOffer(state.priced.id));
$('#show-fare-rules').addEventListener('click', loadFareRules);
$('#show-wallet').addEventListener('click', showWallet);
$('#load-extras').addEventListener('click', loadExtras);
$('#lookup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const id = new FormData(event.target).get('bookingId').trim();
  if (id) loadBooking(id);
});
$('#provider').addEventListener('change', (event) => {
  state.provider = event.target.value;
  resetFlow();
});
toggleReturn();
loadProviders().catch(() => {});
