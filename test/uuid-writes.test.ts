// What the plugin writes names pages by uuid on a CMS that supports it, and by id on one that does not.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import { compactCheckinCode, guestCheckinCode, signPayload } from '../src/crypto';
import { sendEdmToGuest } from '../src/edm';
import worker from './signed-worker';
import { applyResponsePage } from '../src/submissions';
import { cmsDouble, FORMS, page, uuidOf, type TestPage } from './cms-double';

const VIEWS = { fetch: async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return readFile(fileURLToPath(new URL(`../views${pathname}`, import.meta.url).href), 'utf8').then((body) => new Response(body), () => new Response('', { status: 404 }));
} } as unknown as Fetcher;
const send = vi.fn(async (_mail: { html: string }) => undefined);
/** The answer about uuids is kept per CMS, so each kind of CMS has its own address. */
const envFor = (host: string) => ({
  VIEWS, CMS_URL: `https://${host}.test`, PLUGIN_SECRET: 'secret', SIGN_KEY: 'sign', PUBLIC_BASE_URL: 'https://rsvp.test',
  CHECKIN_BASE_URL: 'https://door.test', EMAIL_FROM: 'events@example.com', EMAIL_QUALITY_KEY: 'key', EMAIL: { send },
});
const env = envFor('uuids');
const plugin = worker as unknown as { fetch(request: Request, env: unknown): Promise<Response> };
const user = JSON.stringify({ id: 7, name: 'Admin', role: 'admin', permissions: [], pii_reveal: true });
const headers = { 'x-plugin-secret': 'secret', 'x-cms-user': user };
const admin = (path: string, form?: Record<string, string> | Array<[string, string]>, to: object = env) => plugin.fetch(new Request(`https://events.test/__plugin/admin${path}`, {
  method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined, headers,
}), to);

let protocol: () => Response = () => Response.json({ version: 1, modules: ['pages', 'uuids'] });
let asked = 0;
/** Event 7 has lists 12 and 13. List 12 sends eDM 9. Guests 34 and 35 are on list 12. */
function setup(ref: (id: number) => string, change: Record<number, Record<string, any>> = {}, more: TestPage[] = []) {
  send.mockClear();
  const guest = (id: number) => page(id, 'guest', {
    name: `Guest ${id}`, email: `guest${id}@example.com`, status: 'to be invited', _pointers: { event: ref(7), mail_list: ref(12) },
  }, 12);
  const pages = [
    page(7, 'event', { name: { en: 'Launch' } }),
    page(9, 'edm', { subject: { en: 'Hello' }, _pointers: { event: ref(7) }, _blocks: [{ _type: 'rsvp-qrcode' }, { _type: 'paragraph', subject: { en: 'Links' }, body: { en: 'R={{rsvp_url}} U={{unsubscribe_url}} D={{checkin_url}} C={{checkin_code}}' } }] }, 7),
    page(10, 'edm', { subject: { en: 'Again' }, _pointers: { event: ref(7) } }, 7),
    page(12, 'mail_list', { _pointers: { event: ref(7), edm: ref(9) } }, 7),
    page(13, 'mail_list', { _pointers: { event: ref(7) } }, 7),
    guest(34), guest(35),
    page(31, 'contact', { first_name: { en: 'Barbara' }, email: [{ email: 'barbara@example.com' }] }),
    ...more,
  ];
  for (const [id, lect] of Object.entries(change)) Object.assign(pages.find((candidate) => candidate.id === Number(id))!.lect, lect);
  return cmsDouble(pages, (url) => {
    if (url.pathname.endsWith('/protocol')) { asked += 1; return protocol(); }
    if (url.pathname.includes('/credits')) return Response.json({ ok: true, balance: 100, charged: 0 });
    return url.pathname.endsWith('/ingest/submissions') ? Response.json({ scanned: 0, created: 0, more: false }) : undefined;
  });
}
/** The pages a request created. */
const made = (cms: ReturnType<typeof setup>) => cms.writes
  .filter(({ method, path }) => method === 'POST' && ['/pages', '/pages/batch'].includes(path))
  .flatMap(({ body }) => (body.pages ?? [body]) as Array<{ page_type: string; page_id?: number; lect: Record<string, any> }>);
const list12 = { event: uuidOf(7), mail_list: uuidOf(12) };
afterEach(() => vi.unstubAllGlobals());

