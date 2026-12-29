import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { utils, write } from 'xlsx';
import worker from './signed-worker';
import { explicitGuestMatch, storedSourceNo, validateSourceNumbers } from '../src/guest-import-identity';
import { readImportSheets, sheetObjects } from '../src/import-upload';
import type { CmsPage, CmsPageInput } from '../src/cms';
import { renderView } from '../src/templates/liquid';

const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', VIEWS: { async fetch(input: RequestInfo | URL) {
  try { return new Response(await readFile(fileURLToPath(new URL(`../views${new URL(String(input)).pathname}`, import.meta.url).href), 'utf8')); }
  catch { return new Response('not found', { status: 404 }); }
} } as Fetcher };
function incoming(source = '', extra: Record<string, string> = {}) { return { id: null, name: 'Person', values: { source_no: source, ...extra }, custom: {} }; }
function guest(id: number, source: string, name = 'Original', email = 'old@example.com'): CmsPage {
  return { uuid: `guest-${id}`, slug: `guest-${id}`, weight: 0, start: null, end: null, timezone: null, created_at: '', updated_at: '', id, name, page_type: 'guest', page_id: 8, lect: { source_no: source, email, _pointers: { mail_list: '8', event: '7' }, response: [{ status: 'confirmed', date: '2026-11-01' }], checkin: [{ status: 'checked-in', date: '2026-11-02' }] } };
}
function setup(initial = [guest(11, '001')]) {
  const base = { uuid: '', slug: '', weight: 0, start: null, end: null, timezone: null, page_id: null, created_at: '', updated_at: '' };
  const pages: CmsPage[] = [
    { ...base, id: 7, page_type: 'event', name: 'Launch', lect: {} },
    { ...base, id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }, ...structuredClone(initial),
    { ...base, id: 200, page_type: 'contact', name: 'Contact Person', lect: { first_name: { en: 'Contact' }, last_name: { en: 'Person' }, email: [{ email: 'contact@example.com' }] } },
  ];
  const writes: Array<{ method: string; body: CmsPageInput & { pages?: CmsPageInput[] } }> = [];
  let next = 1000;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); const method = init?.method || 'GET';
    if (method !== 'GET') {
      const body = JSON.parse(String(init?.body)) as CmsPageInput & { pages?: CmsPageInput[] }; writes.push({ method, body });
      if (url.pathname === '/__cms/pages/batch' && method === 'PATCH') {
        const updated = body.pages!.map(input => { const p = pages.find(p => p.id === input.id)!; p.lect = { ...p.lect, ...input.lect }; return p; });
        return Response.json({ updated, errors: [] });
      }
      if (url.pathname === '/__cms/pages/batch') {
        const created = body.pages!.map(p => ({ ...base, page_type: p.page_type || 'guest', name: p.name || '', lect: p.lect || {}, ...p, parent_id: p.parent_id == null ? null : Number(p.parent_id), id: next++ })); pages.push(...created); return Response.json({ pages: created, errors: [] });
      }
      if (method === 'PUT') {
        const p = pages.find(p => String(p.id) === url.pathname.split('/').pop()); Object.assign(p!, { ...body, lect: { ...p!.lect, ...body.lect } }); return Response.json({ page: p });
      }
      const created: CmsPage = { ...base, page_type: body.page_type || 'guest', name: body.name || '', lect: body.lect || {}, ...body, parent_id: body.parent_id == null ? null : Number(body.parent_id), id: next++ }; pages.push(created); return Response.json({ page: created });
    }
    if (url.pathname === '/__cms/pages') {
      let found = pages.filter(p => p.page_type === url.searchParams.get('page_type'));
      const key = url.searchParams.get('pointer_key'); const values = (url.searchParams.get('pointer_values') || url.searchParams.get('pointer_value') || '').split(',');
      if (key) found = found.filter(p => values.includes(String((p.lect._pointers as Record<string, unknown> | undefined)?.[key])));
      if (url.searchParams.has('ids')) found = found.filter(p => url.searchParams.get('ids')!.split(',').includes(String(p.id)));
      return Response.json({ pages: found, total: found.length });
    }
    const p = pages.find(p => `/__cms/pages/${p.id}` === url.pathname);
    return p ? Response.json({ page: p }) : new Response('not found', { status: 404 });
  }));
  return { pages, writes };
}
function request(path: string, form: FormData | URLSearchParams, user = '1') { return new Request(`https://events.test/__plugin/admin${path}?json=1`, { method: 'POST', headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: user, pii_reveal: true }) }, body: form }); }
function workbook(sheets: Record<string, unknown[][]>, bookType: 'xlsx' | 'xls' = 'xlsx'): File {
  const wb = utils.book_new(); for (const [name, rows] of Object.entries(sheets)) utils.book_append_sheet(wb, utils.aoa_to_sheet(rows), name);
  return new File([write(wb, { type: 'array', bookType })], `test.${bookType}`);
}
function upload(file: File) { const form = new FormData(); form.set('file', file); return form; }
afterEach(() => vi.unstubAllGlobals());

