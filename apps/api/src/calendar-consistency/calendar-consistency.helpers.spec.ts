import { CalendarConflictType } from '../generated/prisma/enums';
import {
  calendarConflictFingerprint,
  deterministicGoogleEventId,
  eventDurationMins,
} from './calendar-consistency.helpers';

describe('calendar consistency helpers', () => {
  it('derives a stable Google-compatible id from an Event UUID', () => {
    const value = deterministicGoogleEventId(
      'A1111111-B222-C333-D444-E55555555555',
    );
    expect(value).toBe('aivpa1111111b222c333d444e55555555555');
    expect(value).toMatch(/^[0-9a-v]+$/);
  });

  it('fingerprints equal conflicts identically and different targets differently', () => {
    const base = {
      type: CalendarConflictType.SLOT_COLLISION,
      localStartsAt: new Date('2035-01-01T10:00:00.000Z'),
      remoteStartsAt: new Date('2035-01-01T11:00:00.000Z'),
    };
    expect(calendarConflictFingerprint(base)).toBe(
      calendarConflictFingerprint(base),
    );
    expect(
      calendarConflictFingerprint({
        ...base,
        competingEventId: 'other',
      }),
    ).not.toBe(calendarConflictFingerprint(base));
  });

  it('preserves explicit event duration and defaults invalid duration to 30 minutes', () => {
    expect(
      eventDurationMins({
        startsAt: new Date('2035-01-01T10:00:00.000Z'),
        endsAt: new Date('2035-01-01T10:45:00.000Z'),
      }),
    ).toBe(45);
    expect(
      eventDurationMins({
        startsAt: new Date('2035-01-01T10:00:00.000Z'),
        endsAt: new Date('2035-01-01T09:00:00.000Z'),
      }),
    ).toBe(30);
  });
});
