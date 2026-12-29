import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { bulkDeleteGuestLists } from '../src/bulk-guest-lists';
import { eventGuestLists } from '../src/rsvp';
import { handleEdmEditView } from '../src/edm';
import { CmsClient, type CmsPage } from '../src/cms';
import worker from './signed-worker';
import { renderView } from '../src/templates/liquid';
const views = { async fetch(input: RequestInfo | URL) {
  try { return new Response(await readFile(fileURLToPath(new URL(`../views${new URL(String(input)).pathname}`, import.meta.url).href), 'utf8')); }
  catch { return new Response('not found', { status: 404 }); }
} } as Fetcher;
function page(id: number, type: string, name: string, lect: Record<string, unknown> = {}): CmsPage {
  return { id, page_type: type, name, lect, uuid: String(id), slug: String(id), page_id: null, weight: 0, start: null, end: null, timezone: null, created_at: '', updated_at: '' };
}
function setup(count = 2) {
  const event = page(7, 'event', 'Launch');
  const lists = Array.from({ length: count }, (_, i) => page(i + 10, 'mail_list', `List ${i}`, { _pointers: { event: '7' } }));
  lists.push(page(99, 'mail_list', 'Adhoc', { _pointers: { event: '7' } }));
  const calls: string[] = [];
  const cms = {
    hasActingUser: false,
    idOf: CmsClient.prototype.idOf,
    get: vi.fn(async () => event),
    listAll: vi.fn(async () => lists),
    deleteChildrenPass: vi.fn(async (selector: { pointerValue: string }) => { calls.push(`guests:${selector.pointerValue}`); return { trashed: 10, done: true, requests: 1 }; }),
    remove: vi.fn(async (id: number) => { calls.push(`list:${id}`); lists.splice(lists.findIndex(list => list.id === id), 1); }),
  };
  return { cms: cms as unknown as CmsClient, mock: cms, event, lists, calls };
}
function post(ids: string[]) { return new Request('https://events.test/__plugin/admin/events/7/delete-guest-lists', { method: 'POST', body: new URLSearchParams(ids.map(id => ['ids', id])) }); }
afterEach(() => vi.unstubAllGlobals());
describe('selected guest-list deletion', () => {
  it('trashes guests before each selected list and deduplicates selections', async () => {
    const f = setup();
    const response = await bulkDeleteGuestLists(post(['10', '11', '10']), f.cms, views, 7, true);
    expect(response.status).toBe(302); expect(f.calls).toEqual(['guests:10', 'list:10', 'guests:11', 'list:11']);
    expect(f.mock.listAll).toHaveBeenCalledWith('mail_list', { pointer: { key: 'event', value: 7 } });
    expect(f.lists.map(list => list.id)).toEqual([99]);
  });
  it.each([['10', '999'], ['10', '99'], ['0'], ['bad']])('rejects the entire invalid selection before writes: %s', async (...ids) => {
    const f = setup(); const response = await bulkDeleteGuestLists(post(ids), f.cms, views, 7, true);
    expect([400, 403, 404]).toContain(response.status); expect(f.calls).toEqual([]);
  });
  it('blocks archived events and enforces delete permission through the router', async () => {
    const f = setup(); f.event.lect.archived = 'yes';
    expect((await bulkDeleteGuestLists(post(['10']), f.cms, views, 7, true)).status).toBe(409); expect(f.calls).toEqual([]);
    const request = new Request(post(['10']), { headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ role: 'moderator', permissions: ['events:view'] }) } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ page: page(7, 'event', 'Launch') })));
    expect((await worker.fetch(request, { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', VIEWS: views })).status).toBe(403);
  });
  it('keeps remaining selections after a runtime cap and never auto-loops without progress', async () => {
    const f = setup();
    f.mock.deleteChildrenPass.mockRejectedValueOnce(new Error('Too many subrequests'));
    const first = await bulkDeleteGuestLists(post(['10', '11']), f.cms, views, 7, true);
    expect((await first.json() as { data: { auto: boolean; remaining: Array<{ id: number }> } }).data).toMatchObject({ auto: false, remaining: [{ id: 10 }, { id: 11 }] });
    f.mock.deleteChildrenPass.mockResolvedValueOnce({ trashed: 10, done: true, requests: 1 }).mockRejectedValueOnce(new Error('Too many subrequests'));
    const next = await bulkDeleteGuestLists(post(['10', '11']), f.cms, views, 7, true);
    expect((await next.json() as { data: { auto: boolean; remaining: Array<{ id: number }> } }).data).toMatchObject({ auto: true, remaining: [{ id: 11 }] });
    expect(f.calls).toEqual(['list:10']);
  });
  it('defers excess lists and revalidates a continuation against current state', async () => {
    const f = setup(8); const response = await bulkDeleteGuestLists(post(f.lists.filter(l => l.id !== 99).map(l => String(l.id))), f.cms, views, 7, true);
    const payload = await response.json() as { data: { remaining: Array<{ id: number }>; auto: boolean } };
    expect(payload.data.auto).toBe(true); expect(payload.data.remaining.map(row => row.id)).toEqual([15, 16, 17]);
    expect(f.mock.deleteChildrenPass).toHaveBeenCalledTimes(5);
    expect((await bulkDeleteGuestLists(post(payload.data.remaining.map(row => String(row.id))), f.cms, views, 7, true)).status).toBe(302);
    expect(f.mock.remove).toHaveBeenCalledTimes(8);
  });
  it('retains partially drained lists, auto-continues only on progress, and handles runtime caps', async () => {
    const f = setup();
    f.mock.deleteChildrenPass.mockResolvedValueOnce({ trashed: 2000, done: false, requests: 2 });
    const a = await bulkDeleteGuestLists(post(['10', '11']), f.cms, views, 7, true);
    const data = (await a.json() as { data: { remaining: Array<{ id: number }>; auto: boolean } }).data;
    expect(data.remaining.map(row => row.id)).toEqual([10, 11]); expect(data.auto).toBe(true); expect(f.mock.remove).not.toHaveBeenCalled();
    f.mock.deleteChildrenPass.mockResolvedValueOnce({ trashed: 0, done: false, requests: 1 });
    const b = await bulkDeleteGuestLists(post(['10']), f.cms, views, 7, true);
    expect((await b.json() as { data: { auto: boolean } }).data.auto).toBe(false);
    f.mock.deleteChildrenPass.mockRejectedValueOnce(new Error('Too many subrequests.'));
    const c = await bulkDeleteGuestLists(post(['10']), f.cms, views, 7, true);
    expect((await c.json() as { data: { auto: boolean } }).data.auto).toBe(false);
  });
  it('renders selections only for deletable lists and carries pending IDs in the progress form', async () => {
    const f = setup();
    const response = await eventGuestLists(f.cms, views, 7, true);
    const data = (await response.json() as { data: Record<string, unknown> }).data;
    const html = await renderView(views, '/templates/guest-lists.json', data);
    expect(html).toContain('form="guest-lists-bulk-delete"'); expect(html).not.toContain('name="ids" value="99"');
    f.mock.deleteChildrenPass.mockResolvedValueOnce({ trashed: 0, done: false, requests: 1 });
    const progress = await bulkDeleteGuestLists(post(['10']), f.cms, views, 7, true);
    const props = (await progress.json() as { data: Record<string, unknown> }).data;
    const markup = await renderView(views, '/templates/guest-lists-delete-progress.json', props);
    expect(markup).toContain('name="ids" value="10"'); expect(markup).toContain('data-auto="0"');
  });
});
it('authors SMS text using the localized CMS save contract and declares the field in the blueprint', async () => {
  const f = setup();
  const request = new Request('https://events.test/__plugin/edit', { method: 'POST', body: JSON.stringify({ pageType: 'edm', language: 'zh-hant', mode: 'edit', action: '/admin/pages/50/save', page: { id: 50, name: 'Invite', lect: JSON.stringify({ _pointers: { event: '7' }, sms_text: { mis: 'Hello {{name}}', 'zh-hant': '您好 {{name}}' } }) } }) });
  const response = await handleEdmEditView(request, f.cms, views, {});
  const props = await response.json() as { sms_text: { name: string; value: string; placeholder: string; templateName: string } };
  expect(props.sms_text).toMatchObject({ name: '.sms_text|zh-hant', value: '您好 {{name}}', placeholder: 'Hello {{name}}', templateName: 'snippets/pagefield/textarea/basic' });
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../src/manifest.json', import.meta.url).href), 'utf8'));
  expect(manifest.contentTypes.blueprint.edm).toContain('sms_text:textarea');
});
