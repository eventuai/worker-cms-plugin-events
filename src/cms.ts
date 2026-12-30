import { signedCmsFetch } from '@lionrockjs/worker-cms-plugin';
// ============================================================
// Events Suite CMS bridge.
//
// Shared Plugin API client/types and neutral lect readers live in @lionrockjs/worker-cms-plugin.
// This file keeps the events plugin's existing imports stable and adds only the
// event-specific helpers that do not belong in the generic SDK.
// ============================================================

import {
  attr,
  compareByWeightThenName,
  items,
  localized,
  pointer,
  type CmsClientEnv,
  type CmsListPointer,
  type CmsPage as BaseCmsPage,
  type CmsPageInput,
  CmsApiError,
  CmsNotConfiguredError,
  blocks,
} from '@lionrockjs/worker-cms-plugin';
import {
  creditShortfall,
  withCredits,
  type CmsCredit,
  type CmsCreditCharge,
  type CmsCreditCurrency,
  type CmsCreditMethods,
  type CmsCreditQuote,
  type CmsCreditShortfall,
  type CmsCreditsInfo,
} from '@lionrockjs/worker-cms-plugin-decorator-credits';
import { compactCheckinCode, guestCheckinCode } from './crypto';
import { isUuid, PageRefClient } from './page-ref';
import { plusGuestDetails } from './plus-guests';

/** Manifest id — must equal MANIFEST.id and the CMS-registered plugin id. */
export const PLUGIN_ID = 'events';

/**
 * What the CMS sends in place of a name, email or phone it hides from plugins.
 * Every hidden value reads the same, so it must never be compared, copied into
 * another record or used as an address.
 */
const HIDDEN = '***';

/** Whether a value is, or was built from, one the CMS hid. */
export function isHiddenValue(value: string): boolean {
  return value.includes(HIDDEN);
}

/** Whether the CMS hid this person's name or email from the plugin. */
export function isHiddenPerson(page: BaseCmsPage): boolean {
  return page.name === HIDDEN || attr(page.lect, 'name') === HIDDEN || attr(page.lect, 'email') === HIDDEN;
}

/** How to get names and emails shown. The CMS checks both the plugin's approval and the user. */
export const SHOW_PEOPLE = 'An administrator can allow it under Plugins → Page types, and you need permission to reveal personal data.';

/** Native CMS admin endpoint used by drag-sort tables to persist page weights in one request. */
export const CMS_BATCH_WEIGHT_ACTION = '/admin/pages/batch-weight';

export {
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  blocks,
  compareByWeightThenName,
  items,
  localized,
  pointer,
  type CmsClientEnv,
  type CmsPageInput,
  creditShortfall,
  type CmsCredit,
  type CmsCreditCharge,
  type CmsCreditCurrency,
  type CmsCreditQuote,
  type CmsCreditShortfall,
  type CmsCreditsInfo,
};

export interface GuestListSummary {
  guest_count: number;
  guest_total: number;
  onhold_count: number;
  to_be_invited_count: number;
  invited_count: number;
  confirmed_count: number;
  declined_count: number;
  unconfirmed_count: number;
  checked_in_count: number;
  checked_in_total: number;
}

export type CmsPage = BaseCmsPage & {
  /** Attached by the events plugin for mail_list pages — not part of the CMS API. */
  guest_summary?: GuestListSummary;
  /** Returned by GET /__cms/pages?include_live_status=1. */
  isPublished?: boolean;
};