describe.each(FORMS)('on a CMS with uuids, from pages named by %s', (_name, ref) => {
  it.each<[string, string, Record<string, string>, string, Record<string, string>]>([
    ['a guest list', '/events/7/guest-lists', { name: 'VIP' }, 'mail_list', { event: uuidOf(7) }],
    ['a guest', '/rsvp/12/guests/new', { name: 'Ada' }, 'guest', list12],
    ['a guest from a contact', '/rsvp/12/contacts/add', { contact_ids: ref(31) }, 'guest', { ...list12, contact: uuidOf(31) }],
    ['a guest from a file', '/rsvp/12/import/confirm', { mode: 'new_and_update', csv: `contact_id,name\n${ref(31)},Barbara\n` }, 'guest', { ...list12, contact: uuidOf(31) }],
    ['an adhoc guest', '/events/7/adhoc-checkin', { name: 'Ada' }, 'guest', { event: uuidOf(7), mail_list: uuidOf(9000) }],
  ])('creates %s', async (_what, path, form, type, pointers) => {
    const cms = setup(ref);
    expect((await admin(path, form)).status).toBeLessThan(400);
    const created = made(cms).filter(({ page_type }) => page_type === type);
    expect(created).toHaveLength(1);
    expect(created[0].lect._pointers).toEqual(pointers);
    if (pointers.contact) expect(created[0].lect.contact_id).toBe(pointers.contact);
    // The same CMS reads page_id, so it stays an id.
    if (type === 'guest') expect(typeof created[0].page_id).toBe('number');
  });

  it('imports lists and guests of an event', async () => {
    const cms = setup(ref);
    await admin('/events/7/import/confirm', { mode: 'new_and_update', csv: `list,name,contact_id\nPress,Barbara,${ref(31)}\n` });
    const [list, guest] = made(cms);
    expect(list.lect._pointers).toEqual({ event: uuidOf(7) });
    expect(guest.lect._pointers).toEqual({ event: uuidOf(7), mail_list: uuidOf(9000), contact: uuidOf(31) });
  });

  it('moves a guest, picks an eDM and a main guest', async () => {
    const cms = setup(ref);
    await admin('/rsvp/12/guests/35/move', { target_mail_list: ref(13) });
    expect(cms.find(35)!.lect._pointers.mail_list).toBe(uuidOf(13));
    await admin('/rsvp/12/edm', { edm_id: ref(10) });
    expect(cms.find(12)!.lect._pointers.edm).toBe(uuidOf(10));
    await admin('/edm/10/assign-list', { list_id: ref(13) });
    expect(cms.find(13)!.lect._pointers.edm).toBe(uuidOf(10));
    expect((await admin('/rsvp/13/guests/35/primary-guest', { primary_guest_id: ref(34), expected_primary_guest: '' })).status).toBe(302);
    expect(cms.find(35)!.lect).toMatchObject({ primary_guest: uuidOf(34), _pointers: { primary_guest: uuidOf(34) } });
  });

  it('applies an answer with a companion, and leaves one entry per eDM', async () => {
    const cms = setup(ref, { 34: { plus_guests: '1', latest_response: { [ref(10)]: { status: 'confirmed' } }, refill: [{ edm: ref(9) }, { edm: ref(10) }] } },
      [page(50, 'rsvp_response', { status: 'confirmed', edm_id: ref(9), answers: {}, plus_guests: '1', plus_guest_names: ['Alan'], plus_guest_details: [{ name: 'Alan' }] }, 34)]);
    await applyResponsePage(new CmsClient(env), 50);
    const { latest_response, refill } = cms.find(34)!.lect;
    expect(Object.keys(latest_response).sort()).toEqual([uuidOf(9), ref(10)].sort());
    expect(refill).toEqual([{ edm: uuidOf(10) }]);
    expect(cms.find(50)!.lect.applied_guest_id).toBe(uuidOf(34));
  });

  it('answers an eDM again under the key it has', async () => {
    const cms = setup(ref, { 34: { latest_response: { [ref(9)]: { status: 'declined' } } } },
      [page(50, 'rsvp_response', { status: 'confirmed', edm_id: uuidOf(9), answers: {} }, 34)]);
    await applyResponsePage(new CmsClient(env), 50);
    expect(cms.find(34)!.lect.latest_response).toMatchObject({ [ref(9)]: { status: 'confirmed' } });
    expect(Object.keys(cms.find(34)!.lect.latest_response)).toHaveLength(1);
  });

  it('converts a registration', async () => {
    const cms = setup(ref, {}, [page(70, 'rsvp_registration', { name: 'Edsger', email: 'e@example.com' }, 7)]);
    await admin('/events/7/registrations/70/convert', {});
    const guest = made(cms).find(({ page_type }) => page_type === 'guest')!;
    expect(guest.lect._pointers).toEqual({ event: uuidOf(7), mail_list: uuidOf(9000) });
    expect(cms.find(70)!.lect.converted_guest_id).toBe(uuidOf(9001));
  });

  it('gives the guest editor uuids to save', async () => {
    const cms = setup(ref, { 34: { latest_response: { [ref(9)]: { status: 'declined', submitted_at: '2026-12-02', 'rsvp-custom-meal': 'vegan' } }, refill: [{ edm: ref(9) }] } });
    const { lect, id, name, page_id } = cms.find(34)!;
    const response = await plugin.fetch(new Request('https://events.test/__plugin/edit?json=1', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ pageType: 'guest', mode: 'edit', action: '/admin/pages/34/save', page: { id, name, page_id, lect: JSON.stringify(lect) } }),
    }), env);
    const form = await response.json() as any;
    expect(form.pointers).toEqual(list12);
    expect(form.pageId).toBe(12);
    expect(form.responseCustomSections[0]).toMatchObject({ refillScope: '9', refillOpen: true, refillValue: uuidOf(9) });
  });

  it('sends an eDM with links and a code that hold uuids', async () => {
    const cms = setup(ref);
    await sendEdmToGuest(new CmsClient(env), VIEWS, env as never, cms.find(9) as never, 7, 12, cms.find(34) as never);
    const { html } = send.mock.calls[0][0];
    const [event, list, guest] = [7, 12, 34].map(uuidOf);
    expect(html).toContain(`https://rsvp.test/rsvp/${event}/${list}/${guest}/${await signPayload('sign', `rsvp:${event}:${list}:${guest}`)}?edm=${uuidOf(9)}`);
    expect(html).toContain(`https://rsvp.test/unsubscribe/${list}/${guest}/${await signPayload('sign', `unsub:${list}:${guest}`)}`);
    expect(html).toContain(`https://door.test/checkin/${list}/${guest}/${await signPayload('sign', `${list}.${guest}`)}`);
    expect(html).toContain(await guestCheckinCode('sign', guest));
    await admin('/rsvp/12/guests/34/send', {});
    expect(cms.find(34)!.lect.sent_edm.map((row: { edm: string }) => row.edm)).toEqual([uuidOf(9)]);
  });

  it('prints the new code on tickets and badges', async () => {
    const cms = setup(ref, { 34: { plus_guests: '1' } }, [page(60, 'label', {}, 7)]);
    const ticket = await (await admin('/rsvp/12/guests/34/qrcode?json=1')).json() as any;
    const code = await guestCheckinCode('sign', uuidOf(34));
    expect(ticket.data.payload).toBe(code);
    expect(JSON.stringify(ticket.data)).toContain(await guestCheckinCode('sign', uuidOf(34), 0));
    expect(await (await admin(`/events/7/labels/60?list=12&guest=34&json=1`)).text()).toContain(code);
    expect(cms.writes).toEqual([]);
  });
});

