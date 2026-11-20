/**
 * Home-screen Today (calendar) card — owner 2026-10-21: "where did the
 * calendar view go from the main homepage chat on a new chat?" It had not
 * been removed: the card rendered ONLY when the calendar was connected AND had
 * at least one event (or was loading). A connected calendar with nothing on
 * today's date, or a failed read that the backend reported as an empty list,
 * rendered nothing at all. These source pins hold the three connected states
 * (events / empty day / error + Retry) and the backend's honest error field.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
// SEC-10 (2026-11-20): page.tsx's module-level helpers moved (pure moves) to sibling modules — the page source
// is those modules plus page.tsx, in their original order.
const PAGE = ['./sidebar-tree.tsx', './chat-list-retention.ts', './page-helpers.ts', './page.tsx'].map((f) => src(f)).join('\n');

describe('home Today card never vanishes while the calendar is connected', () => {
  it('renders an empty-day line when connected with no events', () => {
    expect(PAGE).toContain('{calendarConnected && !calendarLoading && calendarEvents.length === 0 && (');
    expect(PAGE).toContain("{tHome('nothingToday')}"); // SEC-8: catalog key
    expect(enCA.home.nothingToday).toBe('Nothing on your calendar today.');
  });
  it('renders the failure + Retry when the read failed', () => {
    expect(PAGE).toContain("{tHome('calendarLoadError')}");
    expect(enCA.home.calendarLoadError).toBe("Couldn't load your calendar right now.");
    expect(PAGE).toContain('onClick={loadCalendar}');
    expect(PAGE).toContain('setCalendarError(data.error ?? null);');
    // the fetch failure path sets the flag instead of swallowing silently
    expect(PAGE).toContain(".catch(() => { setCalendarError('unavailable'); })");
  });
  it('a dead Google token (rotated OAuth client) reads RECONNECT with a link to Integrations, never an empty day', () => {
    expect(PAGE).toContain("{tHome('googleReconnect')}");
    expect(enCA.home.googleReconnect).toBe('Google needs to be reconnected to read your calendar.');
    expect(PAGE).toContain("router.push('/account?tab=integrations')");
    // 2026-11-06: the Google half moved into buildGoogleHomeCalendar so the
    // Apple half could be merged into ONE response — the reconnect verdict is
    // still produced there, unchanged.
    // 2026-11-07 (ticket 9ea25082): the two halves then moved OUT of the
    // controller class into calendar/home-calendar.ts, because Express calls a
    // route handler with no receiver and `this.` is undefined inside it. The
    // reconnect contract is unchanged; only its HOME file is. These pins follow
    // the code rather than being loosened — a regression in the verdict still
    // fails here.
    const halve = src('../../../backend/src/modules/crossmodel/calendar/home-calendar.ts');
    expect(halve).toContain('googleMcp.resolveGoogleAccount(userId)');
    expect(halve).toContain("return { connected: true, events: [], error: 'reconnect' };");
  });
  it('the connect row still renders when not connected', () => {
    expect(PAGE).toContain('{!calendarConnected && !calendarLoading && (');
    expect(PAGE).toContain('Connect your calendar');
  });
  it('the backend reports a failed read as error:unavailable on a connected calendar', () => {
    // 2026-11-07 (ticket 9ea25082): the two halves moved to
    // calendar/home-calendar.ts (unbound-handler fix). The honest-read contract
    // below is asserted against the file that now owns it; the merged ENDPOINT
    // assertions still target the controller, where that merge still lives.
    const halve = src('../../../backend/src/modules/crossmodel/calendar/home-calendar.ts');
    expect(halve).toContain("return { connected: true, events: [], error: 'unavailable' };");
    expect(halve).toContain("return { connected, events: [], ...(connected ? { error: 'unavailable' } : {}) };");
    // SEC-10 (2026-11-20): getCalendarEventsForHome moved (a pure move) to crossmodel-controller.home.ts.
    const ctrl = src('../../../backend/src/modules/crossmodel/crossmodel-controller.home.ts');
    // The merged endpoint must still carry the Google error through to the
    // client (`data.error`) instead of swallowing it while merging sources.
    expect(ctrl).toContain('if (google?.error) data.error = google.error;');
    expect(src('../../lib/api/crossmodel.ts')).toContain("error?: 'unavailable' | 'reconnect';");
  });
});