describe('Source No. identity safety', () => {
  it('reads old admin-response storage and rejects conflicting aliases', () => {
    expect(storedSourceNo({ latest_response: { admin: { 'rsvp-custom-source-no': '001' } } })).toBe('001');
    expect(() => storedSourceNo({ source_no: 'A', rsvp_custom_source_no: 'B' })).toThrow(/Conflicting/);
    expect(() => validateSourceNumbers([incoming('001'), incoming('001')])).toThrow(/more than once/);
  });
  it('matches source before mutable name/email, but rejects inconsistent explicit identities', () => {
    const pages = [guest(11, 'A'), guest(12, 'B')] as CmsPage[];
    expect(explicitGuestMatch(incoming('A'), pages)?.id).toBe(11);
    expect(() => explicitGuestMatch({ ...incoming('A'), id: 12 }, pages)).toThrow(/different guests/);
    expect(() => explicitGuestMatch({ ...incoming('B'), id: 11 }, pages)).toThrow();
    expect(() => explicitGuestMatch(incoming('A'), [...pages, guest(13, 'A')] as CmsPage[])).toThrow(/multiple guests/);
  });
  it('updates a source-matched name/email without touching history and re-imports as a no-op', async () => {
    const f = setup();
    const csv = 'name,email,source_no\nRenamed,new@example.com,001\n';
    const run = () => worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv, mode: 'new_and_update' })), env);
    expect((await run()).status).toBe(302);
    expect(f.pages.find(p => p.id === 11)).toMatchObject({ name: 'Renamed', lect: { source_no: '001', email: 'new@example.com', response: [{ status: 'confirmed' }], checkin: [{ status: 'checked-in' }] } });
    const count = f.writes.length; expect((await run()).status).toBe(302); expect(f.writes).toHaveLength(count);
  });
  it('keeps people with a shared email but different source numbers separate', async () => {
    const f = setup([guest(11, 'A', 'Original', 'shared@example.com')]);
    await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv: 'name,email,source_no\nOther,shared@example.com,B\n' })), env);
    expect(f.pages.filter(p => p.page_type === 'guest')).toHaveLength(2);
  });
  it('rejects duplicate source numbers in both preview and confirmation before any writes', async () => {
    const f = setup(); const csv = 'name,source_no\nA,001\nB,001\n';
    const preview = await worker.fetch(request('/rsvp/8/import', upload(new File([csv], 'test.csv'))), env);
    expect(JSON.stringify(await preview.json())).toContain('more than once');
    const result = await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv })), env);
    expect(JSON.stringify(await result.json())).toContain('more than once'); expect(f.writes).toHaveLength(0);
  });
  it('checks every event list before creating an earlier new list', async () => {
    const f = setup();
    const csv = 'guest_list_name,name,id,source_no\nNew List,New,,NEW\nVIP,Wrong,11,BAD\n';
    const result = await worker.fetch(request('/events/7/import/confirm', new URLSearchParams({ csv })), env);
    expect(JSON.stringify(await result.json())).toContain('conflicting'); expect(f.writes).toHaveLength(0);
  });
});