/** The page id or uuid that a link, form field or pointer holds. */
export function pageRef(value: unknown): number | string | null {
  if (isUuid(value)) return value;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Selects a related collection of pages for the bulk clone/delete operations.
 * Prefer the lect pointer — the canonical reference (e.g. a guest's list is
 * `_pointers.mail_list`, NOT its parent page) — over the parent page id.
 */
export type CollectionSelector =
  | { pointerKey: string; pointerValue: string }
  | { parentPageId: number };

export interface DuplicateChildrenInput {
  /** Which source pages to clone (by lect pointer or parent page). */
  source: CollectionSelector;
  /** Page type of the pages to clone (e.g. 'guest'). */
  sourcePageType: string;
  /** Parent assigned to the clones. */
  targetPageId: number | null;
  /** Lect fields merged over each clone (e.g. status reset, repointed pointers). */
  lect?: Record<string, unknown>;
  /** Top-level lect keys stripped from each clone before the merge. */
  dropLect?: string[];
}

export interface CmsBatchUpdateInput {
  id: number;
  lect: Record<string, unknown>;
  versionAction?: string;
}

/** One limit from the host's `GET /__cms/limits` — declared in this plugin's
 *  manifest and configured (or defaulted) host-side. Page quotas are enforced
 *  by the host; operational limits are enforced by the plugin. `value: null`
 *  means unlimited; scoped `usage` is only present when the matching query
 *  param (pointer_value / page_id) was sent. */
export interface CmsLimit {
  key: string;
  label: string;
  description: string;
  page_type: string | null;
  scope: 'total' | 'per_parent' | 'per_pointer' | 'per_second';
  pointer_key: string | null;
  value: number | null;
  configured: boolean;
  usage: number | null;
}

/** Expands a selector into the CMS request fields, e.g. prefix 'source_' → source_pointer_key. */
function selectorFields(selector: CollectionSelector, prefix: 'source_' | ''): Record<string, unknown> {
  return 'pointerKey' in selector
    ? { [`${prefix}pointer_key`]: selector.pointerKey, [`${prefix}pointer_value`]: selector.pointerValue }
    : { [`${prefix}${prefix ? 'page_id' : 'parent_id'}`]: selector.parentPageId };
}

export class CmsClient extends PageRefClient {
  declare credits: CmsCreditMethods['credits'];
  declare creditQuote: CmsCreditMethods['creditQuote'];
  declare chargeCredits: CmsCreditMethods['chargeCredits'];
  declare refundCredits: CmsCreditMethods['refundCredits'];
  declare reportCreditUsage: CmsCreditMethods['reportCreditUsage'];

  /** The base `call`/`json` are private, so duplicateChildren keeps its own copy of the link config. */
  private readonly link: { base: string; secret: string };
  private actingUserId: string | null = null;
  private viewerToken: string | null = null;
  private jobProof?: string;

  async forJob(token: unknown): Promise<this> {
    if (this.actingUserId || this.jobProof) throw new Error('acting_context_conflict');
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error('invalid_service_token');
    const offer = (await this.getProtocol()).security;
    const capabilities = offer?.capabilities;
    if (offer?.version !== 1 || !Array.isArray(capabilities)
        || !capabilities.every(name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name))
        || new Set(capabilities).size !== capabilities.length
        || !capabilities.includes('scoped-service-identity')) {
      throw new Error('security_requirements_unmet');
    }
    if (this.actingUserId || this.jobProof) throw new Error('acting_context_conflict');
    this.jobProof = token;
    return this;
  }

  private sendCms = (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (this.jobProof && /^\/__cms\/pages(?:\/|$)/.test(path) && path !== '/__cms/pages/lookup') {
      if (headers.has('x-acting-user-token') || headers.has('x-acting-user-id')) throw new Error('acting_context_conflict');
      headers.set('x-cms-service-token', this.jobProof);
    }
    return signedCmsFetch(this.link.secret, input, { ...init, headers, redirect: 'manual' });
  };

  /** `SIGN_KEY` signs what guests get: links and printed codes. */
  constructor(private readonly env: CmsClientEnv & { SIGN_KEY?: string }) {
    super({
      cmsUrl: env.CMS_URL,
      pluginSecret: env.PLUGIN_SECRET,
      pluginId: PLUGIN_ID,
      // The wrapper adds x-acting-user-id (when set) to every base-client
      // call, so the host can charge credit costs to the signed-in admin.
      fetcher: (input, init) => this.sendCms(input, this.actingRequestInit(init)),
    });
    this.link = { base: (env.CMS_URL ?? '').replace(/\/+$/, ''), secret: env.PLUGIN_SECRET ?? '' };
    return withCredits(this);
  }

  /** The check-in code to print for a guest, or for the plus guest at this index. */
  async checkinCode(listId: number, guest: Pick<CmsPage, 'id' | 'uuid'>, plusGuestIndex?: number): Promise<string> {
    const uuid = isUuid(guest.uuid) ? guest.uuid : await this.refOf(guest.id);
    const signKey = this.env.SIGN_KEY || this.env.PLUGIN_SECRET;
    return signKey && isUuid(uuid) && await this.takesUuids()
      ? guestCheckinCode(signKey, uuid, plusGuestIndex)
      : compactCheckinCode(listId, guest.id, plusGuestIndex);
  }

  /**
   * Attributes subsequent CMS calls to the signed-in admin (from the
   * `x-cms-user` summary the host forwards), so host-side credit costs are
   * charged to them. Flows with no user (public RSVP, kiosk) stay unset and
   * uncharged.
   */
  actAs(userId: string | number | null | undefined, token: string | null = null): this {
    if (this.jobProof) throw new Error('acting_context_conflict');
    this.actingUserId = userId === null || userId === undefined || userId === '' ? null : String(userId);
    // The host's signed proof of that user. The CMS lets a search match fields
    // labelled as PII only when it names someone who may see them.
    this.viewerToken = this.actingUserId === null ? null : token;
    return withCredits(this);
  }

  get creditActorId(): string | null {
    return this.actingUserId;
  }

  get creditActorToken(): string | null {
    return this.viewerToken;
  }

  get hasActingUser(): boolean {
    return this.actingUserId !== null;
  }

  /**
   * Every page matching the query. The host clamps `/__cms/pages` to 500 rows
   * per call no matter what `limit` asks, so a plain `list()` silently
   * truncates collections past 500 (large guest lists) — this pages by offset
   * until the set is exhausted. Costs one extra subrequest per page.
   *
   * Serializing 500 fat rows (guests carry response logs and check-ins) can
   * blow the host's per-request CPU budget on big lists (Cloudflare 1102,
   * surfaced as a 503) — on a transient host failure the page size halves
   * (500 → 250 → … → 50) and the same offset retries, trading more calls for
   * lighter ones. Only a failure at the 50-row floor propagates. Follow-up
   * pages send `count=0` so the host skips re-counting the filtered set.
   */
  async listAll(
    pageType: string,
    opts: { parentId?: number; pointer?: CmsListPointer; q?: string; fields?: string[] } = {},
  ): Promise<CmsPage[]> {
    const pages: CmsPage[] = [];
    let pageSize = 500;
    let total: number | null = null; // fetched with the first page only
    for (;;) {
      let chunk: CmsPage[];
      try {
        const result = await this.listPage(pageType, opts, pageSize, pages.length, total === null);
        if (total === null) total = result.total;
        chunk = result.pages;
      } catch (error) {
        const transient = error instanceof CmsApiError && [429, 500, 502, 503, 504].includes(error.status);
        if (!transient || pageSize <= 50) throw error;
        pageSize = Math.max(50, Math.floor(pageSize / 2));
        continue;
      }
      pages.push(...chunk);
      if (!chunk.length || chunk.length < pageSize || (total >= 0 && pages.length >= total)) return pages;
    }
  }

  /**
   * Ids of every page matching the query. Same pagination/backoff as listAll
   * but projected to `fields=id`, so the host never reads or JSON-serializes
   * lect — use this wherever only ids are needed (bulk deletes, membership
   * checks), where a full listAll of fat guest rows costs real host CPU.
   */
  async listAllIds(pageType: string, opts: { parentId?: number; pointer?: CmsListPointer; q?: string } = {}): Promise<number[]> {
    const pages = await this.listAll(pageType, { ...opts, fields: ['id'] });
    return pages.map((page) => page.id);
  }

  /** One bounded id-only page for resumable jobs that rediscover remaining work. */
  async listIdsPage(
    pageType: string,
    opts: { parentId?: number; pointer?: CmsListPointer; q?: string } = {},
    limit = 100,
  ): Promise<{ ids: number[]; total: number; more: boolean }> {
    const result = await this.listPage(pageType, { ...opts, fields: ['id'] }, limit, 0, true);
    return { ids: result.pages.map((page) => page.id), total: result.total, more: result.pages.length < result.total };
  }

  /** One page-list response annotated with its current CMS publish state. */
  async listWithLiveStatus(
    pageType: string,
    opts: { parentId?: number; pointer?: CmsListPointer; q?: string } = {},
    limit = 500,
  ): Promise<{ pages: CmsPage[]; total: number }> {
    return this.listPage(pageType, { ...opts, includeLiveStatus: true }, limit, 0, true);
  }

  /** One page annotated with its current CMS publish state. */
  async getWithLiveStatus(id: number): Promise<CmsPage> {
    const path = `/pages/${id}?include_live_status=1`;
    const response = await this.sendCms(`${this.link.base}/__cms${path}`, { redirect: 'manual', headers: this.linkHeaders() });
    if (!response.ok) {
      const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
      throw new CmsApiError(response.status, code, 'GET', path);
    }
    return (await response.json() as { page: CmsPage }).page;
  }

  /**
   * One raw GET /__cms/pages call. Exists because the SDK's `list()` cannot
   * send `count=0` (skip the host's COUNT(*) — itself a scan of the filtered
   * set) on follow-up pages; mirrors its parameter encoding.
   */
  private async listPage(
    pageType: string,
    opts: { parentId?: number; pointer?: CmsListPointer; q?: string; fields?: string[]; includeLiveStatus?: boolean },
    limit: number,
    offset: number,
    wantCount: boolean,
  ): Promise<{ pages: CmsPage[]; total: number }> {
    const params = new URLSearchParams({ page_type: pageType });
    if (opts.parentId != null) params.set('parent_id', String(opts.parentId));
    if (opts.pointer) {
      params.set('pointer_key', opts.pointer.key);
      if ('values' in opts.pointer) params.set('pointer_values', opts.pointer.values.map(String).join(','));
      else params.set('pointer_value', String(opts.pointer.value));
    }
    if (opts.q) params.set('q', opts.q);
    if (opts.includeLiveStatus) params.set('include_live_status', '1');
    // Column projection: returned pages carry ONLY these fields (the host
    // whitelists the names). `fields: ['id']` skips reading/serializing lect
    // entirely — the dominant cost of listing fat guest rows.
    if (opts.fields?.length) params.set('fields', opts.fields.join(','));
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    if (!wantCount) params.set('count', '0');

    const path = `/pages?${params}`;
    const response = await this.sendCms(`${this.link.base}/__cms${path}`, { redirect: 'manual', headers: this.linkHeaders() });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let code = 'error';
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          code = typeof parsed.error === 'string' && parsed.error ? parsed.error : 'error';
        } catch {
          code = text.replace(/\s+/g, ' ').trim().slice(0, 160) || 'error';
        }
      }
      throw new CmsApiError(response.status, code, 'GET', path);
    }
    return response.json();
  }

  private actingRequestInit(init?: RequestInit): RequestInit {
    // Every call carries the plugin secret, so a redirect is never followed.
    if (!this.actingUserId) return { ...init, redirect: 'manual' };
    const headers = new Headers(init?.headers);
    headers.set('x-acting-user-id', this.actingUserId);
    if (this.viewerToken) headers.set('x-acting-user-token', this.viewerToken);
    // Plain object (not a Headers instance) so callers and tests that inspect
    // init.headers by key keep working.
    return { ...init, redirect: 'manual', headers: Object.fromEntries(headers.entries()) };
  }

  /** Auth + attribution headers for this class's own raw /__cms fetches. */
  private linkHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'x-plugin-id': PLUGIN_ID,
      ...(this.actingUserId ? { 'x-acting-user-id': this.actingUserId } : {}),
      ...(this.viewerToken ? { 'x-acting-user-token': this.viewerToken } : {}),
      ...extra,
    };
  }

  /**
   * This plugin's declared limits with effective values and current usage
   * (CMS `GET /__cms/limits`). Pass `pointerValue` to get per_pointer usage
   * (e.g. a guest list id for max_guests_per_list) or `pageId` for per_parent
   * usage. Read-only UX helper — the host enforces regardless.
   */
  async limits(opts: { pointerValue?: string | number; pageId?: number } = {}): Promise<CmsLimit[]> {
    const params = new URLSearchParams();
    if (opts.pointerValue !== undefined) params.set('pointer_value', String(opts.pointerValue));
    if (opts.pageId !== undefined) params.set('parent_id', String(opts.pageId));
    const query = params.size ? `?${params}` : '';
    const response = await this.sendCms(`${this.link.base}/__cms/limits${query}`, {
      redirect: 'manual',
      headers: this.linkHeaders(),
    });
    if (!response.ok) {
      const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
      throw new CmsApiError(response.status, code, 'GET', '/limits');
    }
    const result = await response.json() as { limits: CmsLimit[] };
    return result.limits;
  }

  /**
   * Asks the host to pull live-only submission rows (published DB → draft
   * pages) NOW instead of waiting for its cron tick (CMS
   * `POST /__cms/ingest/submissions`). Idempotent and bounded per call; each
   * created page fires this plugin's `submission` hook.
   */
  async ingestSubmissions(): Promise<{ scanned: number; created: number; more: boolean }> {
    const response = await this.sendCms(`${this.link.base}/__cms/ingest/submissions`, {
      method: 'POST',
      redirect: 'manual',
      headers: this.linkHeaders(),
    });
    if (!response.ok) {
      const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
      throw new CmsApiError(response.status, code, 'POST', '/ingest/submissions');
    }
    return await response.json() as { scanned: number; created: number; more: boolean };
  }

  /** Publishes draft pages through the CMS's scoped Plugin API. The host
   * resolves every id from its own draft DB, enforces this plugin's write
   * scope, applies publish projection, and refuses submission mirrors. */
  async publishMany(ids: number[]): Promise<void> {
    const unique = Array.from(new Set(ids));
    for (let index = 0; index < unique.length; index += 100) {
      const chunk = unique.slice(index, index + 100);
      if (!chunk.length) continue;
      const path = '/pages/publish';
      const response = await this.sendCms(`${this.link.base}/__cms${path}`, {
        method: 'POST',
        redirect: 'manual',
        headers: this.linkHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ ids: chunk }),
      });
      if (!response.ok) {
        const code = await response.text()
          .then((text) => {
            try { return (JSON.parse(text) as { error?: string }).error || 'error'; } catch { return text.trim().slice(0, 160) || 'error'; }
          })
          .catch(() => 'error');
        throw new CmsApiError(response.status, code, 'POST', path);
      }
      const result = await response.json() as {
        published: number[];
        errors: Array<{ index: number; id?: number; error: string; failed_targets?: string[] }>;
      };
      if (result.errors.length) {
        const first = result.errors[0];
        const failedTargets = first.failed_targets?.length ? `:${first.failed_targets.join(',')}` : '';
        throw new CmsApiError(409, `${first.error}${failedTargets}`, 'POST', `${path}[${first.index}]`);
      }
      if (result.published.length !== chunk.length) {
        throw new CmsApiError(409, 'incomplete_publish', 'POST', path);
      }
    }
  }

  /** Bulk partial-lect update through CMS `PATCH /__cms/pages/batch`. The host
   * merges every patch, versions every page, and commits the chunk atomically. */
  async batchUpdate(inputs: CmsBatchUpdateInput[]): Promise<CmsPage[]> {
    if (!inputs.length) return [];
    const response = await this.sendCms(`${this.link.base}/__cms/pages/batch`, {
      method: 'PATCH',
      redirect: 'manual',
      headers: this.linkHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        pages: inputs.map((input) => ({
          id: input.id,
          lect: input.lect,
          version_action: input.versionAction,
        })),
      }),
    });
    if (!response.ok) {
      const code = await response.text()
        .then((text) => {
          try { return (JSON.parse(text) as { error?: string }).error || 'error'; } catch { return text.trim().slice(0, 160) || 'error'; }
        })
        .catch(() => 'error');
      throw new CmsApiError(response.status, code, 'PATCH', '/pages/batch');
    }
    const result = await response.json() as {
      updated: CmsPage[];
      errors: Array<{ index: number; error: string }>;
    };
    if (result.errors.length) {
      const first = result.errors[0];
      throw new CmsApiError(400, first.error, 'PATCH', `/pages/batch[${first.index}]`);
    }
    return result.updated;
  }

  /**
   * Server-side bulk clone of a parent's children (CMS `POST /pages/duplicate`).
   * Pushes the copy work to the CMS Worker — no page data streams out and back —
   * and follows the host's `next_cursor` until done, so an arbitrarily large
   * guest list duplicates across several bounded requests instead of one that
   * would exhaust the subrequest budget / time out. Returns the total cloned.
   */
  async duplicateChildren(input: DuplicateChildrenInput): Promise<number> {
    let cursor: string | number | undefined;
    let total = 0;
    // Bounded loop: the host caps each call, so iterations ≈ children / 1000.
    for (;;) {
      const response = await this.sendCms(`${this.link.base}/__cms/pages/duplicate`, {
        method: 'POST',
        redirect: 'manual',
        headers: this.linkHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          ...selectorFields(input.source, 'source_'),
          source_page_type: input.sourcePageType,
          target_page_id: input.targetPageId,
          lect: input.lect ?? {},
          drop_lect: input.dropLect ?? [],
          cursor,
        }),
      });
      if (!response.ok) {
        const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
        throw new CmsApiError(response.status, code, 'POST', '/pages/duplicate');
      }
      const result = await response.json() as { count: number; next_cursor: string | number | null; done: boolean };
      total += result.count;
      if (result.done) break;
      if (result.next_cursor == null || result.next_cursor === cursor) {
        throw new CmsApiError(502, 'invalid_cursor', 'POST', '/pages/duplicate');
      }
      cursor = result.next_cursor;
    }
    return total;
  }

  /**
   * Server-side bulk soft-delete of a related collection (CMS `POST
   * /pages/delete-children`). Trashes the work in the CMS Worker — no child ids stream
   * back to the plugin — and repeats while the host reports more remain, so a
   * list with thousands of guests is torn down across bounded requests instead
   * of one that times out. Returns the total trashed.
   */
  async deleteChildren(selector: CollectionSelector, pageType: string): Promise<number> {
    let total = 0;
    // Trashed rows leave draft_pages, so each call drains the next slice; loop
    // until the host reports it is done.
    for (;;) {
      const response = await this.sendCms(`${this.link.base}/__cms/pages/delete-children`, {
        method: 'POST',
        redirect: 'manual',
        headers: this.linkHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ ...selectorFields(selector, ''), page_type: pageType }),
      });
      if (!response.ok) {
        const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
        throw new CmsApiError(response.status, code, 'POST', '/pages/delete-children');
      }
      const result = await response.json() as { trashed: number; done: boolean };
      total += result.trashed;
      // Guard against a non-progressing response (nothing trashed yet not done).
      if (result.done || result.trashed === 0) break;
    }
    return total;
  }

  /**
   * Performs at most `maxRequests` slices of the server-side children delete.
   * The selector is stable and trashed rows leave the source collection, so a
   * later Worker invocation can call this again to resume without a cursor.
   */
  async deleteChildrenPass(
    selector: CollectionSelector,
    pageType: string,
    maxRequests: number,
  ): Promise<{ trashed: number; done: boolean; requests: number }> {
    let trashed = 0;
    let requests = 0;
    while (requests < maxRequests) {
      const response = await this.sendCms(`${this.link.base}/__cms/pages/delete-children`, {
        method: 'POST',
        redirect: 'manual',
        headers: this.linkHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ ...selectorFields(selector, ''), page_type: pageType }),
      });
      if (!response.ok) {
        const code = await response.text().then((text) => text.trim().slice(0, 160) || 'error').catch(() => 'error');
        throw new CmsApiError(response.status, code, 'POST', '/pages/delete-children');
      }
      const result = await response.json() as { trashed: number; done: boolean };
      requests += 1;
      trashed += result.trashed;
      if (result.done) return { trashed, done: true, requests };
      // Do not burn the rest of an invocation on a host operation that cannot
      // currently make progress. The progress page will require a manual retry.
      if (result.trashed === 0) return { trashed, done: false, requests };
    }
    return { trashed, done: false, requests };
  }
}

