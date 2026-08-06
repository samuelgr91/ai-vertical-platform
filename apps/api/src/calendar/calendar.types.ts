export interface ZonedDateTime {
  iso: string;
  tz: string;
}

export interface GoogleCalendarConfig {
  calendarId?: string;
  calendarName?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiry?: number;
  connectedAt?: string;
  connectedEmail?: string;
  /** Set when a refresh attempt against valid-looking tokens fails (revoked, invalid_grant).
   *  Cleared by the next successful save / reconnect flow. While set, callers must
   *  treat the calendar as unavailable and avoid offering bookings. */
  disconnectedAt?: string;
  disconnectedReason?: 'refresh_failed' | 'manual';
}

export type CalendarProvider = 'internal' | 'google';

export interface GoogleBusyInterval {
  googleEventId: string;
  startsAt: string;
  endsAt: string;
  platformEventId?: string;
}

export interface GoogleRemoteEventChange {
  googleEventId: string;
  status: string;
  startsAt?: string;
  endsAt?: string;
  allDay: boolean;
  blocking: boolean;
  privateEvent: boolean;
  displayTitle: string;
  platformEventId?: string;
  etag?: string;
  updatedAt?: string;
}

export interface GoogleEventChangesPage {
  items: GoogleRemoteEventChange[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface GoogleWatchRegistration {
  resourceId: string;
  expiresAt: Date;
}