describe('multi-list workbooks', () => {
  it.each(['xlsx', 'xls'] as const)('decodes %s with independent sheet headers, explicit row lists and formatted text IDs', async type => {
    const f = setup([]);
    const file = workbook({
      'Workbook VIP': [['Report title'], ['First Name', 'Last Name', 'Source No.'], ['Ada', 'Lovelace', '0001']],
      'Other sheet': [['guest_list_name', 'name', 'contact_id', 'source_no'], ['Staff', 'Grace', '', '0001'], ['Staff', '', '200', '0002'], ['Guests', 'Lin', '', '0003']],
    }, type);
    const preview = await worker.fetch(request('/events/7/import', upload(file)), env);
    const payload = await preview.json() as { data: { csv: string; groups: Array<{ listName: string; total: number }> } };
    const data = payload.data;
    expect(data, JSON.stringify(data)).toHaveProperty('groups');
    expect(data.groups).toEqual(expect.arrayContaining([expect.objectContaining({ listName: 'Workbook VIP', listState: 'new', total: 1, newCount: 1, updateCount: 0, unchangedCount: 0 }), expect.objectContaining({ listName: 'Staff', total: 2 })]));
    expect(f.writes).toHaveLength(0);
    expect((await worker.fetch(request('/events/7/import/confirm', new URLSearchParams({ csv: data.csv })), env)).status).toBe(302);
    const imported = f.pages.filter(p => p.page_type === 'guest');
    expect(imported).toHaveLength(4); expect(imported.map(p => p.name)).toContain('Contact Person');
    expect(imported.filter(p => p.lect.source_no === '0001')).toHaveLength(2);
  });
  it('rejects blank explicit list names, duplicate normalized headers and malformed CSV', async () => {
    const f = setup([]);
    const response = await worker.fetch(request('/events/7/import', upload(workbook({ Sheet: [['guest_list_name', 'name'], ['', 'Ada']] }))), env);
    expect(JSON.stringify(await response.json())).toContain('missing its guest list name'); expect(f.writes).toHaveLength(0);
    expect(() => sheetObjects({ name: 'Sheet', rows: [['Source No.', 'source_no'], ['A', 'B']] })).toThrow(/duplicate/);
    await expect(readImportSheets(new File(['name\n"unterminated'], 'test.csv'))).rejects.toThrow(/unclosed/);
  });
});

it.each(['/rsvp/8/import', '/events/7/import'])('previews and applies only the changed color on %s without replacing the page name', async path => {
  const stored = guest(11, '001', 'Dr. Ada Lovelace');
  Object.assign(stored.lect, { name: { en: stored.name }, first_name: { en: 'Ada' }, prefix: 'Dr.', display_name: 'Ada Lovelace', color_tag: 'blue' });
  const f = setup([stored]);
  const file = workbook({ VIP: [
    ['ID', 'Source No.', 'Guest List Name', 'Prefix', 'First Name', 'Last Name', 'Color'],
    ['11', '001', 'VIP', 'Dr.', 'Ada', '', 'Red'],
  ] });
  const preview = await worker.fetch(request(path, upload(file)), env);
  const { data } = await preview.json() as { data: { csv: string; guests?: unknown[]; groups?: Array<{ guests: unknown[] }> } };
  expect(data.guests ?? data.groups?.[0].guests).toEqual([{
    name: 'Dr. Ada Lovelace', email: 'old@example.com', state: 'update',
    changes: [{ label: 'Color tag', from: 'blue', to: 'red', add: false }],
  }]);
  expect(f.writes).toHaveLength(0);
  expect((await worker.fetch(request(`${path}/confirm`, new URLSearchParams({ csv: data.csv })), env)).status).toBe(302);
  expect(f.writes).toEqual([{ method: 'PATCH', body: { pages: [{ id: 11, lect: { color_tag: 'red' } }] } }]);
  expect(f.pages.find(p => p.id === 11)).toMatchObject({ name: stored.name, lect: { name: { en: stored.name }, display_name: 'Ada Lovelace' } });
});

it('accepts ID-only color updates and rejects an ID absent from the target list', async () => {
  const f = setup();
  const file = (id: string) => workbook({ VIP: [['ID', 'Color tag'], [id, 'purple']] });
  const unknown = await worker.fetch(request('/events/7/import', upload(file('99'))), env);
  expect(JSON.stringify(await unknown.json())).toContain('Guest ID 99 was not found');
  const preview = await worker.fetch(request('/events/7/import', upload(file('11'))), env);
  const { data } = await preview.json() as { data: { csv: string } };
  expect(f.writes).toHaveLength(0);
  expect((await worker.fetch(request('/events/7/import/confirm', new URLSearchParams({ csv: data.csv })), env)).status).toBe(302);
  expect(f.writes).toEqual([{ method: 'PATCH', body: { pages: [{ id: 11, lect: { color_tag: 'purple' } }] } }]);
});

