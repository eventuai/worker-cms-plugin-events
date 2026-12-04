import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { utils, write } from 'xlsx';
import worker from '../src/index';
import { explicitGuestMatch, storedSourceNo, validateSourceNumbers } from '../src/guest-import-identity';
import { readImportSheets, sheetObjects } from '../src/import-upload';
import type { CmsPage, CmsPageInput } from '../src/cms';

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
      if (url.pathname === '/__cms/pages/batch') {
        const created = body.pages!.map(p => ({ ...base, page_type: p.page_type || 'guest', name: p.name || '', lect: p.lect || {}, ...p, id: next++ })); pages.push(...created); return Response.json({ pages: created, errors: [] });
      }
      if (method === 'PUT') {
        const p = pages.find(p => String(p.id) === url.pathname.split('/').pop()); Object.assign(p!, { ...body, lect: { ...p!.lect, ...body.lect } }); return Response.json({ page: p });
      }
      const created: CmsPage = { ...base, page_type: body.page_type || 'guest', name: body.name || '', lect: body.lect || {}, ...body, id: next++ }; pages.push(created); return Response.json({ page: created });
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
  expect(f.writes).toEqual([{ method: 'PUT', body: { lect: { color_tag: 'red' } } }]);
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
  expect(f.writes).toEqual([{ method: 'PUT', body: { lect: { color_tag: 'purple' } } }]);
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
  expect(f.writes).toEqual([{ method: 'PUT', body: { lect: { color_tag: 'purple' } } }]);
});
