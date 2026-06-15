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
}

export type CalendarProvider = 'internal' | 'google';