it('retains alternate per-sheet name/email columns and Chinese-only guest identities', async () => {
  const f = setup([]);
  const file = workbook({
    English: [['Full Name', 'Primary Email', 'Source No.'], ['First Person', 'first@example.com', '001']],
    Others: [['name', 'email', 'source_no', 'zh_hant_name'], ['Second Person', 'second@example.com', '002', ''], ['', 'chinese@example.com', '003', '陳大文']],
  });
  const response = await worker.fetch(request('/events/7/import', upload(file)), env);
  const { data } = await response.json() as { data: { csv: string } };
  expect((await worker.fetch(request('/events/7/import/confirm', new URLSearchParams({ csv: data.csv })), env)).status).toBe(302);
  expect(f.pages.filter(page => page.page_type === 'guest')).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'First Person', lect: expect.objectContaining({ email: 'first@example.com' }) }),
    expect.objectContaining({ name: '陳大文', lect: expect.objectContaining({ zh_hant_name: '陳大文' }) }),
  ]));
});

it('preserves Excel display formatting for numeric source numbers', async () => {
  const sheet = utils.aoa_to_sheet([['Name', 'Source No.'], ['Ada', 1]]);
  sheet.B2.z = '0000';
  const wb = utils.book_new(); utils.book_append_sheet(wb, sheet, 'Guests');
  const file = new File([write(wb, { type: 'array', bookType: 'xlsx' })], 'formatted.xlsx');
  const sheets = await readImportSheets(file);
  expect(sheetObjects(sheets[0])[0].source_no).toBe('0001');
});

it.each(['/rsvp/8/import', '/events/7/import'])('uses Import / Export to review and stage %s', async path => {
  const f = setup();
  const sessions = new Map<string, string>();
  const readWorkbook = vi.fn(async (name: string, data: ArrayBuffer) => ({
    sheets: await readImportSheets(new File([data], name)),
  }));
  const importId = crypto.randomUUID();
  const shared = {
    ...env,
    IMPORT_FILES: {
      readWorkbook,
      async stageSource(scope: object, csv: string) {
        sessions.set(JSON.stringify(scope), csv);
        return importId;
      },
      async readSource(scope: object, id: string) {
        return id === importId ? sessions.get(JSON.stringify(scope)) ?? null : null;
      },
    },
  };
  const file = workbook({ VIP: [['ID', 'Color'], ['11', 'purple']] });
  const preview = await worker.fetch(request(path, upload(file)), shared);
  const { data } = await preview.json() as { data: { importId: string; csv?: string } };
  expect(data).toMatchObject({ importId });
  expect(data).not.toHaveProperty('csv');
  expect(readWorkbook).toHaveBeenCalledOnce();
  const confirm = (target: string, fields: Record<string, string>, user = '1') =>
    worker.fetch(request(`${target}/confirm`, new URLSearchParams(fields), user), shared);
  const wrongTarget = path.startsWith('/rsvp') ? '/events/7/import' : '/rsvp/8/import';
  for (const denied of [
    await confirm(path, { csv: 'id,color\n11,red' }),
    await confirm(wrongTarget, { import_id: importId }),
    await confirm(path, { import_id: importId }, '2'),
  ]) {
    expect(JSON.stringify(await denied.json())).toContain('review is missing or expired');
  }
  expect(f.writes).toHaveLength(0);
  const applied = await confirm(path, { import_id: importId, csv: 'id,color\n11,red' });
  expect(applied.status).toBe(302);
  expect(f.writes).toEqual([{ method: 'PATCH', body: { pages: [{ id: 11, lect: { color_tag: 'purple' } }] } }]);
});

