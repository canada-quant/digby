/**
 * G11 — Forward-to-Digby Structured Email Auto-Extractor.
 *
 * Pure, zero-LLM deterministic extractor for forwarded transactional emails:
 *   - Flight / airline itineraries (airline, flight numbers, PNR / booking ref,
 *     IATA airport pairs, departure dates)
 *   - Hotel / lodging confirmations (property, confirmation #, check-in / check-out, total)
 *   - Invoices & receipts (merchant, invoice/receipt #, amount & currency, due date)
 *   - Calendar invites (`.ics` attachments or inline `BEGIN:VEVENT` blocks)
 *
 * Security & hygiene invariants:
 *   - Redacts sensitive strings (credit/debit card numbers, CVVs, API/bearer/JWT
 *     tokens, sensitive query-string tokens) BEFORE surfacing any extracted text.
 *   - High-precision gating: returns `null` on ordinary casual emails so regular
 *     correspondence is never polluted with false-positive banners.
 *   - Compact, strictly bounded output (`MAX_BLOCK_CHARS = 1_200`) designed to
 *     ride INSIDE the untrusted inbound frame (neutralised by `frame.ts`).
 *
 * Pure keyless leaf: zero DB, Redis, network, or env imports.
 */

export type ForwardedItemKind = 'flight' | 'hotel' | 'invoice' | 'invite';

export interface ForwardedEmailAttachmentInput {
  filename?: string | null;
  contentType?: string | null;
  text?: string | null;
}

export interface ForwardedEmailExtractInput {
  subject?: string | null;
  body?: string | null;
  rawHeaders?: Map<string, string[]> | Record<string, string | string[]> | null;
  attachments?: ReadonlyArray<ForwardedEmailAttachmentInput> | null;
}

export interface FlightSignal {
  kind: 'flight';
  airline?: string;
  flightNumbers: string[];
  confirmationCode?: string;
  routes: string[];
  departureDates: string[];
}

export interface HotelSignal {
  kind: 'hotel';
  hotelName?: string;
  confirmationCode?: string;
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  totalAmount?: string;
}

export interface InvoiceSignal {
  kind: 'invoice';
  subtype: 'invoice' | 'receipt';
  merchant?: string;
  invoiceNumber?: string;
  amount?: string;
  currency?: string;
  dueDate?: string;
  paid?: boolean;
}

export interface InviteSignal {
  kind: 'invite';
  summary?: string;
  start?: string;
  end?: string;
  location?: string;
  organizer?: string;
  meetingUrl?: string;
}

export interface ForwardedEmailSignals {
  forwarded: boolean;
  kinds: ForwardedItemKind[];
  flight?: FlightSignal;
  hotel?: HotelSignal;
  invoice?: InvoiceSignal;
  invite?: InviteSignal;
  redactedSensitiveCount: number;
}

export const FORWARDED_HINT_PREFIX = '[Forwarded item detected';
export const MAX_FORWARDED_BLOCK_CHARS = 1_200;

const MAX_SCAN_BODY_CHARS = 40_000;
const MAX_SCAN_ICS_CHARS = 24_000;

// ── Sensitive data redaction ──────────────────────────────────────────────────

/**
 * Redacts full credit/debit card numbers, CVVs, bearer/JWT/API tokens, and
 * sensitive URL query-string parameters. Pure.
 */
