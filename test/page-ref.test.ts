// Links, pointers and stored fields may name a page by id or by uuid.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import { deliveryCcHeaders, dispatchDueMailLists, type EdmEnv } from '../src/edm';
import worker from './signed-worker';
import { applyResponsePage } from '../src/submissions';
import { cmsDouble, FORMS, page, uuidOf } from './cms-double';

const VIEWS = { fetch: async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return readFile(fileURLToPath(new URL(`../views${pathname}`, import.meta.url).href), 'utf8').then((body) => new Response(body), () => new Response('', { status: 404 }));
} } as unknown as Fetcher;
const queued = vi.fn(async (..._mail: unknown[]) => undefined);
const env = {
  VIEWS, SERVICE_TOKEN_RSVP: 'r'.repeat(43), CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', PUBLIC_BASE_URL: 'https://rsvp.test', EMAIL_FROM: 'events@example.com', EMAIL_QUALITY_KEY: 'key',
  EMAIL: { send: queued }, MAIL_QUEUE: { send: queued, sendBatch: queued },
  EDM_QUEUE_PROGRESS: { getByName: () => ({ fetch: async (url: string) => url.endsWith('/status') ? Response.json({ status: 'new', next: 0, total: 0 }) : (queued(), Response.json({ status: 'complete', next: 1, total: 1 })) }) },
};
const plugin = worker as unknown as { fetch(request: Request, env: unknown): Promise<Response> };
const user = JSON.stringify({ id: 7, name: 'Admin', role: 'admin', permissions: [], pii_reveal: true });
const admin = (path: string, form?: Record<string, string> | Array<[string, string]>) => plugin.fetch(new Request(`https://events.test/__plugin/admin${path}`, {
  method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined,
  headers: { 'x-plugin-secret': 'secret', 'x-cms-user': user },
}), env);
const data = async (path: string) => (await (await admin(`${path}${path.includes('?') ? '&' : '?'}json=1`)).json() as { data: any }).data;
const hook = (name: string, id: unknown, page_type: string) => plugin.fetch(new Request(`https://events.test/__plugin/hooks/${name}`, {
  method: 'POST', body: JSON.stringify({ page: { id, page_type } }), headers: { 'x-plugin-secret': 'secret', 'content-type': 'application/json' },
}), env);
const client = () => new CmsClient(env);

/** Event 7 has lists 12 and 13. List 12 sends eDM 9. Guests 34 and 35 are on list 12, guest 36 on list 13. */
function setup(ref: (id: number) => string, change: Record<number, Record<string, any>> = {}, pages: ReturnType<typeof page>[] = []) {
  queued.mockClear();
  const guest = (id: number, list: number, extra: Record<string, unknown> = {}) => page(id, 'guest', {
    name: `Guest ${id}`, email: `guest${id}@example.com`, status: 'to be invited', ...extra,
    _pointers: { event: ref(7), mail_list: ref(list), ...(extra._pointers as object ?? {}) },
  }, list);
  const all = [
    page(7, 'event', { name: { en: 'Launch' } }),
    page(9, 'edm', { subject: { en: 'Hello' }, _pointers: { event: ref(7) } }, 7),
    page(10, 'edm', { subject: { en: 'Again' }, _pointers: { event: ref(7) } }, 7),
    page(12, 'mail_list', { _pointers: { event: ref(7), edm: ref(9) } }, 7),
    page(13, 'mail_list', { _pointers: { event: ref(7) } }, 7),
    guest(34, 12, { _pointers: { contact: ref(30) } }), guest(35, 12), guest(36, 13),
    page(30, 'contact', { first_name: { en: 'Alan' }, email: [{ email: 'alan@example.com' }] }),
    page(31, 'contact', { first_name: { en: 'Barbara' }, email: [{ email: 'barbara@example.com' }] }),
    ...pages,
  ];
  for (const [id, lect] of Object.entries(change)) {
    const target = all.find((candidate) => candidate.id === Number(id))!;
    target.lect = { ...target.lect, ...lect, _pointers: { ...target.lect._pointers, ...lect._pointers } };
  }
  return cmsDouble(all, (url) => {
    if (url.pathname.includes('/credits')) return Response.json({ ok: true, balance: 100, charged: 0 });
    if (url.pathname.endsWith('/ingest/submissions')) return Response.json({ scanned: 0, created: 0, more: false });
    // The delete of a list's guests goes through the host's children filter.
    return url.pathname.endsWith('/pages/delete-children') ? Response.json({ trashed: 1, done: true }) : undefined;
  });
}
const guestWrites = (cms: ReturnType<typeof setup>) => cms.writes.filter(({ path }) => !path.includes('publish'));
afterEach(() => vi.unstubAllGlobals());

