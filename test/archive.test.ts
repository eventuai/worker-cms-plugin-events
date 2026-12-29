// ============================================================
// Event archive — preview classification and the resumable apply
// (merge guests into contacts, trash submissions, mark archived).
//
// Drives the plugin Worker directly with a STATEFUL fetch stub standing in
// for the host Plugin API: PUT shallow-merges lect and DELETE removes rows,
// so a second apply run sees the stamps the first one wrote.
// ============================================================

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { renderView } from '../src/templates/liquid';

interface PluginEnv {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  VIEWS: Fetcher;
}

const plugin = worker as {
  fetch(request: Request, env: PluginEnv, ctx?: ExecutionContext): Promise<Response>;
};

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8'));
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  } as Fetcher;
}

async function renderedText(response: Response): Promise<string> {
  if (response.headers.get('x-cms-client-view') !== '1') return response.text();
  const viewPath = response.headers.get('x-cms-view-path');
  if (!viewPath) throw new Error('Missing x-cms-view-path');
  const data = await response.clone().json() as Record<string, unknown>;
  return renderView(views(), viewPath, data);
}

function env(): PluginEnv {
  return { VIEWS: views(), CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' };
}

function request(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set('x-plugin-secret', 'shared-secret');
  headers.set('x-cms-user', JSON.stringify({ id: '42', email: 'admin@example.com', name: 'admin', role: 'admin', permissions: [], pii_reveal: true }));
  return new Request(`https://events.test${path}`, { ...init, headers });
}

interface FakePage {
  id: number;
  uuid?: string;
  page_type: string;
  name?: string;
  slug?: string;
  page_id?: number | null;
  start?: string | null;
  created_at?: string;
  lect?: Record<string, unknown>;
}

interface RecordedCall {
  method: string;
  path: string;
  search: Record<string, string>;
  body?: Record<string, unknown>;
}

/**
 * Stateful in-memory Plugin API. GET /pages honours page_type / page_id /
 * pointer filters (limit/offset ignored — collections stay under one page);
 * POST /pages appends, PUT /pages/:id shallow-merges lect, DELETE (single and
 * /pages/batch) removes rows. Records every call.
 */
function stubCms(pages: FakePage[], options: { forbidContactBatch?: boolean } = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  let nextId = 9000;
  let rows = pages.map((page) => ({
    uuid: `uuid-${page.id}`,
    name: `Page ${page.id}`,
    slug: `page-${page.id}`,
    page_id: null as number | null,
    start: null as string | null,
    created_at: '2026-07-07 00:00:00',
    lect: {} as Record<string, unknown>,
    ...page,
  }));

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const call: RecordedCall = {
      method,
      path: url.pathname,
      search: Object.fromEntries(url.searchParams.entries()),
      body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined,
    };
    calls.push(call);

    if (url.pathname === '/__cms/credits/charge' && method === 'POST') {
      return Response.json({ ok: true, charged: 0 });
    }
    if (url.pathname === '/__cms/pages/delete-batch' && method === 'POST') {
      const ids = new Set(((call.body?.ids ?? []) as number[]).map(Number));
      rows = rows.filter((row) => !ids.has(row.id));
      return Response.json({ removed: ids.size });
    }
    if (url.pathname === '/__cms/pages/batch' && method === 'POST') {
      if (options.forbidContactBatch) {
        return Response.json({ created: [], errors: [{ index: 0, error: 'forbidden_page_type' }] });
      }
      const created = ((call.body?.pages ?? []) as Array<Record<string, unknown>>).map((body) => {
        nextId += 1;
        const page = {
          uuid: `uuid-${nextId}`,
          name: String(body.name ?? `Page ${nextId}`),
          slug: `page-${nextId}`,
          page_id: (body.page_id as number | null) ?? null,
          start: null,
          created_at: '2026-07-07 00:00:00',
          ...body,
          lect: (body.lect ?? {}) as Record<string, unknown>,
          id: nextId,
        } as typeof rows[number];
        rows.push(page);
        return page;
      });
      return Response.json({ created, errors: [] });
    }
    if (url.pathname === '/__cms/pages/batch' && method === 'PATCH') {
      const updated = ((call.body?.pages ?? []) as Array<Record<string, unknown>>).flatMap((body) => {
        const page = rows.find((row) => row.id === Number(body.id));
        if (!page) return [];
        page.lect = { ...page.lect, ...((body.lect ?? {}) as Record<string, unknown>) };
        return [page];
      });
      return Response.json({ updated, errors: [], count: updated.length });
    }
    const idMatch = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
    if (idMatch) {
      const page = rows.find((row) => row.id === Number(idMatch[1]));
      if (!page) return Response.json({ error: 'not_found' }, { status: 404 });
      if (method === 'DELETE') {
        rows = rows.filter((row) => row.id !== page.id);
        return Response.json({ ok: true, id: page.id });
      }
      if (method === 'PUT') {
        page.lect = { ...page.lect, ...((call.body?.lect ?? {}) as Record<string, unknown>) };
        if (typeof call.body?.name === 'string') page.name = call.body.name;
        return Response.json({ page });
      }
      return Response.json({ page });
    }
    if (url.pathname === '/__cms/pages' && method === 'GET') {
      let matched = rows.filter((row) => row.page_type === url.searchParams.get('page_type'));
      const parent = url.searchParams.get('parent_id');
      if (parent) matched = matched.filter((row) => String(row.page_id) === parent);
      const pointerKey = url.searchParams.get('pointer_key');
      if (pointerKey) {
        const values = new Set([
          url.searchParams.get('pointer_value') ?? '',
          ...(url.searchParams.get('pointer_values') ?? '').split(','),
        ].filter(Boolean));
        matched = matched.filter((row) => {
          const pointers = (row.lect as { _pointers?: Record<string, string> })._pointers ?? {};
          return values.has(pointers[pointerKey]);
        });
      }
      return Response.json({ pages: matched, total: matched.length });
    }
    if (url.pathname === '/__cms/pages' && method === 'POST') {
      nextId += 1;
      const created = {
        uuid: `uuid-${nextId}`,
        name: String(call.body?.name ?? `Page ${nextId}`),
        slug: `page-${nextId}`,
        page_id: (call.body?.page_id as number | null) ?? null,
        start: null,
        created_at: '2026-07-07 00:00:00',
        ...call.body,
        lect: (call.body?.lect ?? {}) as Record<string, unknown>,
        id: nextId,
      } as typeof rows[number];
      rows.push(created);
      return Response.json({ page: created });
    }
    return new Response('not found', { status: 404 });
  }));

  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Event with two lists, five guests covering every category, and submissions. */