export async function chargeCreditAction(
  cms: CmsClient,
  key: string,
  quantity = 1,
  opts: { entityType?: string; entityId?: string | number; note?: string; chargeId?: string } = {},
): Promise<void> {
  if (!cms.hasActingUser || quantity <= 0) return;
  try {
    // Older installed credit decorators omit the required receipt id.
    await cms.request('POST', '/credits/charge', {
      body: { key, quantity, entity_type: opts.entityType, entity_id: opts.entityId, note: opts.note, charge_id: opts.chargeId ?? crypto.randomUUID() },
    });
  } catch (error) {
    if (error instanceof CmsApiError && (error.status === 402 || (opts.chargeId && error.status === 409))) throw error;
    console.error(`[events-suite] ${key} charge failed (non-blocking)`, error);
  }
}

/**
 * Lists the pages of a type that belong to an event. `edm` and `mail_list` pages
 * group under their event by `lect._pointers.event`, not by parent page. The
 * pointer is filtered host-side (expression-indexed since migration 0011), so
 * this no longer fetches every page of the type to filter here — which also
 * silently capped the old version at the host's 500-row clamp.
 */
export async function listByEvent(
  cms: CmsClient,
  pageType: string,
  eventId: number,
): Promise<CmsPage[]> {
  return cms.listAll(pageType, { pointer: { key: 'event', value: eventId } });
}

