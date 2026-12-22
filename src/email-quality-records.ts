import { CmsApiError, SHOW_PEOPLE, isHiddenPerson, type CmsClient, type CmsPage } from './cms';

export const qualityEmail = (value: unknown): string => String(value ?? '').trim().toLowerCase();
export interface QualityInput { email: string; quality?: string; status?: string; result?: string; free?: string; source?: string; contact_id?: string }
export const QUALITY_STATUSES = ['verified', 'unverified', 'risky', 'invalid', 'pending'] as const;
export function qualityStatus(record: Record<string, unknown>): string {
  const status = String(record.status || '');
  if (QUALITY_STATUSES.includes(status as typeof QUALITY_STATUSES[number])) return status;
  const value = record.quality;
  if (value === '' || value === undefined || value === null) return 'unverified';
  const score = Number(value);
  return !Number.isFinite(score) ? 'unverified' : score >= 100 ? 'verified' : score <= 0 ? 'invalid' : 'risky';
}
export function qualityDelivery(record: CmsPage | undefined, fallback: 'good' | 'risky' | 'invalid'): 'good' | 'risky' | 'invalid' {
  if (!record || fallback === 'invalid') return fallback;
  const status = qualityStatus(record.lect);
  return status === 'verified' ? 'good' : status === 'invalid' ? 'invalid' : 'risky';
}

// Records are found by slug, and the address itself is a sealed lect field, so
// neither the slug nor the page name may reveal it. The slug is an HMAC under
// EMAIL_QUALITY_KEY, shared by every plugin that reads these records; changing
// the key orphans every record. Records from before the key carry an unkeyed
// SHA-256 slug and the address as their name until the contacts plugin re-keys
// them, so reads look up both slugs.
export interface QualityKeyEnv { EMAIL_QUALITY_KEY?: string }
export const QUALITY_RECORD_NAME = 'Email quality record';
export class QualityKeyMissingError extends Error {
  constructor() { super('Set EMAIL_QUALITY_KEY in Admin → Plugins → Edit (Tenant variables) or as a Worker secret (wrangler secret put EMAIL_QUALITY_KEY) so email quality records can be found and saved.'); }
}
/** Without this, an address known to be invalid would count as one never checked. */
export class QualityHiddenError extends Error {
  constructor() { super(`The CMS hides email quality records from the Events plugin. ${SHOW_PEOPLE}`); }
}
const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
/** Slug for each address, keyed with one imported key. */
export async function qualitySlugs(env: QualityKeyEnv, emails: string[]): Promise<string[]> {
  if (!env.EMAIL_QUALITY_KEY) throw new QualityKeyMissingError();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.EMAIL_QUALITY_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Promise.all(emails.map(async email => 'eqk-' + hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(qualityEmail(email))))));
}
export async function qualitySlug(env: QualityKeyEnv, email: string): Promise<string> {
  return (await qualitySlugs(env, [email]))[0];
}
export async function legacyQualitySlug(email: string): Promise<string> {
  return 'eq-' + hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(qualityEmail(email))));
}
export const isLegacyQualityRecord = (page: Pick<CmsPage, 'slug' | 'name'>): boolean => !page.slug.startsWith('eqk-') || page.name !== QUALITY_RECORD_NAME;
/** Exact lookups in bounded batches; reports are private draft pages, never published. */
export async function readEmailQuality(cms: Pick<CmsClient, 'request'>, env: QualityKeyEnv, emails: string[], optional = true): Promise<Map<string, CmsPage>> {
  const wanted = [...new Set(emails.map(qualityEmail).filter(Boolean))];
  const wantedSet = new Set(wanted);
  const keyed = await qualitySlugs(env, wanted);
  const legacy = await Promise.all(wanted.map(legacyQualitySlug));
  const result = new Map<string, CmsPage>();
  // Two slugs per address keeps each request within the API's 500-slug cap.
  for (let offset = 0; offset < wanted.length; offset += 200) {
    const slugs = [...keyed.slice(offset, offset + 200), ...legacy.slice(offset, offset + 200)];
    const params = new URLSearchParams({ page_type: 'email_quality', slugs: slugs.join(','), limit: '500' });
    let pages: CmsPage[];
    try { pages = (await cms.request<{ pages: CmsPage[] }>('GET', `/pages?${params}`)).pages; }
    catch (error) {
      if (optional && error instanceof CmsApiError && [403, 404].includes(error.status)) return new Map();
      throw error;
    }
    for (const page of pages) {
      if (isHiddenPerson(page)) throw new QualityHiddenError();
      const email = qualityEmail(page.lect.email || page.name);
      if (page.page_type !== 'email_quality' || !wantedSet.has(email)) continue;
      if (result.has(email)) throw new Error(`Multiple quality records for ${email}. Resolve them before updating.`);
      result.set(email, page);
    }
  }
  return result;
}
