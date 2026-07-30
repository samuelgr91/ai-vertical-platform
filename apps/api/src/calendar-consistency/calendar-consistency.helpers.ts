import { createHash } from 'node:crypto';
import {
  CalendarCommandOperation,
  CalendarConflictType,
} from '../generated/prisma/enums';

/**
 * Google accepts caller-supplied event ids made of base32hex characters
 * (0-9, a-v). A UUID without separators already fits that alphabet. Supplying
 * the same deterministic id on every retry turns a crash after events.insert
 * into a harmless replay instead of a duplicate appointment.
 */
export function deterministicGoogleEventId(eventId: string): string {
  const compact = eventId.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (compact.length < 5) {
    return `aivp${createHash('sha256').update(eventId).digest('hex')}`;
  }
  return `aivp${compact}`;
}

export function calendarCommandKey(
  eventId: string,
  version: number,
  operation: CalendarCommandOperation,
): string {
  return `calendar:${eventId}:v${version}:${operation.toLowerCase()}`;
}

export function eventDurationMins(event: {
  startsAt: Date;
  endsAt: Date | null;
}): number {
  if (!event.endsAt) return 30;
  const duration = Math.round(
    (event.endsAt.getTime() - event.startsAt.getTime()) / 60_000,
  );
  return duration > 0 ? duration : 30;
}

export function calendarConflictFingerprint(input: {
  type: CalendarConflictType;
  localStartsAt?: Date | null;
  remoteStartsAt?: Date | null;
  competingEventId?: string | null;
}): string {
  return createHash('sha256')
    .update(
      [
        input.type,
        input.localStartsAt?.toISOString() ?? '-',
        input.remoteStartsAt?.toISOString() ?? '-',
        input.competingEventId ?? '-',
      ].join('|'),
    )
    .digest('hex');
}

export function providerStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as {
    statusCode?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  if (typeof value.statusCode === 'number') return value.statusCode;
  if (typeof value.code === 'number') return value.code;
  if (typeof value.response?.status === 'number') return value.response.status;
  return undefined;
}

export function isRetryableCalendarError(error: unknown): boolean {
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { retryable?: unknown }).retryable === 'boolean'
  ) {
    return (error as { retryable: boolean }).retryable;
  }
  const status = providerStatusCode(error);
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}