/**
 * Pseudonymous slug for a new guest page. Without an explicit slug the host
 * derives one from the page NAME — for guests that puts the person's real
 * name in a public identifier (guest pages are auto-published, and slugs
 * surface in URLs, sitemaps, and the published DB even where rendering is
 * blocked). Every guest create must pass this instead.
 */
export function guestSlug(): string {
  return `g-${crypto.randomUUID()}`;
}

/**
 * Real check-in entries for a guest. The host seeds every blueprint block,
 * including `checkin`, with one empty row when a page is created. A row counts
 * only once it carries an actual status or date.
 */
export function checkins(lect: Record<string, unknown>): Array<Record<string, unknown>> {
  return items(lect, 'checkin').filter(
    (entry) => String(entry.status ?? '').trim() !== '' || String(entry.date ?? '').trim() !== '',
  );
}

export interface GuestAttendance {
  mainCheckedIn: boolean;
  plusCheckedIn: number;
  totalCheckedIn: number;
}

/**
 * Counts the currently active attendee check-ins without treating session
 * attendance as event admission. Both the current check-in plugin messages and
 * the legacy guest_id/guest_name entries are supported.
 */
export function guestAttendance(lect: Record<string, unknown>): GuestAttendance {
  let mainCount = 0;
  let anonymousPlusCount = 0;
  const plusKeys = new Set<string>();

  for (const entry of checkins(lect)) {
    const message = String(entry.message ?? '').trim();
    const status = String(entry.status ?? '').trim();
    if (/^session\s+\S+/i.test(message)) continue;

    const undo = /undo|undid/i.test(`${status} ${message}`);
    const plusMessage = message.match(/^plus guest\s+(\d+)(?:\s+\("(.*)"\))?/i);
    const guestId = String(entry.guest_id ?? '').trim();
    const guestName = String(entry.guest_name ?? plusMessage?.[2] ?? '').trim();
    const isPlus = Boolean(guestId || guestName || plusMessage || /plus guest/i.test(message));

    if (!isPlus) {
      mainCount = Math.max(0, mainCount + (undo ? -1 : 1));
      continue;
    }

    const key = guestId
      ? `id:${guestId}`
      : plusMessage?.[1]
        ? `index:${plusMessage[1]}`
        : guestName
          ? `name:${guestName.toLocaleLowerCase()}`
          : '';
    if (key) {
      if (undo) plusKeys.delete(key);
      else plusKeys.add(key);
    } else {
      anonymousPlusCount = Math.max(0, anonymousPlusCount + (undo ? -1 : 1));
    }
  }

  const plusCheckedIn = plusKeys.size + anonymousPlusCount;
  const mainCheckedIn = mainCount > 0;
  return { mainCheckedIn, plusCheckedIn, totalCheckedIn: (mainCheckedIn ? 1 : 0) + plusCheckedIn };
}

