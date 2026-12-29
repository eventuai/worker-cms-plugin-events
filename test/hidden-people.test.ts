// The CMS sends `***` for names, emails and phones it hides from plugins. Every
// hidden person then looks the same, so nothing may match, copy or mail them.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import manifest from '../src/manifest.json';

const plugin = worker as unknown as { fetch(request: Request, env: Record<string, unknown>): Promise<Response> };
const VIEWS = {
  async fetch(input: RequestInfo | URL) {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    try { return new Response(await readFile(fileURLToPath(new URL(`../views${path}`, import.meta.url).href), 'utf8')); } catch { return new Response('', { status: 404 }); }
  },
} as unknown as Fetcher;

const queued = vi.fn();
const env = {
  EMAIL_QUALITY_KEY: 'test-key', VIEWS, CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', PUBLIC_BASE_URL: 'https://rsvp.test', EMAIL_FROM: 'events@example.com',
  EMAIL: { send: queued }, MAIL_QUEUE: { send: queued, sendBatch: queued },
  EDM_QUEUE_PROGRESS: { getByName: () => ({ fetch: async (url: string) => url.endsWith('/status') ? Response.json({ status: 'new', next: 0, total: 0 }) : (queued(), Response.json({ status: 'complete', next: 2, total: 2 })) }) },
};

type Page = { id: number; page_type: string; name: string; page_id?: number; lect: Record<string, unknown> };
/** What the CMS stores; `hide` shows it the way the CMS sends it to a plugin. */
const people = (hide: boolean | string[]): Page[] => {
  const shown = (type: string) => (text: string) => (Array.isArray(hide) ? hide.includes(type) : hide) ? '***' : text;
  const value = shown('guest'), contact = shown('contact'), registration = shown('rsvp_registration'), quality = shown('email_quality');
  const guest = (id: number, name: string) => ({
    id, page_type: 'guest', name: value(name), page_id: 8,
    lect: { name: value(name), email: value(`${name.toLowerCase()}@example.com`), status: 'to be invited', _pointers: { event: '7', mail_list: '8' } },
  });
  return [
    { id: 7, page_type: 'event', name: 'Launch', lect: {} },
    { id: 8, page_type: 'mail_list', name: 'Adhoc', page_id: 7, lect: { type: 'adhoc', _pointers: { event: '7', edm: '9' } } },
    { id: 9, page_type: 'edm', name: 'Invite', page_id: 7, lect: { subject: { en: 'Hello' }, _pointers: { event: '7' } } },
    guest(20, 'Ada'), guest(21, 'Grace'),
    { id: 30, page_type: 'contact', name: contact('Alan'), lect: { first_name: contact('Alan'), email: [{ email: contact('alan@example.com') }] } },
    { id: 40, page_type: 'rsvp_registration', name: registration('Edsger'), page_id: 7, lect: { name: registration('Edsger'), email: registration('edsger@example.com') } },
    { id: 50, page_type: 'email_quality', name: quality('Email quality record'), lect: { email: quality('ada@example.com'), status: 'verified' } },
  ];
};

/** Serves the pages and returns the writes that reached people, lists or credits. */
function stub(hide: boolean | string[]): string[] {
  const writes: string[] = [];
  const rows = people(hide);
  let next = 100;
  queued.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const id = Number(url.pathname.match(/\/pages\/(\d+)$/)?.[1]);
    if (method === 'GET' && id) return Response.json({ page: rows.find((row) => row.id === id) });
    if (method === 'GET') {
      const pages = rows.filter((row) => row.page_type === url.searchParams.get('page_type'));
      return Response.json({ pages, total: pages.length, limits: [] });
    }
    // The event's own archive flags are not about people.
    if (id !== 7) writes.push(`${method} ${url.pathname.replace('/__cms', '')}`);
    const page = (input: object) => ({ id: next += 1, uuid: `u${next}`, name: '', lect: {}, ...input });
    if (body.pages) return Response.json({ pages: body.pages.map(page), errors: [], published: [] });
    return Response.json({ page: page(body), pages: [], published: body.ids ?? [], errors: [], ok: true });
  }));
  return writes;
}

const user = JSON.stringify({ id: 7, name: 'Admin', role: 'admin', permissions: [], pii_reveal: true });
const send = (path: string, form?: Record<string, string>) => plugin.fetch(new Request(`https://events.test/__plugin/admin${path}`, {
  headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': user, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
  ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
}), env);
const said = async (response: Response) => new URL(response.headers.get('location') ?? '/', 'https://cms.test').searchParams.get('flash') ?? await response.text();

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['converting a registration', '/events/7/registrations/40/convert', {}],
  ['removing duplicates', '/rsvp/8/dedupe', {}],
  ['adding contacts as guests', '/rsvp/8/contacts/add', { contact_ids: '30' }],
  ['importing rows that only name and email can match', '/rsvp/8/import/confirm', { mode: 'new_and_update', csv: 'name,email\nAda,ada@example.com\n' }],
  ['importing a contact by its ID alone', '/rsvp/8/import/confirm', { mode: 'new_and_update', csv: 'contact\n30\n' }],
  ['emailing one guest', '/rsvp/8/guests/20/send', {}],
  ['emailing the guests on screen', '/rsvp/8/send-edm?quality=good&batch_id=b1', { guest_ids: '20,21' }],
  ['emailing a whole list', '/edm/9/send-list', { list_id: '8', batch_id: 'b1' }],
  ['merging guests into contacts', '/events/7/archive', { action: 'apply' }],
])('changes, charges and sends nothing when people are hidden: %s', async (_, path, form) => {
  const writes = stub(true);
  const message = await said(await send(path, form));
  expect(message).toMatch(/the CMS hides/i);
  expect(writes).toEqual([]);
  expect(queued).not.toHaveBeenCalled();
});

