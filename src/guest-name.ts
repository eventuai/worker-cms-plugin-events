import { localized, type CmsPage } from './cms';
import { splitGuestName } from './guest-name-split';

export function guestExportNames(guest: Pick<CmsPage, 'name' | 'lect'>): { first_name: string; last_name: string } {
  const clean = (value: string): string => value.replace(/undefined/g, '').replace(/\s+/g, ' ').trim();
  const full = clean(guest.name || localized(guest.lect, 'name'));
  const first = clean(localized(guest.lect, 'first_name'));
  const last = clean(localized(guest.lect, 'last_name'));
  if (!full || (last && `${first} ${last}`.trim().toLowerCase() === full.toLowerCase())) return { first_name: first, last_name: last };
  if (last && full.toLowerCase().endsWith(` ${last.toLowerCase()}`)) return { first_name: full.slice(0, -last.length).trim(), last_name: last };
  const split = splitGuestName(full);
  return { first_name: split.first_name, last_name: split.last_name };
}