export function emptyGuestListSummary(): GuestListSummary {
  return {
    guest_count: 0,
    guest_total: 0,
    onhold_count: 0,
    to_be_invited_count: 0,
    invited_count: 0,
    confirmed_count: 0,
    declined_count: 0,
    unconfirmed_count: 0,
    checked_in_count: 0,
    checked_in_total: 0,
  };
}

/**
 * Tallies a list's guest pages into the dashboard summary. A guest's headcount
 * is themselves plus any `plus_guests`; any unknown status counts as "to be
 * invited", mirroring the legacy event dashboard tallies.
 */
export function computeGuestListSummary(guests: CmsPage[]): GuestListSummary {
  const summary = emptyGuestListSummary();
  for (const guest of guests) {
    const headcount = plusGuestDetails(guest.lect).length + 1;
    const status = (attr(guest.lect, 'status') || 'to be invited').trim().toLowerCase();
    const attendance = guestAttendance(guest.lect);

    summary.guest_count += 1;
    summary.guest_total += headcount;
    if (status === 'onhold') summary.onhold_count += 1;
    else if (status === 'invited') summary.invited_count += 1;
    else if (status === 'confirmed') summary.confirmed_count += 1;
    else if (status === 'declined' || status === 'decline') summary.declined_count += 1;
    else if (status === 'unconfirmed') summary.unconfirmed_count += 1;
    else summary.to_be_invited_count += 1;

    if (attendance.totalCheckedIn > 0) {
      summary.checked_in_count += 1;
      summary.checked_in_total += attendance.totalCheckedIn;
    }
  }
  return summary;
}
