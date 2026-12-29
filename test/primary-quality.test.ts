import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { primaryGuestWorkflow } from '../src/primary-guests';
import { qualityDelivery, qualitySlug, readEmailQuality } from '../src/email-quality-records';
const KEY = { EMAIL_QUALITY_KEY: 'test-quality-key' };
import { CmsApiError, CmsClient, type CmsPage } from '../src/cms';
import { renderView } from '../src/templates/liquid';
import worker from './signed-worker';
const views = { async fetch(input: RequestInfo | URL) { try { return new Response(await readFile(fileURLToPath(new URL(`../views${new URL(String(input)).pathname}`, import.meta.url).href), 'utf8')); } catch { return new Response('not found', { status: 404 }); } } } as Fetcher;
function page(id: number, type: string, name: string, lect: Record<string, unknown> = {}): CmsPage { return { id, page_type: type, name, lect, uuid: String(id), slug: String(id), page_id: null, weight: 0, start: null, end: null, timezone: null, created_at: '', updated_at: '' }; }
function setup() {
  const event = page(7, 'event', 'Launch'); const list = page(8, 'mail_list', 'VIP', { _pointers: { event: '7' } });
  const otherList = page(18, 'mail_list', 'Staff', { _pointers: { event: '7' } });
  const guest = { ...page(9, 'guest', 'Companion', { _pointers: { event: '7', mail_list: '8' }, response: [{ status: 'confirmed' }], checkin: [{ status: 'checked-in' }] }), page_id: 8 };
  const primary = { ...page(19, 'guest', 'Main guest', { _pointers: { event: '7', mail_list: '18' } }), page_id: 18 };
  const pages = [event, list, otherList, guest, primary];
  const updates: Array<{ id: number; input: { lect: Record<string, unknown> } }> = [];
  const mock = {
    idOf: CmsClient.prototype.idOf,
    takesUuids: async () => false,
    get: vi.fn(async (id: number) => pages.find(page => page.id === id)!),
    listAll: vi.fn(async (type: string) => type === 'mail_list' ? [list, otherList] : pages.filter(p => p.page_type === 'guest')),
    list: vi.fn(async () => ({ pages: [primary, guest], total: 60 })),
    update: vi.fn(async (id: number, input: { lect: Record<string, unknown> }) => { updates.push({ id, input }); const target = pages.find(page => page.id === id)!; target.lect = { ...target.lect, ...input.lect }; return target; }),
  };
  return { cms: mock as unknown as CmsClient, mock, event, list, guest, primary, pages, updates };
}
function request(target?: string, expected = '') { return new Request('https://events.test/primary-guest?q=%E6%84%9B%E9%81%94&offset=50', target === undefined ? {} : { method: 'POST', body: new URLSearchParams({ primary_guest_id: target, expected_primary_guest: expected }) }); }
afterEach(() => vi.unstubAllGlobals());
describe('primary guest staff workflow', () => {
  it('searches through CMS within the event, preserves normalized matches and renders POST selection forms', async () => {
    const f = setup(); f.primary.name = 'Ada';
    const response = await primaryGuestWorkflow(request(), f.cms, views, 8, 9, true);
    const props = (await response.json() as { data: Record<string, unknown> }).data;
    expect(f.mock.list).toHaveBeenCalledWith('guest', expect.objectContaining({ q: '愛達', limit: 50, offset: 50, pointer: { key: 'event', value: 7 } }));
    expect(props.candidates).toEqual([{ id: 19, name: 'Ada', listName: 'Staff' }]);
    const html = await renderView(views, '/templates/primary-guest.json', props);
    expect(html).toContain('name="primary_guest_id" value="19"'); expect(html).toContain('name="expected_primary_guest" value=""');
  });
  it('links and unlinks a main guest across event lists while preserving all activity', async () => {
    const f = setup();
    expect((await primaryGuestWorkflow(request('19'), f.cms, views, 8, 9)).status).toBe(302);
    expect(f.guest.lect).toMatchObject({ primary_guest: '19', primary_guest_name: 'Main guest', _pointers: { event: '7', mail_list: '8', primary_guest: '19' }, response: [{ status: 'confirmed' }], checkin: [{ status: 'checked-in' }] });
    expect((await primaryGuestWorkflow(request('', '19'), f.cms, views, 8, 9)).status).toBe(302);
    expect(f.guest.lect).toMatchObject({ primary_guest: '', primary_guest_name: '', _pointers: { primary_guest: '' }, response: [{ status: 'confirmed' }] });
  });
  it('rejects stale forms, self links, foreign events, companions and dependant chains before writes', async () => {
    for (const scenario of ['stale', 'self', 'foreign', 'companion', 'children', 'materialized'] as const) {
      const f = setup(); let target = '19';
      if (scenario === 'stale') f.guest.lect.primary_guest = '18';
      if (scenario === 'self') target = '9';
      if (scenario === 'foreign') f.primary.lect._pointers = { event: '77', mail_list: '78' };
      if (scenario === 'companion') f.primary.lect.primary_guest = '20';
      if (scenario === 'children') f.primary.lect.primary_guest = '9';
      if (scenario === 'materialized') f.guest.lect.companion_links = [{ guest_id: 33, source_key: 'rsvp-plus-one-1' }];
      const response = await primaryGuestWorkflow(request(target), f.cms, views, 8, 9);
      expect([400, 409]).toContain(response.status); expect(f.updates).toEqual([]);
    }
  });
  it('protects RSVP-managed companions, archived events and guest/list ownership', async () => {
    const managed = setup(); managed.guest.lect.companion_managed = 'rsvp';
    expect((await primaryGuestWorkflow(request('19'), managed.cms, views, 8, 9)).status).toBe(409);
    expect((await primaryGuestWorkflow(request(''), managed.cms, views, 8, 9)).status).toBe(409);
    const archived = setup(); archived.event.lect.archived = 'yes'; expect((await primaryGuestWorkflow(request('19'), archived.cms, views, 8, 9)).status).toBe(409);
    const foreign = setup(); foreign.guest.page_id = 18; expect((await primaryGuestWorkflow(request('19'), foreign.cms, views, 8, 9)).status).toBe(404);
  });
  it('requires event write permission through the admin router', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ page: page(8, 'mail_list', 'VIP', { _pointers: { event: '7' } }) })));
    const response = await worker.fetch(new Request('https://events.test/__plugin/admin/rsvp/8/guests/9/primary-guest', { headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ role: 'moderator', permissions: ['events:view'] }) } }), { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', VIEWS: views });
    expect(response.status).toBe(403);
  });
});
describe('shared email quality contract', () => {
  it('overrides syntax guesses with actual results and retains fallback without verification', () => {
    expect(qualityDelivery(page(1, 'email_quality', 'info@example.com', { quality: '100' }), 'risky')).toBe('good');
    expect(qualityDelivery(page(1, 'email_quality', 'ada@example.com', { status: 'invalid', quality: '0' }), 'good')).toBe('invalid');
    expect(qualityDelivery(page(1, 'email_quality', 'ada@example.com', { status: 'pending' }), 'good')).toBe('risky');
    expect(qualityDelivery(undefined, 'good')).toBe('good');
  });
  it('normalizes hashed lookup identities, handles unavailable optional capability and surfaces real failures', async () => {
    expect(await qualitySlug(KEY, ' ADA@example.com ')).toBe(await qualitySlug(KEY, 'ada@example.com'));
    const denied = { request: vi.fn(async () => { throw new CmsApiError(403, 'forbidden', 'GET', '/pages'); }) } as unknown as CmsClient;
    expect(await readEmailQuality(denied, KEY, ['ada@example.com'])).toEqual(new Map());
    await expect(readEmailQuality(denied, KEY, ['ada@example.com'], false)).rejects.toThrow();
    const broken = { request: vi.fn(async () => { throw new Error('network unavailable'); }) } as unknown as CmsClient;
    await expect(readEmailQuality(broken, KEY, ['ada@example.com'])).rejects.toThrow(/network/);
  });
});