function fixture(): FakePage[] {
  return [
    { id: 100, page_type: 'event', name: 'Gala', start: '2026-05-01T18:00', lect: {} },
    { id: 200, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '100' } } },
    { id: 201, page_type: 'mail_list', name: 'Staff', lect: { _pointers: { event: '100' } } },

    // Contacts: 300 linked from guest 1; 301 shares guest 2's email; 302 shares guest 3's name.
    { id: 300, page_type: 'contact', name: 'Ada Lovelace', lect: { first_name: { en: 'Ada' }, last_name: { en: 'Lovelace' }, email: [{ type: 'other', email: 'ada@x.com' }] } },
    { id: 301, page_type: 'contact', name: 'Grace Hopper', lect: { first_name: { en: 'Grace' }, last_name: { en: 'Hopper' }, email: [{ type: 'other', email: 'grace@x.com' }] } },
    { id: 302, page_type: 'contact', name: 'Alan Turing', lect: { first_name: { en: 'Alan' }, last_name: { en: 'Turing' } } },

    // Guest 1 — linked via the contact pointer (duplicated contact).
    {
      id: 1, page_type: 'guest', name: 'Ada Lovelace',
      lect: {
        name: { en: 'Ada' }, last_name: { en: 'Lovelace' }, email: 'ada@x.com', status: 'confirmed', plus_guests: '1',
        _pointers: { mail_list: '200', event: '100', contact: '300' },
        checkin: [{ status: 'checked-in', date: '2026-05-01' }],
        response: [{ status: 'confirmed', date: '2026-04-01' }],
      },
    },
    // Guest 2 — no pointer, email matches contact 301 (likely duplicate).
    { id: 2, page_type: 'guest', name: 'Grace Hopper', lect: { name: { en: 'Grace' }, last_name: { en: 'Hopper' }, email: 'grace@x.com', status: 'declined', _pointers: { mail_list: '200', event: '100' } } },
    // Guest 3 — no email, exact name matches contact 302 (likely duplicate).
    { id: 3, page_type: 'guest', name: 'Alan Turing', lect: { name: { en: 'Alan' }, last_name: { en: 'Turing' }, status: 'invited', _pointers: { mail_list: '200', event: '100' } } },
    // Guest 4 — nobody in the contact database (new contact).
    { id: 4, page_type: 'guest', name: 'New Person', lect: { name: { en: 'New' }, last_name: { en: 'Person' }, zh_hant_name: '新繁', zh_hans_name: '新简', email: 'new@x.com', organization: 'Acme', job_title: 'CTO', status: 'confirmed', _pointers: { mail_list: '200', event: '100' } } },
    // Guest 5 — same email as guest 2, on the other list (duplicated guest).
    { id: 5, page_type: 'guest', name: 'Grace Hopper', lect: { name: { en: 'Grace' }, last_name: { en: 'Hopper' }, email: 'grace@x.com', status: 'confirmed', _pointers: { mail_list: '201', event: '100' } } },

    // Ingested submissions: 501/601 belong to event 100; 502/602 to another event.
    { id: 501, page_type: 'rsvp_response', page_id: 1, lect: { event_id: '100', applied_at: '2026-05-01' } },
    { id: 502, page_type: 'rsvp_response', page_id: 77, lect: { event_id: '999' } },
    { id: 601, page_type: 'rsvp_registration', page_id: 100, lect: { event_id: '100', email: 'reg@x.com' } },
    { id: 602, page_type: 'rsvp_registration', page_id: 999, lect: { event_id: '999' } },
  ];
}

