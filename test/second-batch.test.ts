import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import worker from './signed-worker';
import { renderView } from '../src/templates/liquid';
import { CmsClient, type CmsPage } from '../src/cms';
import { latestGuestResponseDate } from '../src/guest-response';
import { qrCaption, qrImageRevision } from '../src/qr-labels';
import { compactCheckinCode, signPayload } from '../src/crypto';
import { previewEdmForGuest } from '../src/edm';

function page(id: number, type: string, name: string, lect: Record<string, unknown> = {}): CmsPage {
  return { id, page_type: type, name, lect, uuid: `page-${id}`, slug: `page-${id}`, page_id: null, weight: 0, start: null, end: null, timezone: null, created_at: '', updated_at: '' };
}
const views = { async fetch(input: RequestInfo | URL) {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
  for (const prefix of ['../views', '../../cms/src/core/views']) {
    try { return new Response(await readFile(fileURLToPath(new URL(`${prefix}${url.pathname}`, import.meta.url).href), 'utf8')); } catch { /* next source */ }
  }
  return new Response('not found', { status: 404 });
} } as Fetcher;
const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', SIGN_KEY: 'public-key', PUBLIC_BASE_URL: 'https://rsvp.test', EMAIL_QUALITY_KEY: 'test-quality-key', VIEWS: views };
function request(path: string, options: { post?: boolean; json?: boolean; user?: object } = {}) {
  return new Request(`https://events.test${path}`, { method: options.post ? 'POST' : 'GET', headers: { 'x-plugin-secret': 'secret', ...(options.json ? { Accept: 'application/json' } : {}), 'x-cms-user': JSON.stringify({ pii_reveal: true, ...options.user }) } });
}
function fixture() {
  const event = page(7, 'event', 'Launch');
  const list = page(8, 'mail_list', 'VIP', { _pointers: { event: '7', edm: '50' } });
  const guest = { ...page(9, 'guest', 'Ada', { prefer_language: 'zh-hant', status: 'confirmed', _pointers: { mail_list: '8', event: '7' } }), page_id: 8 };
  const edm = page(50, 'edm', 'Invitation', { _pointers: { event: '7' } });
  let guests = [guest];
  const published: number[][] = [];
  const writes: string[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
    if (init?.method && init.method !== 'GET') {
      writes.push(url.pathname);
      if (url.pathname === '/__cms/pages/publish') {
        const body = JSON.parse(String(init.body)); published.push(body.ids);
        return Response.json({ published: body.ids, count: body.ids.length, errors: [] });
      }
      return new Response('not found', { status: 404 });
    }
    if (url.pathname === '/__cms/pages') {
      const type = url.searchParams.get('page_type');
      const pages = type === 'guest' ? guests : type === 'mail_list' ? [list] : type === 'edm' ? [edm] : [];
      return Response.json({ pages, total: pages.length });
    }
    const found = [event, list, guest, edm].find(p => `/__cms/pages/${p.id}` === url.pathname);
    return found ? Response.json({ page: found }) : new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return { event, list, guest, edm, published, writes, fetcher, setGuests: (values: typeof guests) => { guests = values; } };
}
afterEach(() => vi.unstubAllGlobals());

describe('Copy RSVP Link', () => {
  const route = '/__plugin/admin/rsvp/8/guests/9/rsvp-link';
  it('publishes valid context and returns a localized, signed guest URL without sending mail', async () => {
    const f = fixture();
    const send = vi.fn();
    const response = await worker.fetch(request(route, { post: true, json: true }), { ...env, EMAIL: { send } });
    expect(response.status).toBe(200);
    const signature = await signPayload('public-key', 'rsvp:7:8:9');
    expect(await response.json()).toEqual({ url: `https://rsvp.test/zh-hant/rsvp/7/8/9/${signature}?edm=50` });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(f.published).toEqual([[7, 8, 50, 9]]);
    expect(f.writes).toEqual(['/__cms/pages/publish']);
    expect(send).not.toHaveBeenCalled();
  });
  it('offers a manually copyable URL when JavaScript is not loaded', async () => {
    fixture();
    const response = await worker.fetch(request(route, { post: true }), env);
    const data = await response.json() as Record<string, unknown>;
    const html = await renderView(views, '/templates/guest-rsvp-link.json', data);
    expect(html).toContain('readonly');
    expect(html).toContain('https://rsvp.test/zh-hant/rsvp/7/8/9/');
  });
  it.each(['no-edm', 'wrong-event', 'wrong-list', 'wrong-parent', 'missing-public-config', 'publish-failure'])('does not return an unusable signed URL: %s', async reason => {
    const f = fixture();
    if (reason === 'no-edm') f.list.lect._pointers = { event: '7' };
    if (reason === 'wrong-event') f.edm.lect._pointers = { event: '99' };
    if (reason === 'wrong-list') f.guest.lect._pointers = { mail_list: '99' };
    if (reason === 'wrong-parent') f.guest.page_id = 99;
    if (reason === 'publish-failure') {
      const base = f.fetcher.getMockImplementation()!;
      f.fetcher.mockImplementation(async (input, init) => init?.method === 'POST' ? Response.json({ error: 'publish_failed' }, { status: 503 }) : base(input, init));
    }
    const response = await worker.fetch(request(route, { post: true, json: true }), reason === 'missing-public-config' ? { ...env, PUBLIC_BASE_URL: undefined } : env);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.json()).not.toHaveProperty('url');
    expect(f.published).toEqual([]);
  });
  it('rejects viewers, archived events and GET attempts without publishing', async () => {
    const f = fixture();
    expect((await worker.fetch(request(route, { post: true, user: { role: 'event-helper', permissions: ['events:view'] } }), env)).status).toBe(403);
    expect((await worker.fetch(request(route), env)).status).toBe(404);
    f.event.lect.archived = 'yes';
    expect((await worker.fetch(request(route, { post: true }), env)).status).toBe(409);
    expect(f.published).toEqual([]);
  });
  it('shows a copy form for email-less guests and serves the declared clipboard asset at both paths', async () => {
    fixture();
    const response = await worker.fetch(request('/__plugin/admin/rsvp/8'), env);
    const html = await renderView(views, '/templates/guest-list.json', await response.json() as Record<string, unknown>);
    expect(html).toContain('data-copy-rsvp-form');
    expect(html).toContain('Copy RSVP Link');
    expect(html).toContain('/admin/plugins/events/assets/copy-rsvp-link.js');
    for (const path of ['/assets/copy-rsvp-link.js', '/__plugin/admin/assets/copy-rsvp-link.js']) {
      const asset = await worker.fetch(request(path), env);
      expect(asset.status).toBe(200);
      expect(await asset.text()).toContain('navigator.clipboard.writeText');
    }
  });
});