describe('legacy guest-list CSV columns', () => {
  const header = 'guest_list_name,id,name,picture,not_send,max_main_checkin,contact_id,no,status,prefix,nationality,prefer_language,zh_hant_name,zh_hans_name,first_name,last_name,company,job_title,primary_email,cc_email,phone,wechat,remarks,plus_guests,total_guests,color,qrcode,checkin_remark,qrcode_remark,primary_guest,rsvp_status,checkin_status,checkin_date,checkin_message,qrcode_label,plus_one_qrcode_label,plus_one_2_qrcode_label';
  const row = (label = 'Mrs. Doe') => `VIP,,John Doe,https://img.test/j.png,true,="1",,,To be invited,Mr.,Chinese,,,,John,Doe,Acme,CEO,john@example.com,,="+85212345678",jdoe,,="1",,blue,,Chairman of Acme,Desk B,,,undo-main-attendee,"2026-10-29T10:29:39.987Z, 2026-10-29T10:29:43.345Z","checked-in, undid",Mr. John Doe,${label},`;

  it('previews, stores, re-imports as a no-op and exports the legacy-only fields', async () => {
    const f = setup([]);
    const csv = `${header}\n${row()}\n`;
    const preview = await worker.fetch(request('/events/7/import', upload(new File([csv], 'legacy.csv'))), env);
    const changes = JSON.stringify(await preview.json());
    for (const text of ['Nationality', 'Chinese', 'WeChat', 'jdoe', 'Pause email sends', 'Check-in remark', 'Chairman of Acme', 'QR code label', 'Plus guest 1 QR code label', 'Mrs. Doe', 'Max main check-ins']) expect(changes).toContain(text);
    expect(f.writes).toHaveLength(0);

    const confirm = () => worker.fetch(request('/events/7/import/confirm', new URLSearchParams({ csv })), env);
    expect((await confirm()).status).toBe(302);
    const created = f.pages.find(p => p.page_type === 'guest')!;
    expect(created.lect).toMatchObject({
      prefix: 'Mr.', nationality: 'Chinese', wechat: 'jdoe', picture: 'https://img.test/j.png', not_send: 'yes', max_main_checkin: '1',
      checkin_remark: 'Chairman of Acme', qrcode_remark: 'Desk B', qrcode_label: 'Mr. John Doe', color_tag: 'blue', organization: 'Acme',
      plus_one_qrcode: [{ label: 'Mrs. Doe' }],
    });
    // An undone check-in in the legacy log is not a check-in.
    expect(created.lect.checkin).toBeUndefined();
    const writes = f.writes.length;
    expect((await confirm()).status).toBe(302);
    expect(f.writes).toHaveLength(writes);

    const exported = await (await worker.fetch(new Request('https://events.test/__plugin/admin/events/7/export', { headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: '1', pii_reveal: true }) } }), env)).text();
    const [exportHeader, exportRow] = exported.split('\n');
    expect(exportHeader).toContain('"guest_list_name"');
    for (const column of ['contact_id', 'prefix', 'nationality', 'wechat', 'color_tag', 'not_send', 'checkin_remark', 'qrcode_label', 'plus_one_qrcode_label']) expect(exportHeader).toContain(`"${column}"`);
    expect(exportRow).toContain('"Chairman of Acme"');
    expect(exportRow).toContain('"Mrs. Doe"');
    // The export reads back as unchanged.
    const reimport = await worker.fetch(request('/events/7/import', upload(new File([exported], 'export.csv'))), env);
    expect((await reimport.json() as { data: { updateCount: number; newCount: number } }).data).toMatchObject({ newCount: 0, updateCount: 0 });
  });

  it('updates only a changed plus-guest label and keeps other companion data', async () => {
    const existing = guest(11, '');
    existing.name = 'Mr. John Doe';
    existing.lect = { ...existing.lect, email: 'john@example.com', plus_one_qrcode: [{ label: 'Old', extra: 'keep' }, { label: 'Second' }] };
    const f = setup([existing]);
    const csv = 'name,primary_email,plus_one_qrcode_label,plus_one_2_qrcode_label\nMr. John Doe,john@example.com,New,\n';
    expect((await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv })), env)).status).toBe(302);
    const patch = f.writes.find(w => w.method === 'PATCH')!;
    expect(patch.body.pages![0].lect).toEqual({ plus_one_qrcode: [{ label: 'New', extra: 'keep' }, { label: 'Second' }] });
  });

  it('rejects an unrecognised not_send value before writing', async () => {
    const f = setup([]);
    const result = await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv: 'name,not_send\nAda,maybe\n' })), env);
    expect(JSON.stringify(await result.json())).toContain('not_send');
    expect(f.writes).toHaveLength(0);
  });
});

describe('import pass time budget', () => {
  it('hands back an auto-continuing progress page before a slow host times the request out', async () => {
    const f = setup([]);
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const inner = globalThis.fetch;
    // Each host call takes 1.5s, like a slow self-hosted CMS behind a tunnel.
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => { now += 1_500; return inner(input, init); });
    const csv = `name\n${Array.from({ length: 200 }, (_, i) => `Guest ${i}`).join('\n')}\n`;
    const start = now;
    const response = await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv })), env);
    const body = await response.json() as { template: string; data: { auto: boolean; createdCount: number } };
    expect(body.template).toBe('guest-import-progress');
    expect(body.data.auto).toBe(true);
    expect(body.data.createdCount).toBeGreaterThan(0);
    expect(now - start).toBeLessThan(15_000);
    expect(f.pages.filter(p => p.page_type === 'guest').length).toBe(body.data.createdCount);
    vi.restoreAllMocks();
  });
});

