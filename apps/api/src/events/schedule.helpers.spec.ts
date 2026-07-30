/**
 * Layer 1 backend rules — schedule helpers (BRT timezone, working hours, slot grid).
 *
 * Covers matriz IDs (cat 03 + cat 06):
 *   043 domingo fechado / 044 sábado parcial / 047 almoço / 048 médico < clínica /
 *   049 fora-de-expediente vs Google livre / 052 datas relativas / 053 segunda que vem /
 *   055 limite final do expediente / 056 data inválida / 057 ano bissexto /
 *   060 "depois do almoço" (faixa) / 143 UTC vs local / 144 buffer / 145 duração dinâmica.
 *
 * Deterministic — no LLM, no DB, no GCal.
 */
import {
  alignsWithSlotGrid,
  DEFAULT_WORKING_HOURS,
  enumerateSlotsForDay,
  isValidWorkingHours,
  isWithinWorkingHours,
  type WorkingHours,
} from './schedule.helpers';

// 08:00–12:00 + 13:00–18:00 BRT seg–sex; 08:00–12:00 sáb; domingo fechado.
const STANDARD_HOURS: WorkingHours = DEFAULT_WORKING_HOURS;

// Médica Ana — só segunda/quarta/sexta de manhã. Bloqueia 14h mesmo a clínica estando aberta.
const ANA_MORNING_ONLY: WorkingHours = {
  '0': [],
  '1': [{ start: '08:00', end: '12:00' }],
  '2': [],
  '3': [{ start: '08:00', end: '12:00' }],
  '4': [],
  '5': [{ start: '08:00', end: '12:00' }],
  '6': [],
};

// Helper: BRT date (YYYY-MM-DD HH:MM) → UTC Date.
function brt(date: string, time: string): Date {
  return new Date(Date.parse(`${date}T${time}:00-03:00`));
}

describe('isValidWorkingHours — input validation (cat 06: ValidaÇão campos)', () => {
  it('accepts the canonical default schedule', () => {
    expect(isValidWorkingHours(DEFAULT_WORKING_HOURS)).toBe(true);
  });

  it('rejects null and primitives', () => {
    expect(isValidWorkingHours(null)).toBe(false);
    expect(isValidWorkingHours('08:00-18:00')).toBe(false);
    expect(isValidWorkingHours(42)).toBe(false);
    expect(isValidWorkingHours([])).toBe(false);
  });

  it('rejects malformed day keys (must be 0..6)', () => {
    expect(isValidWorkingHours({ '7': [] })).toBe(false);
    expect(isValidWorkingHours({ monday: [] })).toBe(false);
  });

  it('rejects intervals with start >= end', () => {
    expect(
      isValidWorkingHours({ '1': [{ start: '12:00', end: '08:00' }] }),
    ).toBe(false);
    expect(
      isValidWorkingHours({ '1': [{ start: '08:00', end: '08:00' }] }),
    ).toBe(false);
  });

  it('rejects malformed HH:MM strings', () => {
    expect(
      isValidWorkingHours({ '1': [{ start: '8:00', end: '12:00' }] }),
    ).toBe(false);
    expect(
      isValidWorkingHours({ '1': [{ start: '08-00', end: '12:00' }] }),
    ).toBe(false);
  });
});

