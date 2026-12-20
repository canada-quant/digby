import { machineWakePreamble, personalScheduleWakePreamble } from './machine-wake';

describe('personalScheduleWakePreamble', () => {
  const fixedNow = new Date('2026-12-16T10:30:00.000Z');

  it('starts with the [MACHINE-TRIGGERED RUN prefix and grounds the ISO clock', () => {
    const out = personalScheduleWakePreamble(fixedNow);
    expect(out.startsWith('[MACHINE-TRIGGERED RUN')).toBe(true);
    expect(out).toContain('2026-12-16T10:30:00.000Z');
  });

  it('stays compact and omits Fleet Supervisor audit jargon', () => {
    const out = personalScheduleWakePreamble(fixedNow);
    const full = machineWakePreamble(fixedNow);
    expect(out.length).toBeLessThan(1200);
    expect(out.length).toBeLessThan(full.length / 4);
    expect(out).not.toContain('UNVERIFIED');
    expect(out).not.toContain('EVIDENCE LEDGER');
    expect(out).not.toContain('list_chats');
    expect(out).not.toContain('get_chat_messages');
    expect(out).not.toContain('file_feedback');
    expect(out).not.toContain('the owner');
    expect(out).toContain('Nothing new.');
  });

  it('routes through machineWakePreamble when { personalSchedule: true } is passed and keeps full contract otherwise', () => {
    expect(machineWakePreamble(fixedNow, { personalSchedule: true })).toBe(personalScheduleWakePreamble(fixedNow));
    const full = machineWakePreamble(fixedNow);
    expect(full).toContain('FRESHNESS CONTRACT');
    expect(full).toContain('EVIDENCE LIST');
  });
});