describe('response chronology', () => {
  it('uses real response dates, normalizes offsets/SQLite UTC and excludes copied contact status and check-ins', () => {
    const guest = page(1, 'guest', 'A', { response: [
      { status: 'confirmed', date: '2026-11-07 10:00:00' },
      { status: 'decline', date: '2026-11-07T19:00:00+08:00' },
      { status: 'invited', date: '2026-12-01T00:00:00Z' },
      { status: 'confirmed', date: '2026-12-02T00:00:00Z', message: 'Updated from contact database (Contact ID: 2)' },
      { status: 'confirmed', date: 'invalid' },
    ], checkin: [{ status: 'checked-in', date: '2026-12-03T00:00:00Z' }] });
    guest.updated_at = '2026-12-04 00:00:00';
    expect(latestGuestResponseDate(guest)).toBe('2026-11-07T11:00:00.000Z');
    expect(latestGuestResponseDate({ ...guest, lect: {} })).toBe('2026-12-04T00:00:00.000Z');
    expect(latestGuestResponseDate({ ...guest, lect: {}, updated_at: '' })).toBe('');
  });
  it('orders the actual dashboard feed by normalized replies, with unknown dates last', async () => {
    const f = fixture(); f.event.lect.archived = 'yes';
    const old = { ...f.guest, id: 11, name: 'Older', updated_at: '2026-12-01', lect: { ...f.guest.lect, response: [{ status: 'confirmed', date: '2026-11-01T12:00:00Z' }, { status: 'confirmed', date: '2026-12-01', message: 'Updated from contact database' }], checkin: [{ status: 'checked-in', date: '2026-12-02' }] } };
    const recent = { ...f.guest, id: 12, name: 'Recent', lect: { ...f.guest.lect, response: [{ status: 'confirmed', date: '2026-11-02T10:00:00+08:00' }] } };
    const unknown = { ...f.guest, id: 13, name: 'Unknown', updated_at: '', lect: { ...f.guest.lect, response: [] } };
    f.setGuests([old, unknown, recent]);
    const response = await worker.fetch(request('/__plugin/admin/events/7'), env);
    const data = await response.json() as { responses: Array<{ name: string }> };
    expect(data.responses.map(row => row.name)).toEqual(['Recent', 'Older', 'Unknown']);
  });
});