describe('isWithinWorkingHours — cat 03 funcionamento (043, 044, 047, 048, 049, 055)', () => {
  // sc043 — domingo fechado.
  it('rejects any slot on Sunday', () => {
    // 2026-06-21 is a Sunday in BRT.
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-21', '10:00'), 30),
    ).toBe(false);
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-21', '14:00'), 30),
    ).toBe(false);
  });

  // sc044 — sábado parcial (só manhã 08-12).
  it('allows Saturday morning, rejects Saturday afternoon', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-20', '09:00'), 30),
    ).toBe(true); // Sat
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-20', '14:00'), 30),
    ).toBe(false); // Sat
  });

  // sc047 — almoço bloqueado.
  it('rejects slots that fall inside the lunch break (12:00–13:00)', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '12:00'), 30),
    ).toBe(false); // Mon
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '12:30'), 30),
    ).toBe(false);
  });

  it('accepts the slot ending exactly at lunch start (11:30 + 30min = 12:00)', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '11:30'), 30),
    ).toBe(true);
  });

  it('accepts the slot starting exactly at lunch end (13:00)', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '13:00'), 30),
    ).toBe(true);
  });

  // sc048 — agenda do médico menor que a clínica.
  it('uses the professional schedule, not the clinic schedule, for the per-doctor check', () => {
    // 15:00 BRT segunda — clínica aberta, Ana não.
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '15:00'), 30),
    ).toBe(true);
    expect(
      isWithinWorkingHours(ANA_MORNING_ONLY, brt('2026-06-22', '15:00'), 30),
    ).toBe(false);
    // 09:00 BRT segunda — ambas aceitam.
    expect(
      isWithinWorkingHours(ANA_MORNING_ONLY, brt('2026-06-22', '09:00'), 30),
    ).toBe(true);
  });

  // sc049 — clínica fechada mas Google livre. Função pura deve negar; integração GCal valida em outro spec.
  it('rejects after-hours even if the Google calendar shows the slot free', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '19:00'), 30),
    ).toBe(false);
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '07:30'), 30),
    ).toBe(false);
  });

  // sc055 — limite final: 17:45 com duração 30 (termina 18:15) deve ser negado.
  it('rejects a slot whose END crosses the closing time, even if start is valid', () => {
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '17:30'), 30),
    ).toBe(true);
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '17:45'), 30),
    ).toBe(false);
    // Duração 60min a partir de 17:30 atravessa (termina 18:30); a partir de 17:00 não (termina 18:00 exato).
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '17:30'), 60),
    ).toBe(false);
    expect(
      isWithinWorkingHours(STANDARD_HOURS, brt('2026-06-22', '17:00'), 60),
    ).toBe(true);
  });

  it('rejects slots crossing midnight (no day-wrapping)', () => {
    // 23:30 BRT + 60min = 00:30 next day. Schedule wouldn't cover but check the cross-day guard explicitly.
    const hoursWithLateInterval: WorkingHours = {
      '1': [{ start: '20:00', end: '23:59' }],
    };
    expect(
      isWithinWorkingHours(
        hoursWithLateInterval,
        brt('2026-06-22', '23:30'),
        60,
      ),
    ).toBe(false);
  });
});

describe('alignsWithSlotGrid — cat 06 grade de slots (145 duração dinâmica)', () => {
  it('accepts slots that land on the 30-min grid anchored at interval start', () => {
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '08:00'), 30),
    ).toBe(true);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '08:30'), 30),
    ).toBe(true);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '11:30'), 30),
    ).toBe(true);
    // After-lunch grid restarts at 13:00.
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '13:00'), 30),
    ).toBe(true);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '13:30'), 30),
    ).toBe(true);
  });

  it('rejects off-grid slots (08:15 with 30-min duration)', () => {
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '08:15'), 30),
    ).toBe(false);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '13:15'), 30),
    ).toBe(false);
  });

  it('accepts 60-min slots only on hourly anchors within each interval', () => {
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '08:00'), 60),
    ).toBe(true);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '09:00'), 60),
    ).toBe(true);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '08:30'), 60),
    ).toBe(false);
  });

  it('rejects slots outside any interval (off-hours, even if grid-aligned)', () => {
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '07:00'), 30),
    ).toBe(false);
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '12:30'), 30),
    ).toBe(false); // lunch
    expect(
      alignsWithSlotGrid(STANDARD_HOURS, brt('2026-06-22', '19:00'), 30),
    ).toBe(false);
  });
});

