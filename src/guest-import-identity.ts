import { attr, type CmsPage } from './cms';
import { ImportValidationError } from './import-upload';

export interface GuestImportIdentity { id: number | null; name: string; values: Record<string, string>; custom: Record<string, string> }
function sourceValue(values: Record<string, unknown>): string {
  const keys = ['source_no', 'rsvp_custom_source_no', 'rsvp-custom-source-no'];
  const found = [...new Set(keys.map(key => String(values[key] ?? '').trim()).filter(Boolean))];
  if (found.length > 1) throw new ImportValidationError('Conflicting Source No. values were found on the same guest.');
  return found[0] ?? '';
}
export function storedSourceNo(lect: Record<string, unknown>): string {
  const latest = lect.latest_response as { admin?: Record<string, unknown> } | undefined;
  const top = sourceValue(lect); const admin = sourceValue(latest?.admin ?? {});
  if (top && admin && top !== admin) throw new ImportValidationError('Conflicting stored Source No. values. Resolve the guest before importing.');
  return top || admin;
}
export function incomingSourceNo(guest: GuestImportIdentity): string {
  return sourceValue({ ...guest.custom, source_no: guest.values.source_no });
}
export function validateSourceNumbers(guests: GuestImportIdentity[]): void {
  const seen = new Set<string>();
  for (const guest of guests) {
    const source = incomingSourceNo(guest);
    if (source && seen.has(source)) throw new ImportValidationError(`Source No. “${source}” appears more than once in this guest list import.`);
    if (source) seen.add(source);
  }
}
/** Explicit identities must agree. Source numbers are unique only inside this list. */
export function guestIdentityMatcher(existing: CmsPage[]): (guest: GuestImportIdentity) => CmsPage | undefined {
  const getters = [
    (page: CmsPage) => storedSourceNo(page.lect),
    (page: CmsPage) => attr(page.lect, 'no'),
    (page: CmsPage) => String(page.id),
    (page: CmsPage) => String((page.lect._pointers as Record<string, unknown> | undefined)?.contact || page.lect.contact_id || ''),
  ];
  const indexes = getters.map(get => {
    const index = new Map<string, CmsPage[]>();
    for (const page of existing) { const key = get(page).trim(); if (key) index.set(key, [...(index.get(key) || []), page]); }
    return index;
  });
  return guest => {
    const source = incomingSourceNo(guest);
    const contact = guest.values.contact;
    const selectors: Array<[string, string]> = [
      ['Source No.', source],
      ['guest number', guest.values.no || ''],
      ['guest ID', guest.id ? String(guest.id) : ''],
      ['contact ID', contact || ''],
    ];
    let match: CmsPage | undefined;
    for (const [index, [label, value]] of selectors.entries()) {
      if (!value) continue;
      const matches = indexes[index].get(value) || [];
      if (matches.length > 1) {
        if (match && matches.some(page => page.id === match!.id)) continue;
        throw new ImportValidationError(`${label} “${value}” belongs to multiple guests in this list.`);
      }
      if (!matches.length) continue;
      if (match && match.id !== matches[0].id) throw new ImportValidationError('Source No., guest number, guest ID and contact ID identify different guests.');
      match = matches[0];
    }
    if (match) {
      const stored = storedSourceNo(match.lect);
      if (source && stored && source !== stored) throw new ImportValidationError(`Guest ${match.id} has Source No. “${stored}”, conflicting with “${source}”.`);
      if (guest.id && guest.id !== match.id) throw new ImportValidationError(`Guest ID ${guest.id} conflicts with the matched guest ${match.id}.`);
      const linked = getters[3](match);
      if (contact && linked && contact !== linked) throw new ImportValidationError('The contact ID conflicts with the matched guest.');
    }
    return match;
  };
}
export function explicitGuestMatch(guest: GuestImportIdentity, existing: CmsPage[]): CmsPage | undefined {
  return guestIdentityMatcher(existing)(guest);
}