describe('custom QR captions', () => {
  it('uses label overrides and restores fallbacks when labels are blank', () => {
    expect(qrCaption({ qrcode_label: ' VIP ' }, null, 'Company')).toBe('VIP');
    expect(qrCaption({ plus_one_qrcode: [{ label: ' Companion ' }] }, 0, 'Company')).toBe('Companion');
    expect(qrCaption({ qrcode_label: ' ', plus_one_qrcode: [{}] }, null, 'Company')).toBe('Company');
    expect(qrCaption({ plus_one_qrcode: [{}] }, 0, '#1')).toBe('#1');
  });
  it('renders and rasterizes main/plus captions without changing QR payloads and changes cache keys on edits', async () => {
    const f = fixture();
    Object.assign(f.guest.lect, { qrcode_label: '主賓 <VIP>', plus_guests: '1', plus_one_qrcode: [{ label: '同行嘉賓' }] });
    f.guest.updated_at = '2026-11-17 10:00:00';
    const render = async () => (await (await worker.fetch(request('/__plugin/admin/rsvp/8/guests/9/qrcode'), env)).json());
    const before = await render() as { payload: string; qrSvg: string; qrPngSrc: string; plusGuestQrs: Array<{ payload: string; qrSvg: string }> };
    expect(before.payload).toBe(compactCheckinCode(8, 9));
    expect(before.plusGuestQrs[0].payload).toBe(compactCheckinCode(8, 9, 0));
    expect(before.qrSvg).toContain('主賓 &lt;VIP&gt;');
    expect(before.plusGuestQrs[0].qrSvg).toContain('同行嘉賓');
    f.guest.lect.qrcode_label = 'Changed';
    const after = await render() as typeof before;
    expect(after.qrPngSrc).not.toBe(before.qrPngSrc);
    expect(after.payload).toBe(before.payload);
    const quickAction = vi.fn(async (_action: string, _options: { html: string }) => new Response(new Uint8Array([137, 80, 78, 71])));
    for (const path of ['qrcode.png', 'qrcode-plus/0.png']) {
      const response = await worker.fetch(request(`/__plugin/admin/rsvp/8/guests/9/${path}`), { ...env, BROWSER: { quickAction } as unknown as BrowserRun });
      expect(response.status).toBe(200);
    }
    expect(quickAction.mock.calls[0][1].html).toContain('Changed');
    expect(quickAction.mock.calls[1][1].html).toContain('同行嘉賓');
    expect(qrImageRevision(f.guest, before.qrSvg)).not.toBe(qrImageRevision(f.guest, after.qrSvg));
  });
  it('exposes native CMS main and indexed companion label inputs', async () => {
    const f = fixture(); Object.assign(f.guest.lect, { qrcode_label: 'VIP', plus_guests: '1', plus_one_qrcode: [{ label: 'Plus' }] });
    const response = await worker.fetch(new Request('https://events.test/__plugin/edit', { method: 'POST', headers: { 'x-plugin-secret': 'secret', 'x-cms-user': '{"pii_reveal":true}', 'content-type': 'application/json' }, body: JSON.stringify({ pageType: 'guest', mode: 'edit', action: '/admin/pages/9', language: 'mis', page: { ...f.guest, lect: JSON.stringify(f.guest.lect) } }) }), env);
    const html = await renderView(views, '/templates/guest-form.json', await response.json() as Record<string, unknown>);
    expect(html).toContain('name="@qrcode_label"');
    expect(html).toContain('name=".plus_one_qrcode[0]@label" value="Plus"');
    expect(html).toContain('name=".plus_one_qrcode[0]@_weight"');
  });
  it('embeds Unicode main and companion labels in guest-specific EDM images', async () => {
    const f = fixture();
    Object.assign(f.guest.lect, { qrcode_label: '主賓', plus_guests: '1', plus_one_qrcode: [{ label: '同行' }] });
    f.edm.lect._blocks = [{ _type: 'rsvp-qrcode' }];
    const html = await previewEdmForGuest(new CmsClient(env), views, env, f.edm, 7, 8, f.guest);
    const encoded = [...html.matchAll(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g)].map(match => new TextDecoder().decode(Uint8Array.from(atob(match[1]), char => char.charCodeAt(0))));
    expect(encoded.some(svg => svg.includes('主賓'))).toBe(true);
    expect(encoded.some(svg => svg.includes('同行'))).toBe(true);
    expect(html).not.toContain('__edm_checkin_plus_qrs__');
  });
});