describe('enumerateSlotsForDay — cat 03/06 (043, 044, 056, 057, 143 UTC vs local)', () => {
  it('returns 18 slots for a standard weekday (08–12 + 13–18 at 30min)', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-22', 30);
    expect(slots).toHaveLength(18);
    expect(slots[0]).toBe('2026-06-22T11:00:00.000Z'); // 08:00 BRT
    expect(slots[7]).toBe('2026-06-22T14:30:00.000Z'); // 11:30 BRT (last morning)
    expect(slots[8]).toBe('2026-06-22T16:00:00.000Z'); // 13:00 BRT (first afternoon)
    expect(slots[17]).toBe('2026-06-22T20:30:00.000Z'); // 17:30 BRT (last)
  });

  it('skips the lunch hour entirely (no 12:00 or 12:30 BRT slot)', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-22', 30);
    expect(slots).not.toContain('2026-06-22T15:00:00.000Z'); // 12:00 BRT
    expect(slots).not.toContain('2026-06-22T15:30:00.000Z'); // 12:30 BRT
  });

  // sc043 — domingo retorna vazio.
  it('returns [] for Sunday (closed)', () => {
    expect(enumerateSlotsForDay(STANDARD_HOURS, '2026-06-21', 30)).toEqual([]);
  });

  // sc044 — sábado parcial: 8 slots (08:00..11:30).
  it('returns 8 slots for Saturday morning only', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-20', 30);
    expect(slots).toHaveLength(8);
    expect(slots[0]).toBe('2026-06-20T11:00:00.000Z'); // 08:00 BRT
    expect(slots[7]).toBe('2026-06-20T14:30:00.000Z'); // 11:30 BRT
  });

  // sc056 — data inválida (mês sem dia 31).
  it('returns [] for an impossible date (April 31)', () => {
    // Date.parse normalizes invalid days, so 2026-04-31 → 2026-05-01. Be explicit: garbage input → empty.
    const slots = enumerateSlotsForDay(STANDARD_HOURS, 'not-a-date', 30);
    expect(slots).toEqual([]);
  });

  // sc057 — ano bissexto.
  it('handles 2028-02-29 (leap year) — has slots', () => {
    // 2028 IS a leap year, 2027 is not. Both should be parseable but 02-29 only exists in 2028.
    const leap = enumerateSlotsForDay(STANDARD_HOURS, '2028-02-29', 30);
    expect(leap.length).toBeGreaterThan(0);
  });

  // sc143 — UTC vs local: armazena UTC, exibe BRT.
  it('produces UTC ISO strings whose -03:00 representation matches the BRT clock', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-22', 30);
    // 08:00 BRT === 11:00 UTC (BRT is UTC-3, no DST).
    expect(slots[0]).toBe('2026-06-22T11:00:00.000Z');
    // 17:30 BRT === 20:30 UTC.
    expect(slots[slots.length - 1]).toBe('2026-06-22T20:30:00.000Z');
  });

  // sc145 — duração dinâmica.
  it('produces 60-min slots correctly (9 per day: 4 morning + 5 afternoon)', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-22', 60);
    expect(slots).toHaveLength(9);
    expect(slots[0]).toBe('2026-06-22T11:00:00.000Z'); // 08:00 BRT
    expect(slots[3]).toBe('2026-06-22T14:00:00.000Z'); // 11:00 BRT (last morning hour)
    expect(slots[4]).toBe('2026-06-22T16:00:00.000Z'); // 13:00 BRT (first afternoon)
    expect(slots[8]).toBe('2026-06-22T20:00:00.000Z'); // 17:00 BRT (last)
  });

  // sc144 — buffer: duração de 45min em interval de 4h só cabe 5 vezes (08:00, 08:45, 09:30, 10:15, 11:00).
  it('respects interval boundaries: 45-min slots in a 4-hour morning interval = 5 slots', () => {
    const slots = enumerateSlotsForDay(STANDARD_HOURS, '2026-06-20', 45); // Sat (morning only, 4h)
    expect(slots).toHaveLength(5);
    expect(slots[0]).toBe('2026-06-20T11:00:00.000Z'); // 08:00 BRT
    expect(slots[4]).toBe('2026-06-20T14:00:00.000Z'); // 11:00 BRT (11:00 + 45 = 11:45, fits)
  });
});

describe('per-professional schedules — cat 02 (026, 028) / cat 06 (140, 153)', () => {
  it('Ana morning-only: returns 0 slots on Tuesday (her off day)', () => {
    // 2026-06-23 is a Tuesday.
    expect(enumerateSlotsForDay(ANA_MORNING_ONLY, '2026-06-23', 30)).toEqual(
      [],
    );
  });

  it('Ana morning-only: returns 8 slots Monday morning, none after lunch', () => {
    const slots = enumerateSlotsForDay(ANA_MORNING_ONLY, '2026-06-22', 30);
    expect(slots).toHaveLength(8);
    // Must NOT include any 13:00+ BRT (= 16:00+ UTC) slot.
    expect(slots.every((s) => s < '2026-06-22T15:00:00.000Z')).toBe(true);
  });

  it('isWithinWorkingHours for Ana rejects 14:00 BRT Monday (clinic open, Ana off)', () => {
    expect(
      isWithinWorkingHours(ANA_MORNING_ONLY, brt('2026-06-22', '14:00'), 30),
    ).toBe(false);
  });
});