describe.each(FORMS)('pages named by %s', (_name, ref) => {
  it('shows a guest list with its event, eDM and guests', async () => {
    setup(ref, { 34: { sent_edm: [{ edm: ref(9), date: '2026-12-01' }] } });
    const list = await data(`/rsvp/${ref(12)}`);
    expect(list.guests.map((row: { id: number; sent: boolean }) => [row.id, row.sent])).toEqual([[34, true], [35, false]]);
    expect(JSON.stringify(await data(`/events/${ref(7)}`))).toContain('mail_list 12');
  });

  it('changes a guest through a link, and refuses one of another list', async () => {
    const cms = setup(ref);
    expect((await admin(`/rsvp/${ref(12)}/guests/${ref(34)}/status`, { status: 'confirmed' })).status).toBeLessThan(400);
    expect(cms.find(34)!.lect.status).toBe('confirmed');
    expect((await admin(`/rsvp/${ref(12)}/guests/${ref(36)}/status`, { status: 'confirmed' })).status).toBe(404);
    expect(cms.find(36)!.lect.status).toBe('to be invited');
  });

  it('moves a guest to another list of the event', async () => {
    const cms = setup(ref);
    await admin(`/rsvp/${ref(12)}/guests/${ref(35)}/move`, { target_mail_list: ref(13) });
    expect(cms.find(35)!.lect._pointers.mail_list).toBe('13');
  });

  it('sends to the guests on screen, and never twice', async () => {
    const cms = setup(ref, { 34: { sent_edm: [{ edm: ref(9), date: '2026-12-01' }] } });
    await admin(`/rsvp/${ref(12)}/send-edm?quality=good&batch_id=b1`, { guest_ids: `${ref(34)},${ref(35)}` });
    expect(queued).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(queued.mock.calls)).toContain('guest35@example.com');
    expect(cms.find(35)!.lect.sent_edm.map((row: { edm: string }) => row.edm)).toEqual(['9']);
  });

  it('assigns an eDM to a list of its event', async () => {
    const cms = setup(ref);
    await admin(`/edm/${ref(10)}/assign-list`, { list_id: ref(13) });
    expect(cms.find(13)!.lect._pointers.edm).toBe('10');
  });

  it('queues a list whose time has come', async () => {
    const cms = setup(ref, { 12: { blast_datetime: '2026-01-01T00:00:00.000Z' } });
    await dispatchDueMailLists(client(), VIEWS, env as unknown as EdmEnv);
    expect(queued).toHaveBeenCalled();
    expect(cms.find(12)!.lect.blasted_at).toBeTruthy();
  });

  it('applies an answer to its own eDM, and closes only that one', async () => {
    const cms = setup(ref, { 34: {
      latest_response: { [ref(9)]: { status: 'declined' }, [ref(10)]: { status: 'confirmed' } },
      refill: [{ edm: ref(9) }, { edm: ref(10) }],
    } }, [page(50, 'rsvp_response', { status: 'confirmed', edm_id: ref(9), answers: {} }, 34)]);
    await applyResponsePage(client(), 50);
    const { latest_response, refill } = cms.find(34)!.lect;
    expect(Object.keys(latest_response).sort()).toEqual([ref(9), ref(10)].sort());
    expect(latest_response[ref(9)].status).toBe('confirmed');
    expect(refill).toEqual([{ edm: '10' }]);
  });

  it('finds the answer when the eDM is named the other way', async () => {
    const other = ref(9) === '9' ? uuidOf(9) : '9';
    const cms = setup(ref, { 34: { latest_response: { [ref(9)]: { status: 'declined' } }, refill: [{ edm: ref(9) }] } },
      [page(50, 'rsvp_response', { status: 'confirmed', edm_id: other, answers: {} }, 34)]);
    await applyResponsePage(client(), 50);
    expect(Object.keys(cms.find(34)!.lect.latest_response)).toEqual([ref(9)]);
    expect(cms.find(34)!.lect.refill).toEqual([]);
  });

  it('selects a main guest, and refuses the guest itself', async () => {
    const cms = setup(ref);
    const path = `/rsvp/${ref(12)}/guests/${ref(35)}/primary-guest`;
    expect((await admin(path, { primary_guest_id: ref(35), expected_primary_guest: '' })).status).toBe(400);
    expect((await admin(path, { primary_guest_id: ref(34), expected_primary_guest: '' })).status).toBe(302);
    expect(cms.find(35)!.lect.primary_guest).toBe('34');
  });

  it('keeps a companion that the RSVP answer manages', async () => {
    setup(ref, {
      34: { companion_links: [{ guest_id: ref(35), source_key: 'rsvp-plus-one-0', name: 'Guest 35' }] },
      35: { primary_guest: ref(34), _pointers: { primary_guest: ref(34) } },
    });
    const response = await admin(`/rsvp/${ref(12)}/guests/${ref(35)}/primary-guest`, { primary_guest_id: '', expected_primary_guest: ref(34) });
    expect(response.status).toBe(409);
  });

  it('adds a contact once, and removes it again', async () => {
    const cms = setup(ref);
    const guests = () => cms.writes.filter(({ method, path }) => method === 'POST' && path.startsWith('/pages')).flatMap(({ body }) => body.pages ?? (body.page_type ? [body] : []));
    await admin(`/rsvp/${ref(12)}/contacts/add`, [['contact_ids', '30'], ['contact_ids', uuidOf(30)], ['contact_ids', ref(31)]]);
    expect(guests().map(({ lect }: any) => lect._pointers.contact)).toEqual(['31']);
    await admin(`/rsvp/${ref(12)}/contacts/remove`, { contact_ids: '30' });
    expect(cms.find(34)).toBeUndefined();
    expect(cms.find(35)).toBeDefined();
  });

  it('shows each answer under its eDM in the guest editor', async () => {
    const cms = setup(ref, { 34: {
      latest_response: { [ref(9)]: { status: 'declined', submitted_at: '2026-12-02', 'rsvp-custom-meal': 'vegan' } },
      sent_edm: [{ edm: ref(10), date: '2026-12-01' }], refill: [{ edm: ref(9) }],
    } });
    const { lect, id, name, page_id } = cms.find(34)!;
    const response = await plugin.fetch(new Request('https://events.test/__plugin/edit?json=1', {
      method: 'POST', headers: { 'x-plugin-secret': 'secret', 'x-cms-user': user, 'content-type': 'application/json' },
      body: JSON.stringify({ pageType: 'guest', mode: 'edit', action: '/admin/pages/34/save', page: { id, name, page_id, lect: JSON.stringify(lect) } }),
    }), env);
    const form = await response.json() as any;
    const [section, ...others] = form.responseCustomSections;
    expect(others).toEqual([]);
    expect(section).toMatchObject({ edmId: '9', name: 'edm 9', refillScope: '9', refillOpen: true, previewHref: '/admin/plugins/events/rsvp/12/guests/34/preview?edm=9' });
    expect(JSON.stringify(form.activity)).toContain('edm 10');
  });

  it('previews the eDM that the link names', async () => {
    const cms = setup(ref);
    const response = await admin(`/rsvp/${ref(12)}/guests/${ref(34)}/preview?edm=${ref(10)}`);
    expect(response.status).toBe(200);
    expect(cms.reads.some((read) => read === `/pages/${ref(10)}`)).toBe(true);
  });

  it('deletes only the chosen list with its guests', async () => {
    const cms = setup(ref);
    await admin(`/events/${ref(7)}/delete-guest-lists`, [['ids', ref(13)], ['ids', uuidOf(13)]]);
    expect(cms.find(13)).toBeUndefined();
    expect(cms.find(12)).toBeDefined();
  });

  it('lists all guests of the event under their lists', async () => {
    setup(ref);
    expect((await data(`/events/${ref(7)}/all-guests`)).guests.map((row: { id: number }) => row.id).sort()).toEqual([34, 35, 36]);
  });

  it('matches an imported row to the guest of the same contact', async () => {
    const cms = setup(ref);
    for (const contact of ['30', uuidOf(30)]) {
      await admin(`/rsvp/${ref(12)}/import/confirm`, { mode: 'new_and_update', csv: `contact_id,name,organization\n${contact},Alan T,Acme\n` });
    }
    expect(cms.find(34)!.lect.organization).toBeTruthy();
    expect(cms.writes.some(({ method, path, body }) => method === 'POST' && path.startsWith('/pages') && JSON.stringify(body).includes('"guest"'))).toBe(false);
  });

  it('archives an event into its linked contacts and trashes its answers', async () => {
    const cms = setup(ref, { 35: { _pointers: { contact: '30' } }, 36: { _pointers: { contact: ref(31) } } },
      [page(50, 'rsvp_response', { event_id: ref(7) }, 34), page(51, 'rsvp_response', { event_id: ref(8) }, 34)]);
    await admin(`/events/${ref(7)}/archive`, { action: 'apply' });
    // Guests 34 and 35 name one contact, so both entries must be kept.
    expect(cms.find(30)!.lect.event_history.map((row: { _guest: string }) => row._guest)).toEqual(['12/34', '12/35']);
    expect(cms.find(31)!.lect.event_history).toHaveLength(1);
    expect(cms.writes.filter(({ method, path }) => method === 'POST' && path === '/pages/delete-batch').flatMap(({ path, body }) => body?.ids ?? path)).toEqual([50]);
  });

  it('opens a label with the guests of the chosen list', async () => {
    setup(ref, {}, [page(60, 'label', {}, 7)]);
    const label = await data(`/events/${ref(7)}/labels/${ref(60)}?list=${ref(12)}&guest=${ref(34)}`);
    expect(label.guests.map((row: { id: number }) => row.id)).toEqual([34, 35]);
  });

  it('converts a registration through its link', async () => {
    const cms = setup(ref, { 13: { type: 'adhoc' } }, [page(70, 'rsvp_registration', { name: 'Edsger', email: 'e@example.com' }, 7)]);
    await admin(`/events/${ref(7)}/registrations/${ref(70)}/convert`, {});
    expect(cms.find(70)!.lect.converted_guest_id).toBeTruthy();
  });

  it('applies an answer that a hook announces', async () => {
    const cms = setup(ref, {}, [page(50, 'rsvp_response', { status: 'confirmed', answers: {} }, 34)]);
    await hook('submission', ref(50), 'rsvp_response');
    expect(cms.find(50)!.lect.applied_guest_id).toBe('34');
  });

  it('copies the assistants of the linked contact', async () => {
    const cms = setup(ref, { 9: { cc_enable: 'yes' } });
    await expect(deliveryCcHeaders(client(), cms.find(9) as never, cms.find(34) as never)).resolves.toBeDefined();
    expect(cms.reads).toContain(`/pages/${ref(30)}`);
  });
});

describe('a uuid that names no page', () => {
  const unknown = uuidOf(999);
  it.each([`/rsvp/${unknown}`, `/rsvp/12/guests/${unknown}/qrcode`, `/events/${unknown}`, `/events/7/labels/${unknown}`])('is not found: %s', async (path) => {
    setup(String);
    expect((await admin(path)).status).toBe(404);
  });

  it('does not clear the eDM of a list', async () => {
    const cms = setup(String);
    await admin('/rsvp/12/edm', { edm_id: unknown });
    expect(cms.find(12)!.lect._pointers.edm).toBe('9');
  });

  it('is not read as the number it starts with', async () => {
    const cms = setup(String, {}, [page(190, 'rsvp_response', { status: 'confirmed', answers: {} }, 34)]);
    await hook('submission', unknown, 'rsvp_response');
    expect(guestWrites(cms)).toEqual([]);
  });

  it('stops an email whose contact is missing', async () => {
    const cms = setup(String, { 9: { cc_enable: 'yes' }, 34: { cc: 'old@example.com', _pointers: { contact: unknown } } });
    await expect(deliveryCcHeaders(client(), cms.find(9) as never, cms.find(34) as never)).rejects.toThrow();
  });
});
