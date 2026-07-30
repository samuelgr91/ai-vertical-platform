/**
 * Per-professional schedule helpers. Brazil-local (BRT, fixed UTC-3 since 2019 — no DST).
 *
 * `workingHours` shape on Professional:
 *   { "0": [], "1": [{ "start": "08:00", "end": "12:00" }, { "start": "13:00", "end": "18:00" }], ... }
 * Keys "0".."6" map Sun..Sat. Missing key or empty list = closed.
 */
export interface WorkingInterval {
  start: string; // "HH:MM" BRT
  end: string; // "HH:MM" BRT
}
export type WorkingHours = Record<string, WorkingInterval[]>;

export const BRT_OFFSET = '-03:00';

const DOW_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function brtFields(d: Date): { dow: number; hhmm: string; ymd: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const dict: Record<string, string> = {};
  for (const p of parts) dict[p.type] = p.value;
  return {
    dow: DOW_MAP[dict.weekday] ?? -1,
    hhmm: `${dict.hour}:${dict.minute}`,
    ymd: `${dict.year}-${dict.month}-${dict.day}`,
  };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function isValidWorkingHours(value: unknown): value is WorkingHours {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[0-6]$/.test(k)) return false;
    if (!Array.isArray(v)) return false;
    for (const iv of v) {
      if (!iv || typeof iv !== 'object') return false;
      const i = iv as Record<string, unknown>;
      if (typeof i.start !== 'string' || typeof i.end !== 'string')
        return false;
      if (!/^\d{2}:\d{2}$/.test(i.start) || !/^\d{2}:\d{2}$/.test(i.end))
        return false;
      if (toMinutes(i.start) >= toMinutes(i.end)) return false;
    }
  }
  return true;
}

/** True when [start, start + durationMins) lies fully inside one of the day's working intervals (BRT). */
export function isWithinWorkingHours(
  wh: WorkingHours,
  start: Date,
  durationMins: number,
): boolean {
  const end = new Date(start.getTime() + durationMins * 60_000);
  const s = brtFields(start);
  const e = brtFields(end);
  if (s.dow !== e.dow || s.ymd !== e.ymd) return false; // slot must not cross midnight BRT
  const intervals = wh[String(s.dow)] ?? [];
  const startMin = toMinutes(s.hhmm);
  const endMin = toMinutes(e.hhmm);
  return intervals.some(
    (iv) => toMinutes(iv.start) <= startMin && endMin <= toMinutes(iv.end),
  );
}

/** True when the slot starts on the duration grid anchored at each interval's start. */
export function alignsWithSlotGrid(
  wh: WorkingHours,
  start: Date,
  durationMins: number,
): boolean {
  const { dow, hhmm } = brtFields(start);
  const intervals = wh[String(dow)] ?? [];
  const startMin = toMinutes(hhmm);
  for (const iv of intervals) {
    const ivStart = toMinutes(iv.start);
    const ivEnd = toMinutes(iv.end);
    if (ivStart <= startMin && startMin < ivEnd) {
      if ((startMin - ivStart) % durationMins === 0) return true;
    }
  }
  return false;
}

/** All slot starts for a BRT calendar date, as ISO UTC strings. */
export function enumerateSlotsForDay(
  wh: WorkingHours,
  dateBRT: string,
  durationMins: number,
): string[] {
  // Probe at BRT noon to read weekday; output is purely from interval math.
  const noonUtcMs = Date.parse(`${dateBRT}T12:00:00${BRT_OFFSET}`);
  if (Number.isNaN(noonUtcMs)) return [];
  const { dow } = brtFields(new Date(noonUtcMs));
  const intervals = wh[String(dow)] ?? [];
  const out: string[] = [];
  for (const iv of intervals) {
    const startMin = toMinutes(iv.start);
    const endMin = toMinutes(iv.end);
    for (
      let cur = startMin;
      cur + durationMins <= endMin;
      cur += durationMins
    ) {
      const hh = String(Math.floor(cur / 60)).padStart(2, '0');
      const mm = String(cur % 60).padStart(2, '0');
      const utcMs = Date.parse(`${dateBRT}T${hh}:${mm}:00${BRT_OFFSET}`);
      out.push(new Date(utcMs).toISOString());
    }
  }
  return out;
}

/** Default 24/7 schedule used as a fallback when a professional has none configured. */
export const DEFAULT_WORKING_HOURS: WorkingHours = {
  '0': [],
  '1': [
    { start: '08:00', end: '12:00' },
    { start: '13:00', end: '18:00' },
  ],
  '2': [
    { start: '08:00', end: '12:00' },
    { start: '13:00', end: '18:00' },
  ],
  '3': [
    { start: '08:00', end: '12:00' },
    { start: '13:00', end: '18:00' },
  ],
  '4': [
    { start: '08:00', end: '12:00' },
    { start: '13:00', end: '18:00' },
  ],
  '5': [
    { start: '08:00', end: '12:00' },
    { start: '13:00', end: '18:00' },
  ],
  '6': [{ start: '08:00', end: '12:00' }],
};
