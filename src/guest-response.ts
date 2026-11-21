import { attr, items, type CmsPage } from './cms';

function responseTime(value: unknown): number {
  const raw = String(value ?? '').trim();
  // Legacy SQLite dates omit the UTC zone; do not interpret them in the server timezone.
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
}

/** Contact refreshes and check-ins are not new RSVP replies. */
export function latestGuestResponseDate(guest: Pick<CmsPage, 'lect' | 'updated_at'>): string {
  let latest = NaN;
  for (const entry of items(guest.lect, 'response')) {
    const status = attr(entry, 'status').trim().toLowerCase();
    if (!['confirmed', 'declined', 'decline'].includes(status)) continue;
    if (/^Updated from contact database/i.test(attr(entry, 'message').trim())) continue;
    const time = responseTime(entry.date);
    if (Number.isFinite(time) && (!Number.isFinite(latest) || time > latest)) latest = time;
  }
  if (!Number.isFinite(latest)) latest = responseTime(guest.updated_at);
  return Number.isFinite(latest) ? new Date(latest).toISOString() : '';
}