function lectOf(call: RecordedCall | undefined): Record<string, unknown> {
  return (call?.body?.lect ?? {}) as Record<string, unknown>;
}

describe('archive preview', () => {
  it('loads all guest lists through one multi-pointer guest query', async () => {
    const calls = stubCms(fixture());

    await plugin.fetch(request('/__plugin/admin/events/100/archive'), env());

    const guestReads = calls.filter(
      (call) => call.method === 'GET' && call.path === '/__cms/pages' && call.search.page_type === 'guest',
    );
    expect(guestReads).toHaveLength(1);
    expect(guestReads[0].search.pointer_key).toBe('mail_list');
    expect(guestReads[0].search.pointer_values).toBe('200,201');
  });

  it('classifies guests into duplicated / linked / likely / new', async () => {
    stubCms(fixture());
    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive'), env());
    expect(response.status).toBe(200);
    const text = await renderedText(response);

    expect(text).toContain('Duplicated guests');
    expect(text).toContain('Duplicated contacts (contact ID matched)');
    expect(text).toContain('Likely duplicated contacts');
    expect(text).toContain('New contacts');
    expect(text).toContain('data-privacy-table');
    expect(text).toContain('data-private-field="name"');
    expect(text).toContain('data-private-field="email"');
    expect(text).toContain('data-private-field="contact"');

    // Guest 5 duplicates guest 2 (same email, other list).
    expect(text).toContain('same person as Grace Hopper (VIP)');
    // Guest 2 matched contact 301 by email; guest 3 matched contact 302 by name.
    expect(text).toContain('contact #301 shares this email');
    expect(text).toContain('contact #302 has the same name');
    // Guest 4 has no match.
    expect(text).toContain('a new contact will be created');
    // Guest 1 is linked to contact 300.
    expect(text).toContain('contact #300');
  });

  it('keeps duplicated guests visible after every guest has been merged', async () => {
    const pages = fixture();
    const contactByGuest = new Map<number, string>([
      [1, '300'],
      [2, '301'],
      [3, '302'],
      [4, '9001'],
      [5, '301'],
    ]);
    for (const page of pages) {
      const lect = page.lect ?? (page.lect = {});
      if (page.page_type === 'event' && page.id === 100) lect.archived = 'yes';
      const contactId = contactByGuest.get(page.id);
      if (page.page_type === 'guest' && contactId) {
        lect.contact_merged_at = '2026-05-02T00:00:00.000Z';
        lect._pointers = {
          ...((lect._pointers ?? {}) as Record<string, unknown>),
          contact: contactId,
        };
      }
    }
    stubCms(pages);

    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive'), env());
    expect(response.status).toBe(200);
    const text = await renderedText(response);

    expect(text).toMatch(/>1<\/b><span[^>]*>Duplicated guests<\/span>/);
    expect(text).toMatch(/>5<\/b><span[^>]*>Already merged<\/span>/);
    expect(text).toContain('same person as Grace Hopper (VIP)');
  });

  it('makes no writes', async () => {
    const calls = stubCms(fixture());
    await plugin.fetch(request('/__plugin/admin/events/100/archive'), env());
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });
});

