/**
 * One-off: for every professional with GCal tokens but no calendarId,
 * call listCalendars and persist the primary calendar's id.
 * Fixes the "silent disconnect" state where OAuth completed but the user
 * never picked a calendar in the UI — see #243.
 *
 * Run: pnpm tsx scripts/backfill_professional_calendar_id.ts
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { resolve } from 'node:path';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { google } from 'googleapis';

config({ path: resolve(process.cwd(), '../../.env') });

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter });

async function listCalendars(accessToken: string, refreshToken: string) {
  const oauth2 = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  );
  oauth2.setCredentials({ access_token: accessToken, refresh_token: refreshToken });
  const cal = google.calendar({ version: 'v3', auth: oauth2 });
  const res = await cal.calendarList.list();
  return (res.data.items ?? []).map((c) => ({ id: c.id ?? '', name: c.summary ?? '', primary: c.primary ?? false }));
}

async function main() {
  const pros = await prisma.professional.findMany();
  let fixed = 0;
  for (const p of pros) {
    const meta = (p.metadata ?? {}) as Record<string, any>;
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken) continue;
    if (gc.calendarId) continue;

    console.log(`[backfill] ${p.name} (${p.id}) → tokens present, calendarId missing`);
    try {
      const cals = await listCalendars(gc.accessToken, gc.refreshToken);
      const primary = cals.find((c) => c.primary) ?? cals[0];
      if (!primary?.id) {
        console.log(`[backfill]   no calendars returned, skipping`);
        continue;
      }
      const newMeta = {
        ...meta,
        googleCalendar: { ...gc, calendarId: primary.id, calendarName: primary.name },
        googleCalendarId: primary.id,
      };
      await prisma.professional.update({
        where: { id: p.id },
        data: { metadata: JSON.parse(JSON.stringify(newMeta)) },
      });
      console.log(`[backfill]   set calendarId=${primary.id} (${primary.name})`);
      fixed++;
    } catch (err) {
      console.error(`[backfill]   error:`, err);
    }
  }
  console.log(`[backfill] done. fixed=${fixed}`);
}

main().finally(() => prisma.$disconnect());
