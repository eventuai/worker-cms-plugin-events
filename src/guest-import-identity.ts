import { attr, type CmsPage } from './cms';
import { ImportValidationError, type ImportConflictRecord } from './import-upload';

const ADMIN_BASE = '/admin/plugins/events';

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
/**
 * Explicit identities must agree. Source numbers are unique only inside this list.
 * The guest ID is checked first: it is unique, so it settles a row even when a
 * guest number or Source No. is (wrongly) shared by several stored guests.
 * `contacts` holds the contacts that are named by id in one place and by uuid in another.
 */
export function guestIdentityMatcher(existing: CmsPage[], contacts = new Map<string, CmsPage>()): (guest: GuestImportIdentity) => CmsPage | undefined {
  // One name for a contact, so that its id and its uuid match.
  const contactName = (value: string) => String(contacts.get(value)?.id ?? value);
  const getters = [
    (page: CmsPage) => String(page.id),
    (page: CmsPage) => storedSourceNo(page.lect),
    (page: CmsPage) => attr(page.lect, 'no'),
    (page: CmsPage) => contactName(String((page.lect._pointers as Record<string, unknown> | undefined)?.contact || page.lect.contact_id || '')),
  ];
  const indexes = getters.map(get => {
    const index = new Map<string, CmsPage[]>();
    for (const page of existing) { const key = get(page).trim(); if (key) index.set(key, [...(index.get(key) || []), page]); }
    return index;
  });
  return guest => {
    const source = incomingSourceNo(guest);
    const contact = contactName(guest.values.contact ?? '');
    const selectors: Array<[string, string]> = [
      ['guest ID', guest.id ? String(guest.id) : ''],
      ['Source No.', source],
      ['guest number', guest.values.no || ''],
      ['contact ID', contact || ''],
    ];
    let match: CmsPage | undefined;
    for (const [index, [label, value]] of selectors.entries()) {
      if (!value) continue;
      const matches = indexes[index].get(value) || [];
      if (matches.length > 1) {
        if (match && matches.some(page => page.id === match!.id)) continue;
        throw conflict(`${label} “${value}” belongs to multiple guests in this list.`, guest, matches);
      }
      if (!matches.length) continue;
      if (match && match.id !== matches[0].id) throw conflict('Source No., guest number, guest ID and contact ID identify different guests.', guest, [match, matches[0]]);
      match = matches[0];
    }
    if (match) {
      const stored = storedSourceNo(match.lect);
      if (source && stored && source !== stored) throw conflict(`Guest ${match.id} has Source No. “${stored}”, conflicting with “${source}”.`, guest, [match]);
      if (guest.id && guest.id !== match.id) throw conflict(`Guest ID ${guest.id} conflicts with the matched guest ${match.id}.`, guest, [match]);
      const linked = getters[3](match);
      if (contact && linked && contact !== linked) throw conflict('The contact ID conflicts with the matched guest.', guest, [match]);
    }
    return match;
  };
}
function importRecord(guest: GuestImportIdentity): ImportConflictRecord {
  return { source: 'import', id: guest.id ? String(guest.id) : '', name: guest.name, email: guest.values.email ?? '', no: guest.values.no ?? '', sourceNo: guest.values.source_no ?? '', href: '' };
}
function cmsRecord(page: CmsPage): ImportConflictRecord {
  const listId = String((page.lect._pointers as Record<string, unknown> | undefined)?.mail_list || page.page_id || '');
  return {
    source: 'cms', id: String(page.id), name: page.name, email: attr(page.lect, 'email'), no: attr(page.lect, 'no'), sourceNo: attr(page.lect, 'source_no'),
    href: listId ? `${ADMIN_BASE}/rsvp/${listId}/guests/${page.id}` : '',
  };
}
/** The import row plus the CMS guests it collided with, for the error page. */
function conflict(message: string, guest: GuestImportIdentity, pages: CmsPage[]): ImportValidationError {
  const unique = [...new Map(pages.map(page => [page.id, page])).values()];
  return new ImportValidationError(message, [importRecord(guest), ...unique.map(cmsRecord)]);
}
export function explicitGuestMatch(guest: GuestImportIdentity, existing: CmsPage[]): CmsPage | undefined {
  return guestIdentityMatcher(existing)(guest);
}
