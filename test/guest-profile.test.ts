import { queueCheckpoints } from './edm-queue-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CmsClient, type CmsPage } from '../src/cms';
import { contactToGuestFields } from '../src/rsvp';
import { guestExportNames } from '../src/guest-name';
import { deliveryCcHeaders, guestCcHeaders, sendEdmToGuest } from '../src/edm';
import worker from './signed-worker';

function page(id: number, type: string, name: string, lect: Record<string, unknown>): CmsPage {
  return { id, page_type: type, name, lect, uuid: `page-${id}`, slug: `page-${id}`, page_id: null, weight: 0, start: null, end: null, timezone: null, created_at: '', updated_at: '' };
}
const views = { async fetch(input: RequestInfo | URL) {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
  try { return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8')); }
  catch { return new Response('not found', { status: 404 }); }
} } as Fetcher;
const cms = () => new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret' });
const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', VIEWS: views };
const req = (path: string, body?: URLSearchParams) => new Request(`https://events.test/__plugin/admin${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-plugin-secret': 'secret', 'x-cms-user': '{"pii_reveal":true}' }, body });
afterEach(() => vi.unstubAllGlobals());

describe('guest profiles and export names', () => {
  it('copies the first weighted nickname, multiline bio, selected address and assistant-only CC', () => {
    const result = contactToGuestFields(page(200, 'contact', 'Ada Lovelace', {
      first_name: { en: 'Ada' }, middle_name: { en: 'Byron' }, last_name: { en: 'Lovelace' },
      nickname: [{ name: 'Later', _weight: 2 }, { name: 'Countess', _weight: 1 }],
      bio: { en: 'Writer.\n\nProgrammer.' }, primary_email: 'PA@example.com',
      email: [{ email: 'ada@example.com' }], spouse: [{ email: 'spouse@example.com' }],
      assistant: [{ email: 'pa@example.com' }, { email: 'second@example.com' }],
    }));
    expect(result).toMatchObject({ name: 'Ada Byron Lovelace', first_name: 'Ada Byron', last_name: 'Lovelace', display_name: 'Countess', bio: 'Writer.\n\nProgrammer.', email: 'pa@example.com', cc: 'second@example.com' });
  });
  it('resolves renamed full names while preserving valid explicit split names', () => {
    expect(guestExportNames({ name: 'Timothy Fok', lect: { first_name: { en: 'Tim' }, last_name: { en: 'Fok' } } })).toEqual({ first_name: 'Timothy', last_name: 'Fok' });
    expect(guestExportNames({ name: 'Naran Lee', lect: { first_name: { en: 'Tim' }, last_name: { en: 'Fok' } } })).toEqual({ first_name: 'Naran', last_name: 'Lee' });
    expect(guestExportNames({ name: 'Chan Tai Man', lect: { first_name: { en: 'Tai Man' }, last_name: { en: 'Chan' } } })).toEqual({ first_name: 'Chan Tai', last_name: 'Man' });
    expect(guestExportNames({ name: 'Tai Man Chan', lect: { first_name: { en: 'Tai Man' }, last_name: { en: 'Chan' } } })).toEqual({ first_name: 'Tai Man', last_name: 'Chan' });
  });
  it('exports both list and event CSVs with split names and multiline profile columns', async () => {
    const event = page(7, 'event', 'Launch', {});
    const list = page(8, 'mail_list', 'VIP', { _pointers: { event: '7' } });
    const guest = page(9, 'guest', '歐陽娜娜', { display_name: 'Nana', bio: 'Line one\n\nLine two', _pointers: { mail_list: '8' } });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: event });
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: list });
      if (url.pathname === '/__cms/pages') {
        const pages = url.searchParams.get('page_type') === 'mail_list' ? [list] : [guest];
        return Response.json({ pages, total: pages.length });
      }
      return new Response('not found', { status: 404 });
    }));
    for (const route of ['/rsvp/8/export', '/events/7/export']) {
      const response = await worker.fetch(req(route), env);
      const csv = await response.text();
      expect(csv).toContain('"name","first_name","last_name","display_name","bio","email"');
      expect(csv).toContain('"歐陽娜娜","娜娜","歐陽","Nana","Line one\n\nLine two"');
    }
  });
});

describe('assistant CC transport', () => {
  const edm = page(50, 'edm', 'Invite', { cc_enable: 'yes', subject: { en: 'Invite' }, body: { en: '<p>{{display_name}} {{bio}}</p>' } });
  const guest = page(9, 'guest', 'Ada Lovelace', { email: 'ada@example.com', cc: 'pa@example.com,ADA@example.com,PA@example.com,invalid' });
  it('respects the enable switch and deduplicates explicit guest CC', () => {
    expect(guestCcHeaders(edm, guest)).toEqual({ cc: ['pa@example.com'] });
    expect(guestCcHeaders({ ...edm, lect: { cc_enable: 'no' } }, guest)).toEqual({});
  });
  it('re-resolves linked assistants instead of sending a stale spouse-inclusive snapshot', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ page: page(200, 'contact', 'Ada', { assistant: [{ email: 'new-pa@example.com' }, { email: 'ADA@example.com' }], spouse: [{ email: 'spouse@example.com' }] }) })));
    const linked = { ...guest, lect: { ...guest.lect, contact_id: '200', cc: 'spouse@example.com,old-pa@example.com' } };
    expect(await deliveryCcHeaders(cms(), edm, linked)).toEqual({ cc: ['new-pa@example.com'] });
  });
  it('fails closed when a linked contact cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    await expect(deliveryCcHeaders(cms(), edm, { ...guest, lect: { ...guest.lect, contact_id: '200' } })).rejects.toThrow();
  });
  it('preserves CC through immediate binding and queue sends, with a display-name fallback', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    const send = vi.fn(async () => undefined);
    const EMAIL = { send };
    await sendEdmToGuest(cms(), views, { EMAIL, EMAIL_FROM: 'events@example.com' }, edm, null, 8, guest);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ cc: ['pa@example.com'], html: expect.stringContaining('Ada Lovelace') }));
    send.mockClear();
    await sendEdmToGuest(cms(), views, { MAIL_QUEUE: { send } as unknown as Queue, EMAIL_FROM: 'events@example.com' }, edm, null, 8, { ...guest, lect: { ...guest.lect, display_name: '<Ada>', bio: '<script>bad</script>' } });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ cc: ['pa@example.com'], html: expect.stringContaining('&lt;Ada&gt;') }));
    expect((send.mock.calls[0] as unknown as [{ html: string }])[0].html).not.toContain('<script>');
  });
});

describe('profile persistence and legacy CC migration', () => {
  function setup(contactLect: Record<string, unknown> = {}) {
    const event = page(7, 'event', 'Launch', {});
    const list = page(8, 'mail_list', 'VIP', { _pointers: { event: '7', edm: '50' } });
    const guest = { ...page(9, 'guest', 'Ada Lovelace', { email: 'ada@example.com', contact_id: '200', display_name: 'Keep nickname', bio: 'Keep bio', cc: 'spouse@example.com', _pointers: { mail_list: '8', event: '7' }, response: [{ status: 'confirmed' }] }), page_id: 8 };
    const edm = page(50, 'edm', 'Invite', { cc_enable: 'yes', _pointers: { event: '7' } });
    const contact = page(200, 'contact', 'Ada', contactLect);
    const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === 'PATCH' && url.pathname === '/__cms/pages/batch') {
        const body = JSON.parse(String(init.body)) as { pages: Array<{ id: number; lect: Record<string, unknown> }> };
        for (const p of body.pages) { writes.push({ path: url.pathname, body: p }); if (p.id === guest.id) guest.lect = { ...guest.lect, ...p.lect }; }
        return Response.json({ updated: body.pages.map(p => ({ ...guest, lect: guest.lect, id: p.id })), errors: [] });
      }
      if (['PUT', 'POST'].includes(init?.method ?? '')) {
        const body = JSON.parse(String(init!.body));
        writes.push({ path: url.pathname, body });
        if (url.pathname === '/__cms/pages/publish') return Response.json({ published: body.ids, errors: [] });
        if (url.pathname === '/__cms/pages/batch') return Response.json({ pages: body.pages.map((input: object) => ({ id: 100, ...input })), errors: [] });
        if (init?.method === 'PUT' && body.lect) guest.lect = { ...guest.lect, ...body.lect };
        return Response.json({ page: { ...guest, ...body } });
      }
      if (url.pathname === '/__cms/pages') {
        const type = url.searchParams.get('page_type');
        const pages = type === 'contact' ? [contact] : type === 'guest' ? [guest] : type === 'mail_list' ? [list] : [];
        return Response.json({ pages, total: pages.length });
      }
      const found = [event, list, guest, edm, contact].find(p => `/__cms/pages/${p.id}` === url.pathname);
      return found ? Response.json({ page: found }) : new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    return { writes, fetcher };
  }
  it('keeps guest-specific nickname and bio when refreshing from an empty contact profile', async () => {
    const { writes } = setup({ first_name: { en: 'Ada' }, last_name: { en: 'Lovelace' } });
    const result = await worker.fetch(req('/rsvp/8/guests/9/update-from-contact', new URLSearchParams()), env);
    expect(result.status).toBe(302);
    const lect = writes.find(w => w.path.endsWith('/9'))!.body.lect as Record<string, unknown>;
    expect(lect).not.toHaveProperty('display_name');
    expect(lect).not.toHaveProperty('bio');
    expect(lect.response).toHaveLength(2);
  });
  it('creates and imports profiles without flattening multiline bios', async () => {
    const { writes } = setup();
    const form = new URLSearchParams({ name: 'New Guest', '@display_name': 'Nickname', '@bio': 'One\n\nTwo' });
    expect((await worker.fetch(req('/rsvp/8/guests/new', form), env)).status).toBe(302);
    expect(writes.find(w => w.path === '/__cms/pages')!.body.lect).toMatchObject({ display_name: 'Nickname', bio: 'One\n\nTwo' });
    const csv = 'name,email,display_name,bio\nNew Person,new@example.com,Short,"First\n\nSecond"\n';
    const result = await worker.fetch(req('/rsvp/8/import/confirm', new URLSearchParams({ csv, mode: 'new_and_update' })), env);
    expect(result.status).toBe(302);
    const created = writes.filter(w => w.path === '/__cms/pages').at(-1)!.body;
    expect(created.lect).toMatchObject({ display_name: 'Short', bio: 'First\n\nSecond' });
  });
  it('updates a multiline imported bio once and leaves repeat imports unchanged', async () => {
    const { writes } = setup();
    const csv = 'name,email,bio\nAda Lovelace,ada@example.com,"First\n\nSecond"\n';
    const run = () => worker.fetch(req('/rsvp/8/import/confirm', new URLSearchParams({ csv, mode: 'new_and_update' })), env);
    expect((await run()).status).toBe(302);
    const guestWrites = () => writes.filter(w => w.path === '/__cms/pages/batch' && w.body.id === 9);
    expect(guestWrites()).toHaveLength(1);
    expect(guestWrites()[0].body.lect).toMatchObject({ bio: 'First\n\nSecond' });
    expect((await run()).status).toBe(302);
    expect(guestWrites()).toHaveLength(1);
  });
  it('queues linked recipients using batched current assistants, never old spouse CC', async () => {
    const { fetcher } = setup({ assistant: [{ email: 'pa@example.com' }], spouse: [{ email: 'spouse@example.com' }] });
    const sendBatch = vi.fn(async () => undefined);
    const response = await worker.fetch(req('/edm/50/send-list', new URLSearchParams({ list_id: '8' })), { ...env, MAIL_QUEUE: { sendBatch } as unknown as Queue, EDM_QUEUE_PROGRESS: queueCheckpoints({ MAIL_QUEUE: { sendBatch } as unknown as Queue }).binding });
    expect(response.status).toBe(302);
    expect(sendBatch).toHaveBeenCalledWith([expect.objectContaining({ body: expect.objectContaining({ cc: ['pa@example.com'] }) })]);
    const lookups = fetcher.mock.calls.filter(([input]) => String(input).includes('page_type=contact'));
    expect(lookups).toHaveLength(1);
    expect(String(lookups[0][0])).toContain('ids=200');
  });
});