describe('import identity error details', () => {
  function numbered(id: number, name: string, email: string): CmsPage {
    const page = guest(id, '', name, email);
    page.lect = { ...page.lect, no: '484' };
    return page;
  }
  it.each([['/rsvp/8/import/confirm', '/admin/plugins/events/rsvp/8/import'], ['/events/7/import/confirm', '/admin/plugins/events/events/7/import']])('%s lists the import row and the clashing guests, with a way back', async (path, backHref) => {
    const f = setup([numbered(11, 'Ada', 'ada@example.com'), numbered(12, 'Grace', 'grace@example.com')]);
    const csv = 'guest_list_name,name,primary_email,no\nVIP,Ada Lovelace,ada@example.com,="484"\n';
    const response = await worker.fetch(request(path, new URLSearchParams({ csv })), env);
    const body = await response.json() as { template: string; data: { message: string; backHref: string; records: Array<Record<string, string>> } };
    expect(body.template).toBe('error');
    expect(body.data.message).toContain('guest number “484” belongs to multiple guests');
    expect(body.data.backHref).toBe(backHref);
    expect(body.data.records).toEqual([
      expect.objectContaining({ source: 'import', name: 'Ada Lovelace', email: 'ada@example.com', no: '484' }),
      expect.objectContaining({ source: 'cms', id: '11', name: 'Ada', email: 'ada@example.com', no: '484', href: '/admin/plugins/events/rsvp/8/guests/11' }),
      expect.objectContaining({ source: 'cms', id: '12', name: 'Grace', email: 'grace@example.com', href: '/admin/plugins/events/rsvp/8/guests/12' }),
    ]);
    expect(f.writes).toHaveLength(0);

    const page = await worker.fetch(new Request(`https://events.test/__plugin/admin${path}`, { method: 'POST', headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: '1', pii_reveal: true }) }, body: new URLSearchParams({ csv }) }), env);
    const html = await renderView(env.VIEWS, page.headers.get('x-cms-view-path')!, await page.json() as Record<string, unknown>);
    expect(html).toContain(`href="${backHref}"`);
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/12"');
    expect(html).toContain('grace@example.com');
  });
});

describe('guest ID settles a shared guest number', () => {
  it('matches the row by guest ID when its guest number is shared by stored guests', async () => {
    const a = guest(11, '', 'Fred Lam', 'fred@example.com'); a.lect = { ...a.lect, no: '484' };
    const b = guest(12, '', 'Andrew Lui', 'andrew@example.com'); b.lect = { ...b.lect, no: '484' };
    const f = setup([a, b]);
    const csv = 'id,name,primary_email,no,nationality\n11,Fred Lam,fred@example.com,484,Chinese\n12,Andrew Lui,andrew@example.com,,\n';
    expect((await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv })), env)).status).toBe(302);
    expect(f.writes).toEqual([{ method: 'PATCH', body: { pages: [{ id: 11, lect: { nationality: 'Chinese' } }] } }]);
    expect(f.pages.filter(p => p.page_type === 'guest')).toHaveLength(2);
  });
});

describe('workbook numbers', () => {
  it('keeps every digit of long numbers Excel would show in scientific notation', async () => {
    const sheets = await readImportSheets(workbook({ VIP: [['name', 'phone'], ['Jenny', 447702358205], ['Ada', 85228783300]] }));
    expect(sheetObjects(sheets[0]).map(row => row.phone)).toEqual(['447702358205', '85228783300']);
  });
});

describe('batched guest updates', () => {
  it('batches field-only updates and sends a page rename on its own', async () => {
    const f = setup([guest(11, '', 'Old Name'), guest(12, '', 'Keep Name')]);
    const csv = 'id,page_name,color\n11,New Name,\n12,,red\n';
    expect((await worker.fetch(request('/rsvp/8/import/confirm', new URLSearchParams({ csv })), env)).status).toBe(302);
    expect(f.writes).toEqual([
      { method: 'PATCH', body: { pages: [{ id: 12, lect: { color_tag: 'red' } }] } },
      { method: 'PUT', body: expect.objectContaining({ name: 'New Name' }) },
    ]);
    expect(f.pages.find(p => p.id === 11)!.name).toBe('New Name');
    expect(f.pages.find(p => p.id === 12)!.name).toBe('Keep Name');
  });
});