describe('archive apply', () => {
  it('reuses the route event read inside the archive pass', async () => {
    const calls = stubCms(fixture());

    await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());

    expect(calls.filter((call) => call.method === 'GET' && call.path === '/__cms/pages/100')).toHaveLength(1);
  });

  it('explains how to approve contact writes when batch creation is forbidden', async () => {
    stubCms(fixture(), { forbidContactBatch: true });

    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('not approved to write contact pages');
    expect(html).toContain('Plugins → events → Page types');
  });

  it('creates multiple unmatched contacts in one host batch', async () => {
    const pages = fixture();
    pages.push({
      id: 6,
      page_type: 'guest',
      name: 'Second New Person',
      lect: { name: { en: 'Second' }, last_name: { en: 'New Person' }, email: 'second@x.com', _pointers: { mail_list: '201', event: '100' } },
    });
    const calls = stubCms(pages);

    await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());

    const batches = calls.filter((call) => call.method === 'POST' && call.path === '/__cms/pages/batch');
    expect(batches).toHaveLength(1);
    expect(((batches[0].body?.pages ?? []) as Array<Record<string, unknown>>).map((page) => page.name)).toEqual([
      'New Person',
      'Second New Person',
    ]);
    expect(calls.filter((call) => call.method === 'POST' && call.path === '/__cms/pages')).toEqual([]);
  });

  it('creates one new contact with all duplicate guest histories inline', async () => {
    const calls = stubCms(fixture().filter((page) => page.id !== 301));

    await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());

    const createBatch = calls.find((call) => call.method === 'POST' && call.path === '/__cms/pages/batch');
    const creates = (createBatch?.body?.pages ?? []) as Array<Record<string, unknown>>;
    const grace = creates.find((page) => page.name === 'Grace Hopper');
    const history = ((grace?.lect as Record<string, unknown>)?.event_history ?? []) as Array<Record<string, unknown>>;
    expect(history.map((entry) => entry._ref)).toEqual(['uuid-2', 'uuid-5']);

    // Both guest links and all existing-contact histories share one generic
    // batch update; the newly created Grace contact needs no follow-up update.
    const updateBatches = calls.filter((call) => call.method === 'PATCH' && call.path === '/__cms/pages/batch');
    expect(updateBatches).toHaveLength(1);
    const updates = (updateBatches[0].body?.pages ?? []) as Array<Record<string, unknown>>;
    expect(updates.filter((update) => update.id === 9001)).toEqual([]);
  });

  it('merges guests into contacts, trashes submissions and archives the event', async () => {
    const calls = stubCms(fixture());
    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('/admin/plugins/events/events?archived=1');

    // One new contact created — for guest 4, with the history entry inline.
    const createBatch = calls.find((call) => call.method === 'POST' && call.path === '/__cms/pages/batch');
    const creates = (createBatch?.body?.pages ?? []) as Array<Record<string, unknown>>;
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ page_type: 'contact', name: 'New Person' });
    const createdLect = (creates[0].lect ?? {}) as Record<string, unknown>;
    expect(createdLect.source).toBe('events-archive');
    expect(createdLect.first_name).toEqual({ mis: 'New', 'zh-hant': '新繁', 'zh-hans': '新简' });
    expect(createdLect.last_name).toEqual({ mis: 'Person' });
    expect(createdLect.full_name).toEqual({ mis: 'New Person' });
    expect(createdLect.email).toEqual([{ type: 'other', email: 'new@x.com' }]);
    expect(createdLect.position).toEqual([{ type: 'work', organization_name: { mis: 'Acme' }, title: { mis: 'CTO' } }]);
    expect(createdLect.event_history).toMatchObject([{ event_name: 'Gala', date: '2026-05-01', rsvp: 'confirmed', _ref: 'uuid-4' }]);

    const updateBatch = calls.find((call) => call.method === 'PATCH' && call.path === '/__cms/pages/batch');
    const updates = (updateBatch?.body?.pages ?? []) as Array<Record<string, unknown>>;
    const updateLect = (id: number) => (updates.find((update) => update.id === id)?.lect ?? {}) as Record<string, unknown>;

    // Linked contact 300 gets guest 1's activity (status, check-in, list name).
    expect(updateLect(300).event_history).toMatchObject([{
      event_name: 'Gala', date: '2026-05-01', rsvp: 'confirmed', group_rsvp: '1',
      remark: 'List: VIP · checked in · 1 RSVP response(s)', _ref: 'uuid-1', _guest: '200/1',
    }]);

    // Likely-duplicate contact 301 collects BOTH copies of Grace in one update.
    expect(updateLect(301).event_history).toMatchObject([
      { rsvp: 'declined', _ref: 'uuid-2' },
      { rsvp: 'confirmed', _ref: 'uuid-5' },
    ]);

    // Name-matched contact 302 gets guest 3's entry.
    expect(updateLect(302).event_history).toMatchObject([{ _ref: 'uuid-3', rsvp: 'invited' }]);

    // Every guest is stamped and pointed at its contact.
    for (const [guestId, contactId] of [[1, '300'], [2, '301'], [3, '302'], [5, '301']] as Array<[number, string]>) {
      const lect = updateLect(guestId);
      expect(lect.contact_merged_at).toBeTruthy();
      expect((lect._pointers as Record<string, string>).contact).toBe(contactId);
      // Existing pointers survive the stamp.
      expect((lect._pointers as Record<string, string>).mail_list).toBeTruthy();
    }
    expect((updateLect(4)._pointers as Record<string, string>).contact).toBe('9001');

    // Only THIS event's submissions are trashed.
    const batchDeletes = calls.filter((call) => call.method === 'POST' && call.path === '/__cms/pages/delete-batch');
    const deletedIds = batchDeletes.flatMap((call) => (call.body?.ids ?? []) as number[]);
    expect(deletedIds.sort()).toEqual([501, 601]);

    // The event ends archived, with the in-progress flag cleared.
    const eventPuts = calls.filter((call) => call.method === 'PUT' && call.path === '/__cms/pages/100');
    const finalLect = lectOf(eventPuts[eventPuts.length - 1]);
    expect(finalLect.archived).toBe('yes');
    expect(finalLect.archiving).toBe('');
  });

  it('is idempotent: a second apply adds no contacts, history or stamps', async () => {
    const calls = stubCms(fixture());
    await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());
    const alreadyMade = calls.length;

    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=apply',
    }), env());
    expect(response.status).toBe(302);

    const fresh = calls.slice(alreadyMade);
    expect(fresh.filter((call) => call.method === 'POST' && ['/__cms/pages', '/__cms/pages/batch'].includes(call.path))).toEqual([]);
    expect(fresh.filter((call) => call.method === 'GET' && call.path === '/__cms/pages' && call.search.page_type === 'contact')).toEqual([]);
    expect(fresh.filter((call) => call.method === 'PUT' && /\/pages\/(1|2|3|4|5|30\d)$/.test(call.path))).toEqual([]);
    expect(fresh.filter((call) => call.method === 'PATCH' && call.path === '/__cms/pages/batch')).toEqual([]);
    expect(fresh.filter((call) => call.method === 'DELETE' || call.path === '/__cms/pages/delete-batch')).toEqual([]);
  });

  it('archive only (no merge) just hides the event', async () => {
    const calls = stubCms(fixture());
    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=skip',
    }), env());
    expect(response.status).toBe(302);
    const eventPut = calls.find((call) => call.method === 'PUT' && call.path === '/__cms/pages/100');
    expect(lectOf(eventPut)).toMatchObject({ archived: 'yes' });
    expect(calls.filter((call) => call.method === 'POST' && call.path === '/__cms/pages')).toEqual([]);
    expect(calls.filter((call) => call.method === 'DELETE' || call.path === '/__cms/pages/delete-batch')).toEqual([]);
  });

  it('stop clears the in-progress archiving flag and keeps progress', async () => {
    const pages = fixture();
    pages[0].lect = { archiving: 'yes', archiving_at: '2026-07-12T00:00:00.000Z' };
    const calls = stubCms(pages);
    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive/stop', { method: 'POST' }), env());

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('/admin/plugins/events/events/100');
    const eventPut = calls.find((call) => call.method === 'PUT' && call.path === '/__cms/pages/100');
    expect(lectOf(eventPut)).toMatchObject({ archiving: '', archiving_at: '' });
    expect(lectOf(eventPut).archived).toBeUndefined();
    // Stop only clears the flag — nothing is merged or trashed.
    expect(calls.filter((call) => call.method === 'POST' && call.path === '/__cms/pages')).toEqual([]);
    expect(calls.filter((call) => call.method === 'DELETE' || call.path === '/__cms/pages/delete-batch')).toEqual([]);
  });

  it('restore clears the archived flag', async () => {
    const pages = fixture();
    pages[0].lect = { archived: 'yes' };
    const calls = stubCms(pages);
    const response = await plugin.fetch(request('/__plugin/admin/events/100/archive', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=unarchive',
    }), env());
    expect(response.status).toBe(302);
    const eventPut = calls.find((call) => call.method === 'PUT' && call.path === '/__cms/pages/100');
    expect(lectOf(eventPut)).toMatchObject({ archived: '', archiving: '' });
  });
});