it.each([
  ['guests while converting a registration', 'guest', '/events/7/registrations/40/convert', {}],
  ['guests while adding contacts', 'guest', '/rsvp/8/contacts/add', { contact_ids: '30' }],
  ['contacts while archiving', 'contact', '/events/7/archive', { action: 'apply' }],
  ['email quality records while sending', 'email_quality', '/rsvp/8/send-edm?quality=good&batch_id=b1', { guest_ids: '20,21' }],
])('changes and sends nothing when only some types are approved, hiding %s', async (_, type, path, form) => {
  const writes = stub([type]);
  expect(await said(await send(path, form))).toMatch(/the CMS hides/i);
  expect(writes).toEqual([]);
  expect(queued).not.toHaveBeenCalled();
});

it('emails the real addresses once they are shown', async () => {
  stub(false);
  await send('/rsvp/8/guests/20/send', {});
  expect(queued.mock.calls.map(([mail]) => mail.to)).toEqual(['ada@example.com']);
  stub(false);
  await send('/edm/9/send-list', { list_id: '8', batch_id: 'b1' });
  expect(queued).toHaveBeenCalled();
});

it('asks for the real names and emails it needs', () => {
  expect(manifest.capabilities).toEqual(['publish:trigger', 'reveal:guest', 'reveal:contact', 'reveal:rsvp_registration', 'reveal:email_quality']);
});

it('still works on people the CMS shows', async () => {
  for (const [path, form, expected] of [
    ['/events/7/registrations/40/convert', {}, 'POST /pages'],
    ['/rsvp/8/contacts/add', { contact_ids: '30' }, 'POST /pages/batch'],
    ['/rsvp/8/import/confirm', { mode: 'new_and_update', csv: 'name,email\nAlan,alan@example.com\n' }, /^POST \/pages/],
  ] as const) {
    const writes = stub(false);
    expect(await said(await send(path, form))).not.toMatch(/the CMS hides/i);
    expect(writes).toEqual(expect.arrayContaining([expected instanceof RegExp ? expect.stringMatching(expected) : expected]));
  }
});

it('imports into a hidden list when every row has a number of its own', async () => {
  const writes = stub(true);
  expect(await said(await send('/rsvp/8/import/confirm', { mode: 'new_and_update', csv: 'name,email,source_no\nAlan,alan@example.com,A-1\n' }))).not.toMatch(/the CMS hides/i);
  expect(writes.some((write) => write.startsWith('POST /pages'))).toBe(true);
});

it.each([
  ['no guest ID', true, 'name,email,organization\n***,***,NewCo\n'],
  ['a guest ID that is not on the list', true, 'id,name,email,organization\n999,***,***,NewCo\n'],
  ['a new Source No.', true, 'name,email,source_no,organization\n***,***,A-9,NewCo\n'],
  ['a list the CMS shows', false, 'name,email\n***,***\n'],
])('never takes *** in an import file for a person: %s', async (_, hide, csv) => {
  const writes = stub(hide);
  expect(await said(await send('/rsvp/8/import/confirm', { mode: 'new_and_update', csv }))).toMatch(/instead of a name or email/i);
  expect(writes).toEqual([]);
});

it('updates the right hidden guest when a row with *** has their guest ID', async () => {
  const writes = stub(true);
  await send('/rsvp/8/import/confirm', { mode: 'new_and_update', csv: 'id,name,email,organization\n21,***,***,NewCo\n' });
  expect(writes).toEqual(['PATCH /pages/batch']);
  const patch = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PATCH')!;
  expect(JSON.parse(String(patch[1]!.body)).pages).toEqual([{ id: 21, lect: { organization: 'NewCo' } }]);
});

it('offers only archiving without a merge when guests are hidden', async () => {
  stub(true);
  const page = await (await send('/events/7/archive')).json() as { hidden: boolean; tiles: unknown[]; sections: unknown[] };
  expect(page).toMatchObject({ hidden: true, tiles: [], sections: [] });
  stub(false);
  expect(await (await send('/events/7/archive')).json()).toMatchObject({ hidden: false, guestTotal: 2 });
});

it('labels emails as personal data, and leaves phones unlabelled', () => {
  const labels = manifest.contentTypes.sensitiveFields;
  const email = { class: 'pii', search: 'exact+ngram', kind: 'email' };
  expect(labels).toEqual({
    guest: { fields: { email } },
    mail_preview_list: { fields: { 'user[*].email': email } },
    rsvp_registration: { fields: { email } },
  });
});
