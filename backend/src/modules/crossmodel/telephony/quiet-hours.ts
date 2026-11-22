/**
 * SUP-7 telephony — OUTBOUND QUIET HOURS, in the spirit of the CRTC
 * Unsolicited Telecommunications Rules (telemarketing calls only 9:00–21:30 on
 * weekdays and 10:00–18:00 on weekends, the recipient's local time).
 *
 * Digby is not a telemarketer, but an AI placing calls and texts on someone's
 * behalf should keep the same hours. A call or text may go out only when it is
 * inside the window in the RECIPIENT's timezone where that is known, else the
 * OWNER's:
 *
 *   KNOWN = a Canadian area code. Several span more than one zone (northwest
 *   Ontario, BC's interior, Saskatchewan's border, Quebec's Magdalen Islands and
 *   Lower North Shore, Labrador, the three territories); for those the send
 *   must be inside the window in EVERY zone the area code covers — the
 *   cautious reading. US and other numbers fall back to the owner's zone
 *   (Digby does not guess a US timezone from an area code).
 *
 * Pure: Intl only; every function takes `now`.
 */

import { localParts, safeTimeZone } from '../named-agents/proactive/proactive-clock';
import { nanpAreaCode } from './phone-numbers';

export interface QuietWindow {
  /** Minutes after local midnight, [start, end). */
  start: number;
  end: number;
}

export const OUTBOUND_WINDOWS = Object.freeze({
  weekday: { start: 9 * 60, end: 21 * 60 + 30 } as QuietWindow,
  weekend: { start: 10 * 60, end: 18 * 60 } as QuietWindow,
});

const VAN = 'America/Vancouver';
const EDM = 'America/Edmonton';
const DAWSON = 'America/Dawson_Creek';
const REG = 'America/Regina';
const WPG = 'America/Winnipeg';
const TOR = 'America/Toronto';
const HFX = 'America/Halifax';
const MONCTON = 'America/Moncton';
const BLANC = 'America/Blanc-Sablon';
const STJ = 'America/St_Johns';
const GOOSE = 'America/Goose_Bay';
const WHITEHORSE = 'America/Whitehorse';
const RANKIN = 'America/Rankin_Inlet';
const IQALUIT = 'America/Iqaluit';

const BC_ALL = [VAN, EDM, DAWSON];
const QC_EAST = [TOR, HFX, BLANC];

/** Canadian geographic area codes → the zones they cover. */
export const CANADIAN_AREA_ZONES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // British Columbia (604 is the Lower Mainland; the overlays and 250 cover the interior too)
  '604': [VAN], '236': BC_ALL, '250': BC_ALL, '257': BC_ALL, '672': BC_ALL, '778': BC_ALL,
  // Alberta
  '403': [EDM], '587': [EDM], '780': [EDM], '825': [EDM], '368': [EDM],
  // Saskatchewan (Lloydminster keeps Alberta time)
  '306': [REG, EDM], '639': [REG, EDM], '474': [REG, EDM],
  // Manitoba
  '204': [WPG], '431': [WPG], '584': [WPG],
  // Ontario
  '416': [TOR], '647': [TOR], '437': [TOR], '942': [TOR],
  '905': [TOR], '289': [TOR], '365': [TOR], '742': [TOR],
  '613': [TOR], '343': [TOR], '753': [TOR],
  '705': [TOR], '249': [TOR], '683': [TOR],
  '519': [TOR], '226': [TOR], '548': [TOR], '382': [TOR],
  '807': [TOR, WPG],
  // Quebec
  '514': [TOR], '438': [TOR], '263': [TOR],
  '450': [TOR], '579': [TOR], '354': [TOR],
  '819': [TOR], '873': [TOR], '468': [TOR],
  '418': QC_EAST, '581': QC_EAST, '367': QC_EAST,
  // Atlantic
  '506': [MONCTON], '428': [MONCTON],
  '902': [HFX], '782': [HFX],
  '709': [STJ, GOOSE], '879': [STJ, GOOSE],
  // Yukon, Northwest Territories, Nunavut
  '867': [WHITEHORSE, EDM, RANKIN, IQALUIT],
});

/** The recipient's zones when the number tells us (a Canadian area code), else null. */
export function recipientTimeZones(e164: string): string[] | null {
  const npa = nanpAreaCode(e164);
  if (!npa) return null;
  const zones = CANADIAN_AREA_ZONES[npa];
  return zones ? [...zones] : null;
}

/** Is `now` inside the outbound window in zone `tz`? */
export function insideWindowIn(now: Date, tz: string): boolean {
  const p = localParts(now, safeTimeZone(tz));
  const weekend = p.weekday === 0 || p.weekday === 6;
  const w = weekend ? OUTBOUND_WINDOWS.weekend : OUTBOUND_WINDOWS.weekday;
  const m = p.hour * 60 + p.minute;
  return m >= w.start && m < w.end;
}

export interface OutboundWindowCheck {
  allowed: boolean;
  /** recipient: judged on the recipient's area code; owner: on the owner's zone. */
  basis: 'recipient' | 'owner';
  zones: string[];
  /** The next minute the window opens in every zone (within 7 days), when not allowed now. */
  nextAllowedAt: Date | null;
}

/** May an outbound call / text go out now? (see the header). */
export function checkOutboundWindow(now: Date, recipientE164: string, ownerTz: string | null | undefined): OutboundWindowCheck {
  const fromNumber = recipientTimeZones(recipientE164);
  const zones = fromNumber ?? [safeTimeZone(ownerTz ?? 'UTC')];
  const basis = fromNumber ? 'recipient' : 'owner';
  const ok = (at: Date) => zones.every((z) => insideWindowIn(at, z));
  if (ok(now)) return { allowed: true, basis, zones, nextAllowedAt: null };
  // Walk forward in 15-minute steps (bounded: 7 days) to the next opening.
  const step = 15 * 60_000;
  const start = Math.ceil(now.getTime() / step) * step;
  for (let t = start; t < now.getTime() + 7 * 86_400_000; t += step) {
    if (ok(new Date(t))) return { allowed: false, basis, zones, nextAllowedAt: new Date(t) };
  }
  return { allowed: false, basis, zones, nextAllowedAt: null };
}