it('makes the code that the check-in plugin reads', async () => {
  // The same value is in test/uuid-writes.test.ts of the check-in plugin.
  expect(await guestCheckinCode('events-secret', uuidOf(34))).toBe('EAU0190F3A27C1E7B3A9C4D000000000034:M:4DC0F9E9412F848D');
});

describe('on a CMS without uuids', () => {
  const old = envFor('old');
  it('keeps writing ids, links and codes as before', async () => {
    protocol = () => new Response('not found', { status: 404 });
    const cms = setup(String);
    await admin('/rsvp/12/guests/new', { name: 'Ada' }, old);
    expect(made(cms)[0].lect._pointers).toEqual({ event: '7', mail_list: '12' });
    const ticket = await (await admin('/rsvp/12/guests/34/qrcode?json=1', undefined, old)).json() as any;
    expect(ticket.data.payload).toBe(compactCheckinCode(12, 34));
    await sendEdmToGuest(new CmsClient(old), VIEWS, old as never, cms.find(9) as never, 7, 12, cms.find(34) as never);
    expect(send.mock.calls[0][0].html).toContain('https://rsvp.test/rsvp/7/12/34/');
  });

  it('is asked once in five minutes, and then again', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const url = envFor('upgraded');
      protocol = () => Response.json({ version: 1, modules: ['pages'] });
      setup(String);
      asked = 0;
      expect(await new CmsClient(url).refOf(7)).toBe('7');
      protocol = () => Response.json({ version: 1, modules: ['pages', 'uuids'] });
      expect(await new CmsClient(url).refOf(7)).toBe('7');
      expect(asked).toBe(1);
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);
      expect(await new CmsClient(url).refOf(7)).toBe(uuidOf(7));
      expect(asked).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not guess when the CMS cannot answer', async () => {
    protocol = () => new Response('', { status: 503 });
    const cms = setup(String);
    await expect(new CmsClient(envFor('down')).refOf(7)).rejects.toThrow();
    expect(cms.writes).toEqual([]);
  });
});