export function redactSensitiveEmailText(input: string): { text: string; count: number } {
  let text = String(input ?? '');
  let count = 0;

  const replaceCount = (re: RegExp, replacement: string | ((...args: string[]) => string)) => {
    text = text.replace(re, (...args: string[]) => {
      count += 1;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  };

  // 1. Grouped credit/debit card numbers: 4x4 (16 digits) or Amex 4-6-5 (15 digits)
  replaceCount(/\b(?:\d{4}[-\s]){3}\d{4}\b/g, '[REDACTED-CARD]');
  replaceCount(/\b3[47]\d{2}[-\s]\d{6}[-\s]\d{5}\b/g, '[REDACTED-CARD]');

  // 2. Contiguous 15–16 digit Visa / Mastercard / Amex / Discover PANs
  replaceCount(/\b(?:4\d{15}|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|6(?:011|5\d{2})\d{12})\b/g, '[REDACTED-CARD]');

  // 3. Labeled CVV / CVC / security codes
  replaceCount(/\b(cvv2?|cvc2?|card\s+security\s+code|security\s+code)(\s*[:#-]?\s*)\d{3,4}\b/gi, (_m, label, sep) => `${label}${sep}[REDACTED]`);

  // 4. JWTs (header.payload.signature)
  replaceCount(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-TOKEN]');

  // 5. Well-known API key & secret token prefixes
  replaceCount(
    /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pou]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
    '[REDACTED-TOKEN]',
  );

  // 6. Bearer tokens
  replaceCount(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, (_m, prefix) => `${prefix}[REDACTED-TOKEN]`);

  // 7. Sensitive URL query parameters
  replaceCount(
    /([?&](?:token|access_token|auth_token|id_token|api_key|apikey|sig|signature|secret|auth|jwt|session_token)=)[^&\s"'<>]{12,}/gi,
    (_m, prefix) => `${prefix}[REDACTED-TOKEN]`,
  );

  // 8. Labeled inline secrets (api_key:, access_token=, password:)
  replaceCount(
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password)(\s*[:=]\s*)[^\s,;'"<>]{8,}/gi,
    (_m, label, sep) => `${label}${sep}[REDACTED-TOKEN]`,
  );

  return { text, count };
}

function cleanField(raw: string | undefined | null, maxLen = 80): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactSensitiveEmailText(raw).text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

// ── Shared date / money / header helpers ──────────────────────────────────────

const MONTH_NAME = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DATE_CORE_SRC =
  `(?:\\d{4}-\\d{2}-\\d{2}` +
  `|${MONTH_NAME}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?` +
  `|\\d{1,2}\\s+${MONTH_NAME}\\.?(?:,?\\s+\\d{4})?` +
  `|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4})`;

const DATE_RE = new RegExp(`\\b(${DATE_CORE_SRC})\\b`, 'i');

const CURRENCY_CODE_SRC = '(?:CAD|USD|EUR|GBP|AUD|CHF|JPY|NZD)';
const MONEY_SRC =
  `(?:(?:${CURRENCY_CODE_SRC})\\s*[$€£]?\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{2})?` +
  `|(?:${CURRENCY_CODE_SRC})\\s*[$€£]?\\s*\\d+(?:\\.\\d{2})?` +
  `|(?:CA\\$|C\\$|US\\$|A\\$|[$€£])\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{2})?(?:\\s*${CURRENCY_CODE_SRC})?` +
  `|(?:CA\\$|C\\$|US\\$|A\\$|[$€£])\\s*\\d+(?:\\.\\d{2})?(?:\\s*${CURRENCY_CODE_SRC})?)`;

const CODE_STOPWORDS = new Set([
  'NUMBER', 'STATUS', 'EMAIL', 'FLIGHT', 'ONLINE', 'CHECK', 'CHECKIN', 'TICKET',
  'DETAILS', 'RECEIPT', 'INVOICE', 'SUMMARY', 'CONFIRM', 'BOOKING', 'AIRLINE',
  'BOARDING', 'ITINERARY', 'ATTACHED', 'BELOW', 'HOTEL', 'TOTAL', 'AMOUNT',
  'PLEASE', 'THANK', 'THANKS', 'HELLO', 'ORDER', 'PAYMENT', 'CREDIT', 'DEBIT',
  'ACCOUNT', 'SERVICE', 'SUPPORT', 'CONTACT', 'RESERVE', 'GUEST', 'ROOMS',
  'NIGHT', 'NIGHTS', 'CHECKOUT', 'DEPART', 'ARRIVE', 'RETURN', 'FLIGHTS',
]);

function isPlausibleCode(code: string, requireDigitOrMixed = false): boolean {
  const c = code.trim().toUpperCase();
  if (c.length < 4 || c.length > 24) return false;
  if (CODE_STOPWORDS.has(c)) return false;
  if (requireDigitOrMixed && !/\d/.test(c) && !/^[A-Z0-9]{6}$/.test(c)) return false;
  return true;
}

function detectCurrency(moneyText: string, docText: string): string | undefined {
  const upper = moneyText.toUpperCase();
  const explicit = /\b(CAD|USD|EUR|GBP|AUD|CHF|JPY|NZD)\b/.exec(upper);
  if (explicit) return explicit[1];
  if (/CA\$|C\$/i.test(moneyText)) return 'CAD';
  if (/US\$/i.test(moneyText)) return 'USD';
  if (/A\$/i.test(moneyText)) return 'AUD';
  if (moneyText.includes('€')) return 'EUR';
  if (moneyText.includes('£')) return 'GBP';
  if (moneyText.includes('$')) {
    const docCurr = /\b(?:currency\s*[:\-]?\s*|in\s+|prices?\s+in\s+)(CAD|USD|AUD|NZD)\b/i.exec(docText);
    if (docCurr) return docCurr[1].toUpperCase();
  }
  return undefined;
}

function getHeaderValues(
  rawHeaders: ForwardedEmailExtractInput['rawHeaders'],
  name: string,
): string[] {
  if (!rawHeaders) return [];
  const lower = name.toLowerCase();
  if (rawHeaders instanceof Map) {
    return rawHeaders.get(lower) ?? rawHeaders.get(name) ?? [];
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
    }
  }
  return [];
}

/** True when the email carries explicit forward headers, subject prefixes, or body markers. */
export function isForwardedEmail(
  subject: string,
  body: string,
  rawHeaders?: ForwardedEmailExtractInput['rawHeaders'],
): boolean {
  if (/^\s*(?:fwd?|wg|tr)\s*:/i.test(subject)) return true;
  if (
    /(?:^|\n)\s*(?:-{3,}\s*Forwarded message\s*-{3,}|Begin forwarded message:|-{3,}\s*Original Message\s*-{3,})/i.test(
      body,
    )
  ) {
    return true;
  }
  if (
    getHeaderValues(rawHeaders, 'resent-from').length > 0 ||
    getHeaderValues(rawHeaders, 'x-forwarded-message-id').length > 0
  ) {
    return true;
  }
  return false;
}

// ── 1. Calendar Invite (.ics / BEGIN:VEVENT) ──────────────────────────────────

function unescapeIcal(raw: string): string {
  return raw
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function formatIcalDateTime(propKey: string, value: string): string | undefined {
  const v = value.trim();
  const tzMatch = /;TZID=([^:;]+)/i.exec(propKey);
  const tz = tzMatch ? tzMatch[1].replace(/^"|"$/g, '') : undefined;

  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(?:\d{2})?(Z)?$/i.exec(v);
  if (dt) {
    const [, y, m, d, hh, mm, z] = dt;
    const suffix = z ? ' UTC' : tz ? ` (${tz})` : '';
    return `${y}-${m}-${d} ${hh}:${mm}${suffix}`;
  }
  const dOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dOnly) {
    return `${dOnly[1]}-${dOnly[2]}-${dOnly[3]}`;
  }
  return cleanField(v, 48);
}

function extractInvite(
  body: string,
  attachments: ReadonlyArray<ForwardedEmailAttachmentInput>,
): InviteSignal | null {
  let icsText = '';
  for (const att of attachments) {
    const ct = String(att.contentType ?? '').toLowerCase();
    const fn = String(att.filename ?? '').toLowerCase();
    const text = String(att.text ?? '');
    if (!text) continue;
    if (ct.includes('calendar') || ct.includes('ics') || fn.endsWith('.ics') || text.includes('BEGIN:VEVENT')) {
      icsText = text.slice(0, MAX_SCAN_ICS_CHARS);
      break;
    }
  }
  if (!icsText && body.includes('BEGIN:VEVENT')) {
    icsText = body.slice(0, MAX_SCAN_ICS_CHARS);
  }
  if (!icsText) return null;

  const unfolded = icsText.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
  const startIdx = unfolded.indexOf('BEGIN:VEVENT');
  if (startIdx === -1) return null;
  const endIdx = unfolded.indexOf('END:VEVENT', startIdx);
  const vevent = endIdx === -1 ? unfolded.slice(startIdx) : unfolded.slice(startIdx, endIdx);

  let summary: string | undefined;
  let start: string | undefined;
  let end: string | undefined;
  let location: string | undefined;
  let organizer: string | undefined;
  let meetingUrl: string | undefined;

  const meetingRe = /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|[a-z0-9.-]*zoom\.us\/j\/[^\s\\,;]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s\\,;]+|[a-z0-9.-]*webex\.com\/[^\s\\,;]+)/i;

  for (const line of vevent.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const rawKey = line.slice(0, colon).trim();
    const keyName = rawKey.split(';')[0].toUpperCase();
    const rawVal = line.slice(colon + 1).trim();
    if (!rawVal) continue;

    if (keyName === 'SUMMARY' && !summary) {
      summary = cleanField(unescapeIcal(rawVal), 100);
    } else if (keyName === 'DTSTART' && !start) {
      start = formatIcalDateTime(rawKey, rawVal);
    } else if (keyName === 'DTEND' && !end) {
      end = formatIcalDateTime(rawKey, rawVal);
    } else if (keyName === 'LOCATION' && !location) {
      const loc = unescapeIcal(rawVal);
      location = cleanField(loc, 100);
      if (!meetingUrl) {
        const m = meetingRe.exec(loc);
        if (m) meetingUrl = cleanField(m[0], 120);
      }
    } else if (keyName === 'ORGANIZER' && !organizer) {
      const cn = /;CN=([^:;]+)/i.exec(rawKey);
      const email = rawVal.replace(/^mailto:/i, '').trim();
      const cnClean = cn ? cn[1].replace(/^"|"$/g, '').trim() : '';
      organizer = cleanField(cnClean || email, 80);
    } else if ((keyName === 'DESCRIPTION' || keyName === 'URL') && !meetingUrl) {
      const m = meetingRe.exec(unescapeIcal(rawVal));
      if (m) meetingUrl = cleanField(m[0], 120);
    }
  }

  if (!summary && !start) return null;
  return {
    kind: 'invite',
    ...(summary ? { summary } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(location ? { location } : {}),
    ...(organizer ? { organizer } : {}),
    ...(meetingUrl ? { meetingUrl } : {}),
  };
}

// ── 2. Flight / Airline Itinerary ─────────────────────────────────────────────

const AIRLINES: ReadonlyArray<[RegExp, string]> = [
  [/\bAir Canada\b|@aircanada\.(?:ca|com)\b/i, 'Air Canada'],
  [/\bWestJet\b|@westjet\.com\b/i, 'WestJet'],
  [/\bPorter Airlines?\b|@flyporter\.com\b/i, 'Porter Airlines'],
  [/\bAir Transat\b|@airtransat\.com\b/i, 'Air Transat'],
  [/\bFlair Airlines?\b|@flyflair\.com\b/i, 'Flair Airlines'],
  [/\bUnited Airlines?\b|@united\.com\b/i, 'United Airlines'],
  [/\bDelta Air\s?Lines?\b|@delta\.com\b/i, 'Delta Air Lines'],
  [/\bAmerican Airlines?\b|@aa\.com\b/i, 'American Airlines'],
  [/\bSouthwest Airlines?\b|@southwest\.com\b/i, 'Southwest Airlines'],
  [/\bAlaska Airlines?\b|@alaskaair\.com\b/i, 'Alaska Airlines'],
  [/\bJetBlue\b|@jetblue\.com\b/i, 'JetBlue'],
  [/\bBritish Airways?\b|@ba\.com\b/i, 'British Airways'],
  [/\bLufthansa\b|@lufthansa\.com\b/i, 'Lufthansa'],
  [/\bAir France\b|@airfrance\.[a-z]{2,}\b/i, 'Air France'],
  [/\bKLM\b|@klm\.com\b/i, 'KLM'],
  [/\bEmirates\b|@emirates\.com\b/i, 'Emirates'],
  [/\bQatar Airways?\b|@qatarairways\.com\b/i, 'Qatar Airways'],
  [/\bSingapore Airlines?\b|@singaporeair\.com\b/i, 'Singapore Airlines'],
  [/\bCathay Pacific\b|@cathaypacific\.com\b/i, 'Cathay Pacific'],
  [/\bQantas\b|@qantas\.com\b/i, 'Qantas'],
  [/\bTurkish Airlines?\b|@thy\.com\b/i, 'Turkish Airlines'],
  [/\bSwiss International\b|\bSWISS\b|@swiss\.com\b/, 'SWISS'],
  [/\bVirgin Atlantic\b|@virginatlantic\.com\b/i, 'Virgin Atlantic'],
  [/\bIberia\b|@iberia\.com\b/i, 'Iberia'],
  [/\bTAP Air Portugal\b|@flytap\.com\b/i, 'TAP Air Portugal'],
  [/\bAer Lingus\b|@aerlingus\.com\b/i, 'Aer Lingus'],
  [/\bRyanair\b|@ryanair\.com\b/i, 'Ryanair'],
  [/\beasyJet\b|@easyjet\.com\b/i, 'easyJet'],
  [/\bAll Nippon Airways\b|\bANA\b|@ana\.co\.jp\b/, 'ANA'],
  [/\bJapan Airlines?\b|@jal\.com\b/i, 'Japan Airlines'],
  [/\bKorean Air\b|@koreanair\.com\b/i, 'Korean Air'],
  [/\bEVA Air\b|@evaair\.com\b/i, 'EVA Air'],
];

const KNOWN_IATA_AIRPORTS = new Set([
  // Canada
  'YYZ', 'YTZ', 'YUL', 'YVR', 'YYC', 'YOW', 'YEG', 'YHZ', 'YWG', 'YQB', 'YYJ', 'YLW', 'YXE', 'YQR', 'YYT', 'YQM', 'YFC', 'YHM', 'YXU', 'YKF',
  // United States
  'JFK', 'LGA', 'EWR', 'SFO', 'OAK', 'SJC', 'LAX', 'BUR', 'SNA', 'ORD', 'MDW', 'ATL', 'DFW', 'DAL', 'DEN', 'SEA', 'BOS', 'MIA', 'FLL', 'MCO',
  'TPA', 'IAD', 'DCA', 'BWI', 'IAH', 'HOU', 'AUS', 'PHX', 'LAS', 'MSP', 'DTW', 'PHL', 'CLT', 'SLC', 'SAN', 'PDX', 'BNA', 'RDU', 'STL', 'MCI',
  'CLE', 'PIT', 'CVG', 'IND', 'CMH', 'MSY', 'SMF', 'HNL', 'OGG', 'ANC', 'RSW', 'SAT',
  // Europe
  'LHR', 'LGW', 'STN', 'LTN', 'LCY', 'MAN', 'EDI', 'BHX', 'DUB', 'CDG', 'ORY', 'NCE', 'LYS', 'AMS', 'FRA', 'MUC', 'BER', 'DUS', 'HAM', 'ZRH',
  'GVA', 'VIE', 'BRU', 'MAD', 'BCN', 'AGP', 'PMI', 'LIS', 'OPO', 'FCO', 'MXP', 'VCE', 'NAP', 'ATH', 'CPH', 'ARN', 'OSL', 'HEL', 'WAW', 'PRG',
  'BUD', 'IST', 'SAW', 'KEF',
  // Middle East & Africa
  'DXB', 'AUH', 'DOH', 'RUH', 'JED', 'TLV', 'CAI', 'CMN', 'JNB', 'CPT', 'ADD', 'NBO',
  // Asia-Pacific
  'HND', 'NRT', 'KIX', 'ICN', 'GMP', 'PVG', 'PEK', 'PKX', 'CAN', 'HKG', 'TPE', 'SIN', 'BKK', 'KUL', 'CGK', 'MNL', 'SGN', 'HAN', 'DEL', 'BOM',
  'BLR', 'MAA', 'SYD', 'MEL', 'BNE', 'PER', 'AKL',
  // Latin America & Caribbean
  'MEX', 'CUN', 'GDL', 'MTY', 'SJO', 'PTY', 'BOG', 'LIM', 'SCL', 'GRU', 'GIG', 'EZE', 'MVD', 'NAS', 'MBJ', 'PUJ', 'SJU', 'BDA', 'AUA',
]);

// Curated real 2-letter IATA carrier codes to prevent false positives on prose ("Q3 2026", "IN 12")
const CARRIER_FLIGHT_RE =
  /\b((?:AC|WS|PD|TS|F8|UA|DL|AA|WN|AS|B6|NK|BA|LH|AF|KL|LX|IB|VS|EK|QR|EY|SQ|CX|NH|JL|QF|KE|TK|FR|U2|EI|SK|TP|AZ|OS|SN|AY|LO|BR|CI|CZ|MU|CA|AM|AV|LA|CM|NZ|VA))\s?(\d{1,4})\b/g;

const LABELED_FLIGHT_RE = /\bflight\s*(?:#|no\.?|number)?\s*[:#]?\s*([A-Z]{2})\s?(\d{1,4})\b/gi;

const FLIGHT_PNR_RE =
  /\b(?:booking\s+(?:reference|ref|code|number|#)|confirmation\s+(?:code|number|#|ref)|record\s+locator|pnr|reservation\s+(?:code|number|#)|e-?ticket\s+ref(?:erence)?)\s*[:#-]?\s*([A-Z0-9]{5,8})\b/i;

const ROUTE_PAIR_RE = /\b([A-Z]{3})\s*(?:→|->|=>|–|—|-|\bto\b)\s*([A-Z]{3})\b/g;

function extractFlight(subject: string, body: string): FlightSignal | null {
  const combined = `${subject}\n${body}`;
  const hasFlightContext =
    /\b(?:flight|airline|itinerary|boarding|e-?ticket|departure|departing|check-?in\s+for\s+your\s+flight|booking\s+reference|record\s+locator|pnr|air\s+canada|westjet|porter|united|delta|american\s+airlines|british\s+airways|lufthansa|air\s+france|emirates|qatar)\b/i.test(
      combined,
    );
  if (!hasFlightContext) return null;

  let airline: string | undefined;
  for (const [re, name] of AIRLINES) {
    if (re.test(combined)) {
      airline = name;
      break;
    }
  }

  const flightSet = new Set<string>();
  let m: RegExpExecArray | null;
  CARRIER_FLIGHT_RE.lastIndex = 0;
  while ((m = CARRIER_FLIGHT_RE.exec(combined)) && flightSet.size < 6) {
    flightSet.add(`${m[1]}${m[2]}`);
  }
  LABELED_FLIGHT_RE.lastIndex = 0;
  while ((m = LABELED_FLIGHT_RE.exec(combined)) && flightSet.size < 6) {
    flightSet.add(`${m[1].toUpperCase()}${m[2]}`);
  }
  const flightNumbers = [...flightSet];

  let confirmationCode: string | undefined;
  const pnrMatch = FLIGHT_PNR_RE.exec(combined);
  if (pnrMatch && isPlausibleCode(pnrMatch[1])) {
    confirmationCode = pnrMatch[1].toUpperCase();
  }

  const routeSet = new Set<string>();
  ROUTE_PAIR_RE.lastIndex = 0;
  while ((m = ROUTE_PAIR_RE.exec(combined)) && routeSet.size < 4) {
    const orig = m[1];
    const dest = m[2];
    if (orig !== dest && KNOWN_IATA_AIRPORTS.has(orig) && KNOWN_IATA_AIRPORTS.has(dest)) {
      routeSet.add(`${orig}→${dest}`);
    }
  }
  // Parenthesized origin/destination fallback: "Toronto (YYZ) ... San Francisco (SFO)"
  if (routeSet.size === 0) {
    const parenAirports: string[] = [];
    const parenRe = /\(([A-Z]{3})\)/g;
    while ((m = parenRe.exec(combined)) && parenAirports.length < 6) {
      if (KNOWN_IATA_AIRPORTS.has(m[1]) && parenAirports[parenAirports.length - 1] !== m[1]) {
        parenAirports.push(m[1]);
      }
    }
    if (parenAirports.length >= 2 && parenAirports[0] !== parenAirports[1]) {
      routeSet.add(`${parenAirports[0]}→${parenAirports[1]}`);
    }
  }
  const routes = [...routeSet];

  const dateSet = new Set<string>();
  const departDateRe = new RegExp(
    `\\b(?:depart(?:ure|s|ing)?|outbound|return(?:ing)?|flight\\s+date)\\b[^\\n]{0,40}?(${DATE_CORE_SRC})`,
    'gi',
  );
  while ((m = departDateRe.exec(combined)) && dateSet.size < 3) {
    const d = cleanField(m[1], 32);
    if (d) dateSet.add(d);
  }
  if (dateSet.size === 0) {
    for (const line of combined.split('\n')) {
      if (dateSet.size >= 2) break;
      if (flightNumbers.some((fn) => line.includes(fn)) || routes.some((r) => line.includes(r.slice(0, 3)))) {
        const dm = DATE_RE.exec(line);
        if (dm) {
          const d = cleanField(dm[1], 32);
          if (d) dateSet.add(d);
        }
      }
    }
  }
  const departureDates = [...dateSet];

  // Strong-signal gate: require >= 2 distinct structured flight signals.
  let strength = 0;
  if (airline) strength += 1;
  if (flightNumbers.length > 0) strength += 1;
  if (confirmationCode) strength += 1;
  if (routes.length > 0) strength += 1;
  if (strength < 2) return null;

  return {
    kind: 'flight',
    ...(airline ? { airline } : {}),
    flightNumbers,
    ...(confirmationCode ? { confirmationCode } : {}),
    routes,
    departureDates,
  };
}

// ── 3. Hotel / Lodging Confirmation ───────────────────────────────────────────

const HOTEL_BRAND_RE =
  /\b(Fairmont|Four Seasons|Marriott|JW Marriott|Courtyard(?:\s+by\s+Marriott)?|Residence Inn|Sheraton|Westin|Ritz-Carlton|St\.?\s+Regis|W\s+Hotel|Hilton(?:\s+Garden\s+Inn)?|DoubleTree|Hampton\s+Inn|Embassy\s+Suites|Waldorf\s+Astoria|Conrad|Hyatt(?:\s+Regency|\s+Place|\s+House)?|Grand\s+Hyatt|Park\s+Hyatt|InterContinental|Holiday\s+Inn|Kimpton|Sofitel|Novotel|Shangri-La|Mandarin\s+Oriental|Rosewood|Airbnb|Vrbo|Booking\.com|Hotels\.com|Expedia)\b/i;

const CHECK_IN_RE = new RegExp(
  `\\bcheck[-\\s]?in(?:\\s+date)?\\s*[:\\-]?\\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s*)?(${DATE_CORE_SRC})`,
  'i',
);
const CHECK_OUT_RE = new RegExp(
  `\\bcheck[-\\s]?out(?:\\s+date)?\\s*[:\\-]?\\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s*)?(${DATE_CORE_SRC})`,
  'i',
);
const HOTEL_CONF_RE =
  /\b(?:confirmation|reservation|booking|itinerary)\s*(?:number|no\.?|code|#|id)\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{4,18})\b/i;
const HOTEL_TOTAL_RE = new RegExp(
  `\\b(?:estimated\\s+total|total\\s+(?:stay|price|cost|charges|due|paid)|grand\\s+total|total)\\s*[:\\-]?\\s*(${MONEY_SRC})`,
  'i',
);

function extractHotel(subject: string, body: string, hasFlight: boolean): HotelSignal | null {
  const combined = `${subject}\n${body}`;
  const checkInMatch = CHECK_IN_RE.exec(combined);
  const checkOutMatch = CHECK_OUT_RE.exec(combined);
  const checkIn = checkInMatch ? cleanField(checkInMatch[1], 32) : undefined;
  const checkOut = checkOutMatch ? cleanField(checkOutMatch[1], 32) : undefined;

  const hasHotelContext =
    /\b(?:hotel|resort|suites|lodge|inn\b|accommodation|check[-\s]?in|check[-\s]?out|guest\s+name|room\s+type|nights?\s+stay|airbnb|vrbo|marriott|hilton|hyatt|fairmont|four\s+seasons|sheraton|westin|ritz-carlton|booking\.com|hotels\.com)\b/i.test(
      combined,
    );
  if (!hasHotelContext) return null;
  // Avoid triggering on a flight itinerary that merely mentions "airport check-in" without hotel stay dates/property.
  if (hasFlight && !checkOut) return null;

  let hotelName: string | undefined;
  const labeledHotel = /\b(?:hotel|property|accommodation|stay\s+at)\s*[:\-]\s*([^\n]{3,80})/i.exec(body);
  if (labeledHotel) {
    hotelName = cleanField(labeledHotel[1], 80);
  }
  if (!hotelName) {
    const subjHotel = /(?:hotel|reservation|booking)\s+confirmation\s*[:\-–—]\s*([^\n(]{3,70})/i.exec(subject);
    if (subjHotel) hotelName = cleanField(subjHotel[1], 80);
  }
  if (!hotelName) {
    const brandLine = new RegExp(`(${HOTEL_BRAND_RE.source}[^\\n,;]{0,45})`, 'i').exec(combined);
    if (brandLine) hotelName = cleanField(brandLine[1], 80);
  }

  let confirmationCode: string | undefined;
  const confMatch = HOTEL_CONF_RE.exec(combined);
  if (confMatch && isPlausibleCode(confMatch[1], true)) {
    confirmationCode = confMatch[1].toUpperCase();
  }

  const nightsMatch = /\b(\d{1,2})\s+nights?\b/i.exec(combined);
  const nights = nightsMatch ? Number(nightsMatch[1]) : undefined;

  const totalMatch = HOTEL_TOTAL_RE.exec(combined);
  const totalAmount = totalMatch ? cleanField(totalMatch[1], 32) : undefined;

  // Strong-signal gate:
  //   (checkIn or checkOut) + (confirmationCode or hotelName or explicit reservation/confirmation text)
  //   OR (confirmationCode + hotelName + explicit lodging stay context)
  const hasStayDates = Boolean(checkIn || checkOut);
  const hasReservationText = /\b(?:reservation|booking\s+confirmation|hotel\s+confirmation|confirmed|nights?|room\s+type)\b/i.test(
    combined,
  );
  const strong =
    (hasStayDates && (Boolean(confirmationCode) || Boolean(hotelName) || hasReservationText)) ||
    (Boolean(confirmationCode) && Boolean(hotelName) && /\b(?:hotel|resort|inn|suites|airbnb|vrbo|room|nights?)\b/i.test(combined));

  if (!strong) return null;

  return {
    kind: 'hotel',
    ...(hotelName ? { hotelName } : {}),
    ...(confirmationCode ? { confirmationCode } : {}),
    ...(checkIn ? { checkIn } : {}),
    ...(checkOut ? { checkOut } : {}),
    ...(nights && nights > 0 && nights <= 90 ? { nights } : {}),
    ...(totalAmount ? { totalAmount } : {}),
  };
}

// ── 4. Invoice / Receipt ──────────────────────────────────────────────────────

const INVOICE_DOC_RE =
  /\b(?:tax\s+invoice|invoice|billing\s+statement|statement\s+of\s+account|payment\s+receipt|e-?receipt|receipt|payment\s+confirmation|order\s+confirmation)\b/i;

const INVOICE_NUMBER_RE =
  /\b(?:invoice|receipt|order|bill|statement|transaction)\s*(?:#|no\.?|number|id)\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{2,24})\b/i;

const INVOICE_TOTAL_RE = new RegExp(
  `\\b(?:total\\s+due|amount\\s+due|balance\\s+due|grand\\s+total|total\\s+paid|amount\\s+paid|total\\s+charged|order\\s+total|invoice\\s+total|total\\s+amount|total)\\s*[:\\-]?\\s*(${MONEY_SRC})`,
  'i',
);

const INVOICE_DUE_RE = new RegExp(
  `\\b(?:due\\s+date|payment\\s+due|pay\\s+by|due\\s+by|due\\s+on)\\s*[:\\-]?\\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s*)?(${DATE_CORE_SRC})`,
  'i',
);

function extractMerchant(subject: string, body: string): string | undefined {
  const labeled = /\b(?:merchant|vendor|billed\s+by|sold\s+by|issued\s+by|seller)\s*[:\-]\s*([^\n]{2,64})/i.exec(body);
  if (labeled) return cleanField(labeled[1], 64);

  const subjFrom = /\b(?:invoice|receipt|order|statement|payment)[^:\n]{0,30}\bfrom\s+([A-Za-z0-9][A-Za-z0-9 &.,'-]{1,50})/i.exec(
    subject,
  );
  if (subjFrom) return cleanField(subjFrom[1].replace(/\s*[-–—|].*$/, ''), 64);

  const subjPrefix = /^(?:fwd?:\s*)?([A-Z][A-Za-z0-9 &.'-]{1,40})\s+(?:invoice|receipt|billing\s+statement|order\s+confirmation)\b/i.exec(
    subject.trim(),
  );
  if (subjPrefix) {
    const cand = subjPrefix[1].trim();
    if (!/^(?:your|new|monthly|annual|tax|payment|order)$/i.test(cand)) {
      return cleanField(cand, 64);
    }
  }

  // Forwarded inner `From: Acme Cloud <billing@acme.example>`
  const fwdFrom = /(?:^|\n)From:\s*"?([^<\n"]{2,60}?)"?\s*<([^>\n]+)>/i.exec(body);
  if (fwdFrom) {
    const name = fwdFrom[1].trim();
    if (name && !/@/.test(name)) return cleanField(name, 64);
  }
  return undefined;
}

function extractInvoice(subject: string, body: string, hasTravel: boolean): InvoiceSignal | null {
  const combined = `${subject}\n${body}`;
  if (!INVOICE_DOC_RE.test(combined)) return null;

  const totalMatch = INVOICE_TOTAL_RE.exec(combined);
  if (!totalMatch) return null;
  const amount = cleanField(totalMatch[1], 32);
  if (!amount) return null;
  const currency = detectCurrency(amount, combined);

  let invoiceNumber: string | undefined;
  const numMatch = INVOICE_NUMBER_RE.exec(combined);
  if (numMatch && isPlausibleCode(numMatch[1])) {
    invoiceNumber = numMatch[1];
  }

  const dueMatch = INVOICE_DUE_RE.exec(combined);
  const dueDate = dueMatch ? cleanField(dueMatch[1], 32) : undefined;

  const merchant = extractMerchant(subject, body);

  // If this email already matched a flight or hotel confirmation, only ALSO
  // emit an invoice item when there is an explicit invoice # or due date.
  if (hasTravel && !invoiceNumber && !dueDate) return null;

  const hasBillingStructure =
    /\b(?:subtotal|gst|hst|vat|sales\s+tax|tax\s*[:\-]|amount\s+due|balance\s+due|total\s+due|total\s+paid|paid\s+(?:with|by|via)|payment\s+method|charged\s+to|billing\s+statement)\b/i.test(
      combined,
    );

  // Strong-signal gate: explicit invoice/receipt keyword + labeled total + >= 1 corroborating signal
  if (!invoiceNumber && !dueDate && !merchant && !hasBillingStructure) return null;

  const isInvoice = /\b(?:invoice|amount\s+due|balance\s+due|total\s+due|due\s+date|billing\s+statement)\b/i.test(
    combined,
  );
  const paid = /\b(?:total\s+paid|amount\s+paid|payment\s+received|paid\s+in\s+full|receipt)\b/i.test(combined) && !dueDate;

  return {
    kind: 'invoice',
    subtype: isInvoice ? 'invoice' : 'receipt',
    ...(merchant ? { merchant } : {}),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    amount,
    ...(currency ? { currency } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(paid ? { paid: true } : {}),
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Deterministically inspect a forwarded/inbound email for high-confidence
 * transactional items (flight, hotel, invoice/receipt, calendar invite).
 * Returns `null` when strong structured signals are absent. Pure.
 */
export function extractForwardedEmailSignals(input: ForwardedEmailExtractInput): ForwardedEmailSignals | null {
  const rawSubject = String(input.subject ?? '').slice(0, 500);
  const rawBody = String(input.body ?? '').slice(0, MAX_SCAN_BODY_CHARS);
  const attachments = input.attachments ?? [];

  if (!rawSubject.trim() && !rawBody.trim() && attachments.length === 0) return null;

  const forwarded = isForwardedEmail(rawSubject, rawBody, input.rawHeaders);

  const redactedSubject = redactSensitiveEmailText(rawSubject);
  const redactedBody = redactSensitiveEmailText(rawBody);
  let redactedSensitiveCount = redactedSubject.count + redactedBody.count;

  const safeAttachments: ForwardedEmailAttachmentInput[] = attachments.slice(0, 10).map((att) => {
    if (!att.text) return att;
    const red = redactSensitiveEmailText(att.text.slice(0, MAX_SCAN_ICS_CHARS));
    redactedSensitiveCount += red.count;
    return { ...att, text: red.text };
  });

  const subject = redactedSubject.text;
  const body = redactedBody.text;

  const invite = extractInvite(body, safeAttachments);
  const flight = extractFlight(subject, body);
  const hotel = extractHotel(subject, body, Boolean(flight));
  const invoice = extractInvoice(subject, body, Boolean(flight || hotel));

  const kinds: ForwardedItemKind[] = [];
  if (flight) kinds.push('flight');
  if (hotel) kinds.push('hotel');
  if (invoice) kinds.push('invoice');
  if (invite) kinds.push('invite');

  if (kinds.length === 0) return null;

  return {
    forwarded,
    kinds,
    ...(flight ? { flight } : {}),
    ...(hotel ? { hotel } : {}),
    ...(invoice ? { invoice } : {}),
    ...(invite ? { invite } : {}),
    redactedSensitiveCount,
  };
}

function kindDisplayLabel(signals: ForwardedEmailSignals, k: ForwardedItemKind): string {
  if (k === 'flight') return 'Flight';
  if (k === 'hotel') return 'Hotel';
  if (k === 'invite') return 'Calendar invite';
  return signals.invoice?.subtype === 'receipt' ? 'Receipt' : 'Invoice';
}

/**
 * Format extracted signals into a compact, redacted, strictly bounded summary
 * block (`<= MAX_FORWARDED_BLOCK_CHARS`). Returns `null` when `signals` is null
 * or empty. Pure.
 */
export function formatForwardedEmailSignalsBlock(signals: ForwardedEmailSignals | null | undefined): string | null {
  if (!signals || !signals.kinds.length) return null;

  const labels = signals.kinds.map((k) => kindDisplayLabel(signals, k)).join(', ');
  const lines: string[] = [`${FORWARDED_HINT_PREFIX} — ${labels}]`];

  if (signals.flight) {
    const f = signals.flight;
    const parts: string[] = [];
    if (f.airline) parts.push(f.airline);
    if (f.flightNumbers.length) parts.push(f.flightNumbers.join(', '));
    if (f.routes.length) parts.push(`Route: ${f.routes.join(', ')}`);
    if (f.confirmationCode) parts.push(`Confirmation: ${f.confirmationCode}`);
    if (f.departureDates.length) parts.push(`Date: ${f.departureDates.join(', ')}`);
    lines.push(`- Flight: ${parts.join(' · ')}`);
  }

  if (signals.hotel) {
    const h = signals.hotel;
    const parts: string[] = [];
    if (h.hotelName) parts.push(h.hotelName);
    if (h.confirmationCode) parts.push(`Confirmation: ${h.confirmationCode}`);
    if (h.checkIn) parts.push(`Check-in: ${h.checkIn}`);
    if (h.checkOut) parts.push(`Check-out: ${h.checkOut}`);
    if (h.nights) parts.push(`${h.nights} night${h.nights === 1 ? '' : 's'}`);
    if (h.totalAmount) parts.push(`Total: ${h.totalAmount}`);
    lines.push(`- Hotel: ${parts.join(' · ')}`);
  }

  if (signals.invoice) {
    const inv = signals.invoice;
    const label = inv.subtype === 'receipt' ? 'Receipt' : 'Invoice';
    const parts: string[] = [];
    if (inv.merchant) parts.push(inv.merchant);
    if (inv.invoiceNumber) parts.push(`#${inv.invoiceNumber}`);
    if (inv.amount) {
      const hasCurr = inv.currency && inv.amount.toUpperCase().includes(inv.currency);
      parts.push(`Amount: ${hasCurr || !inv.currency ? inv.amount : `${inv.amount} ${inv.currency}`}`);
    }
    if (inv.dueDate) parts.push(`Due: ${inv.dueDate}`);
    else if (inv.paid) parts.push('Status: Paid');
    lines.push(`- ${label}: ${parts.join(' · ')}`);
  }

  if (signals.invite) {
    const v = signals.invite;
    const parts: string[] = [];
    if (v.summary) parts.push(v.summary);
    if (v.start) parts.push(`Start: ${v.start}`);
    if (v.end) parts.push(`End: ${v.end}`);
    if (v.location) parts.push(`Location: ${v.location}`);
    if (v.organizer) parts.push(`Organizer: ${v.organizer}`);
    if (v.meetingUrl && (!v.location || !v.location.includes(v.meetingUrl))) {
      parts.push(`Link: ${v.meetingUrl}`);
    }
    lines.push(`- Calendar invite: ${parts.join(' · ')}`);
  }

  if (signals.redactedSensitiveCount > 0) {
    lines.push('- Note: Sensitive card/token digits were redacted from the summary.');
  }

  // Final defense-in-depth redaction + strict length cap.
  const out = redactSensitiveEmailText(lines.join('\n')).text;
  if (out.length <= MAX_FORWARDED_BLOCK_CHARS) return out;
  return `${out.slice(0, MAX_FORWARDED_BLOCK_CHARS - 1)}…`;
}
