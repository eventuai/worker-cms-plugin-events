import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CmsClient, checkins } from '../src/cms';
import { compactCheckinCode, signPayload } from '../src/crypto';
import { deliverQueuedEmail, type EdmEnv } from '../src/edm';
import worker from './signed-worker';
import { renderView } from '../src/templates/liquid';
import { queueCheckpoints } from './edm-queue-fixture';

interface PluginEnv {
  SERVICE_TOKEN_TEMPLATES?: string;
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  PUBLIC_BASE_URL?: string;
  CHECKIN_BASE_URL?: string;
  MJML_APP_ID?: string;
  MJML_SECRET_KEY?: string;
  MJML_API_URL?: string;
  MAIL_TRACKING?: KVNamespace;
  EDM_QUEUE_PROGRESS?: DurableObjectNamespace;
  EMAIL?: { send(message: Record<string, unknown>): Promise<unknown> };
  MAIL_QUEUE?: { sendBatch(messages: Array<{ body: Record<string, unknown> }>): Promise<void> };
  EMAIL_FROM?: string;
  AWS_SES_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  VIEWS: Fetcher;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  BROWSER?: BrowserRun;
}

interface SignedQr {
  url: string;
}

const plugin = worker as {
  fetch(request: Request, env: PluginEnv, ctx?: ExecutionContext): Promise<Response>;
  queue(batch: MessageBatch<unknown>, env: PluginEnv): Promise<void>;
};

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8'));
      } catch {
        if (url.pathname.startsWith('/snippets/pagefield/') || url.pathname === '/snippets/color-tag-picker.liquid') {
          try {
            return new Response(await readFile(fileURLToPath(new URL(`../../cms/src/core/views${url.pathname}`, import.meta.url).href), 'utf8'));
          } catch {
            // Fall through to the normal not-found response.
          }
        }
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

function env(overrides: Partial<PluginEnv> = {}): PluginEnv {
  const bindings = { VIEWS: views(), EMAIL_QUALITY_KEY: 'test-quality-key', ...overrides };
  if (bindings.MAIL_QUEUE && !bindings.EDM_QUEUE_PROGRESS) {
    bindings.EDM_QUEUE_PROGRESS = queueCheckpoints({
      CMS_URL: bindings.CMS_URL, PLUGIN_SECRET: bindings.PLUGIN_SECRET,
      MAIL_QUEUE: bindings.MAIL_QUEUE as unknown as Queue,
    }).binding;
  }
  return bindings;
}

function browserRun() {
  const quickAction = vi.fn(async () => new Response(
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer,
    { headers: { 'content-type': 'image/png', 'x-browser-ms-used': '12' } },
  ));
  return { binding: { quickAction } as unknown as BrowserRun, quickAction };
}

function throwingViews(): Fetcher {
  return {
    async fetch(_input: RequestInfo | URL): Promise<Response> {
      throw new Error('views should not be fetched for json-only admin responses');
    },
  } as unknown as Fetcher;
}

function request(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  if (!headers.has('x-cms-user')) headers.set('x-cms-user', '{"pii_reveal":true}');
  return new Request(`https://events.test${path}`, { ...init, headers });
}

function cmsUser(role: string, permissions: string[] = []): string {
  return JSON.stringify({ id: '42', email: `${role}@example.com`, name: role, role, permissions, pii_reveal: true });
}

function adhocList(id: number, eventId: number) {
  return {
    id,
    page_type: 'mail_list',
    name: 'Adhoc',
    lect: { _type: 'mail_list', name: { en: 'Adhoc' }, _pointers: { event: String(eventId) } },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('plugin contract', () => {
  it('binds Worker fetch when the CMS bridge calls the Plugin API', async () => {
    let fetchThis: unknown;
    vi.stubGlobal('fetch', function (this: unknown, input: RequestInfo | URL): Promise<Response> {
      fetchThis = this;
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      expect(url.href).toBe('https://cms.test/__cms/pages?page_type=event&limit=1');
      return Promise.resolve(Response.json({ pages: [], total: 0 }));
    } as typeof fetch);

    const cms = new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });
    await expect(cms.list('event', { limit: 1 })).resolves.toEqual({ pages: [], total: 0 });
    expect(fetchThis).toBe(globalThis);
  });

  it('exposes the Events Suite manifest without a secret', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({ PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const manifest = await response.json() as {
      contentTypes: {
        blueprint: { guest: string[]; edm: string[] };
        taxonomies: Record<string, string>;
        taxonomyLists: Record<string, string[]>;
      };
    };
    expect(manifest).toMatchObject({
      id: 'events',
      nav: [
        { label: 'Events', href: 'events', roles: ['admin', 'editor', 'moderator', 'event-helper'] },
      ],
      hooks: ['create', 'submission', 'publish', 'unpublish', 'delete'],
      autoPublishTypes: ['event', 'guest', 'mail_list', 'edm', 'label'],
      permissions: [
        { value: 'events:view', label: 'Events: view events, guest lists and guests' },
        { value: 'events:write', label: 'Events: edit and delete events, guest lists, guests and EDM templates' },
        { value: 'events:checkin', label: 'Events: check in guests' },
      ],
      assets: [
        { path: '/assets/copy-rsvp-link.js', label: 'Copy a guest RSVP link' },
        { path: '/assets/auto-send.js', label: 'Limit auto-send to the guests shown' },
        { path: '/assets/event-new.js', label: 'New event auto slug' },
        { path: '/assets/editor-scroll.js', label: 'Plugin editor scroll restoration' },
        { path: '/assets/all-guests-embedded.js', label: 'Progressive all-guests table rendering' },
        { path: '/assets/long-running-submit.js', label: 'Long-running form loading state' },
        { path: '/assets/import-continue.js', label: 'Resumable import and deletion continuation' },
        { path: '/assets/qrcode.min.js', label: 'QR code generator library (qrcode-generator 1.4.4, MIT)' },
        { path: '/assets/label-encoder.js', label: 'Brother label bitmap encoder' },
        { path: '/assets/label-printer.js', label: 'WebUSB and printer-server label transport' },
        { path: '/assets/label-editor.js', label: 'Label template editor' },
      ],
      contentTypes: {
        blueprint: { event: expect.any(Array), guest: expect.any(Array) },
        taxonomies: {
          'event-type': 'Event Type',
          'event-categories': 'Event Categories',
        },
        taxonomyLists: {
          event: ['event-type', 'event-categories'],
        },
      },
    });
    expect((manifest as unknown as { limits: Array<Record<string, unknown>> }).limits[0]).toMatchObject({
      key: 'send_email_per_second',
      scope: 'per_second',
      default: 1,
    });
    expect(manifest.contentTypes.blueprint.guest).toContain('@barcode');
    expect(manifest.contentTypes.blueprint.guest).toContain('@paired_qrcode');
    expect(manifest.contentTypes.blueprint.edm).toContain('@featured_image:picture');
  });

  it('exposes the Worker deploy revision so CMS invalidates cached plugin views', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({
      CF_VERSION_METADATA: { id: 'deploy-qr-png', tag: '', timestamp: '2026-07-13T00:00:00Z' },
    }));
    const manifest = await response.json() as { workerVersion?: { id?: string } };
    expect(manifest.workerVersion?.id).toBe('deploy-qr-png');
  });

  it('declares the full admin credit action list', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({ PLUGIN_SECRET: 'shared-secret' }));
    const manifest = await response.json() as {
      credits: Array<{ key: string; charge: string; page_type?: string; unit?: string; currency?: string }>;
    };

    expect(manifest.credits.map((credit) => credit.key)).toEqual([
      'create_event',
      'create_guest_list',
      'import_guest',
      'create_edm',
      'create_label',
      'send_edm',
      'send_test_edm',
      'send_sms',
      'send_whatsapp',
      'duplicate_event',
      'archive_event',
      'delete_event',
      'delete_guest_list',
      'delete_guest',
      'export_guests',
      'assign_edm_to_guest_list',
      'update_guest_status',
      'assign_guest_color',
      'check_in_guest',
      'pair_guest_qrcode',
      'move_guest',
      'sync_guest_from_contact',
      'remove_contact_guests',
      'reorder_event_guest_lists',
      'reorder_event_sessions',
      'reorder_guest_list_guests',
    ]);
    expect(manifest.credits.filter((credit) => credit.charge === 'page_create').map((credit) => credit.page_type)).toEqual([
      'event',
      'mail_list',
      'guest',
      'edm',
      'label',
    ]);
    expect(manifest.credits.filter((credit) => credit.charge === 'metered').every((credit) => Boolean(credit.unit))).toBe(true);
    // Message delivery costs the operator real money, so it is priced in the
    // premium wallet; everything else stays on ordinary credits.
    const byCurrency = new Map(manifest.credits.map((credit) => [credit.key, credit.currency ?? 'credit']));
    expect(byCurrency.get('send_sms')).toBe('diamond');
    expect(byCurrency.get('send_whatsapp')).toBe('diamond');
    expect(byCurrency.get('send_edm')).toBe('credit');
    expect(byCurrency.get('create_event')).toBe('credit');
  });

  it('creates sample RSVP and QR EDMs for a new RSVP/QR event', async () => {
    const creates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/protocol') return Response.json({ version:1, security:{ version:1, capabilities:['scoped-service-identity'] } });
      expect(new Headers(init?.headers).get('x-cms-service-token')).toBe('t'.repeat(43));
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({
          page: {
            id: 7,
            page_type: 'event',
            name: 'Launch',
            lect: { event_use_case: 'rsvp_qr_single' },
          },
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        creates.push(JSON.parse(String(init.body)));
        return Response.json({ page: { id: 100 + creates.length, page_type: 'edm' } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/hooks/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({ event: 'create', page: { id: 7, page_type: 'event', name: 'Launch' } }),
    }), env({ SERVICE_TOKEN_TEMPLATES: 't'.repeat(43), CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(creates).toHaveLength(2);
    expect(creates[0]).toMatchObject({
      page_type: 'edm',
      name: 'Sample RSVP EDM',
      lect: {
        sample_kind: 'sample-rsvp',
        subject: { mis: 'RSVP for Launch' },
        rsvp_button: { mis: 'RSVP now' },
        quick_confirm: 'no',
        _pointers: { event: '7' },
      },
    });
    expect(creates[1]).toMatchObject({
      page_type: 'edm',
      name: 'Sample QR code confirmation EDM',
      lect: {
        sample_kind: 'sample-qr',
        subject: { mis: 'QR code confirmation for Launch' },
        _pointers: { event: '7' },
      },
    });
  });

  it('seeds no EDM template for a manual QR check-in event', async () => {
    const creates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/protocol') return Response.json({ version:1, security:{ version:1, capabilities:['scoped-service-identity'] } });
      expect(new Headers(init?.headers).get('x-cms-service-token')).toBe('t'.repeat(43));
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({
          page: {
            id: 7,
            page_type: 'event',
            name: 'Launch',
            lect: { event_use_case: 'manual_qr_single' },
          },
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        creates.push(JSON.parse(String(init.body)));
        return Response.json({ page: { id: 100 + creates.length, page_type: 'edm' } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/hooks/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({ event: 'create', page: { id: 7, page_type: 'event', name: 'Launch' } }),
    }), env({ SERVICE_TOKEN_TEMPLATES: 't'.repeat(43), CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(creates).toHaveLength(0);
  });

  it('serves declared plugin assets for CMS approval', async () => {
    const response = await plugin.fetch(request('/assets/event-new.js'), env({ PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("document.getElementById('event-name')");
  });

  it('serves editor scroll restoration for structured edit actions', async () => {
    const response = await plugin.fetch(request('/assets/editor-scroll.js'), env({ PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const source = await response.text();
    expect(source).toContain("'cms-editor-scroll:' + window.location.pathname");
    expect(source).toContain("'block-item-add'");
    expect(source).toContain("form[data-editor-form]");
    expect(source).toContain('data-weight-sortable');
    expect(source).toContain('input.value = String(index)');

    const key = 'cms-editor-scroll:/admin/pages/50/edit';
    const stored = new Map([[key, '640']]);
    const scrollTo = vi.fn();
    let submit: ((event: { submitter: { getAttribute(name: string): string } }) => void) | undefined;
    const windowMock = {
      location: { pathname: '/admin/pages/50/edit' },
      scrollY: 420,
      scrollTo,
      requestAnimationFrame(callback: () => void) { callback(); },
      sessionStorage: {
        getItem(storageKey: string) { return stored.get(storageKey) ?? null; },
        setItem(storageKey: string, value: string) { stored.set(storageKey, value); },
        removeItem(storageKey: string) { stored.delete(storageKey); },
      },
    };
    const documentMock = {
      activeElement: null,
      querySelectorAll(selector: string) {
        expect(selector).toBe('[data-weight-sortable]');
        return [];
      },
      querySelector(selector: string) {
        expect(selector).toBe('form[data-editor-form]');
        return {
          addEventListener(type: string, listener: typeof submit) {
            expect(type).toBe('submit');
            submit = listener;
          },
        };
      },
      addEventListener() {},
    };
    Function('window', 'document', source)(windowMock, documentMock);

    expect(scrollTo).toHaveBeenCalledWith(0, 640);
    expect(stored.has(key)).toBe(false);
    submit?.({ submitter: { getAttribute: () => 'block-item-add:0|custom_input' } });
    expect(stored.get(key)).toBe('420');
    stored.delete(key);
    submit?.({ submitter: { getAttribute: () => 'update' } });
    expect(stored.has(key)).toBe(false);
  });

  it('requires the shared secret for admin routes and renders RSVP guest lists when authorized', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      const pageType = url.searchParams.get('page_type');
      if (url.pathname === '/__cms/pages' && pageType === 'event') {
        return Response.json({ pages: [{ id: 7, name: 'Launch', lect: {} }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && pageType === 'mail_list') {
        return Response.json({ pages: [{ id: 8, name: 'VIP', page_id: 7, lect: {} }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    const forbidden = await plugin.fetch(request('/__plugin/admin/rsvp'), testEnv);
    expect(forbidden.status).toBe(403);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), testEnv);

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    expect(response.headers.get('x-cms-title')).toBe('RSVP%20guest%20lists');
    const html = await renderedText(response);
    expect(html).toContain('RSVP guest lists');
    expect(html).toContain('VIP');
  });

  it('signs QR data and renders the escaped Liquid SVG', async () => {
    const testEnv = env({ PLUGIN_SECRET: 'shared-secret' });
    const data = '<launch>&';
    const signing = await plugin.fetch(request(`/sign?data=${encodeURIComponent(data)}`, {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), testEnv);

    expect(signing.status).toBe(200);
    const signed = await signing.json() as SignedQr;
    const qr = await plugin.fetch(request(signed.url), testEnv);

    expect(qr.status).toBe(200);
    expect(qr.headers.get('content-type')).toContain('image/svg+xml');
    await expect(qr.text()).resolves.toContain('&lt;launch&gt;&amp;');
  });

  it('serves client-rendered snippet partials requested by bare Liquid name', async () => {
    const response = await plugin.fetch(request('/__plugin/admin/views/guest-table.liquid?r=revision', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.text()).resolves.toContain('events.views.guest_table.name_email');
  });

  it('serves each plugin UI locale catalog through the view proxy', async () => {
    const expected = { en: 'New event', 'zh-hans': '新增活动', 'zh-hant': '新增活動' };
    for (const [locale, label] of Object.entries(expected)) {
      const response = await plugin.fetch(request(`/__plugin/admin/views/locales/${locale}.json?r=revision`, {
        headers: { 'x-plugin-secret': 'shared-secret' },
      }), env({ PLUGIN_SECRET: 'shared-secret' }));

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const catalog = await response.json() as { events?: { views?: { events?: { new_event?: string } } } };
      expect(catalog.events?.views?.events?.new_event).toBe(label);
    }
  });

  it('redirects plugin pagefield view requests to Worker CMS views', async () => {
    const response = await plugin.fetch(request('/__plugin/admin/views/snippets/pagefield/text/basic.liquid?r=revision', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/views/snippets/pagefield/text/basic.liquid?r=revision');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('redirects the client-rendered color tag picker aliases to Worker CMS views', async () => {
    for (const path of [
      '/__plugin/admin/views/color-tag-picker.liquid?r=revision',
      '/__plugin/admin/views/sections/color-tag-picker.liquid?r=revision',
    ]) {
      const response = await plugin.fetch(request(path, {
        headers: { 'x-plugin-secret': 'shared-secret' },
      }), env({ PLUGIN_SECRET: 'shared-secret' }));

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('/admin/views/snippets/color-tag-picker.liquid?r=revision');
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
});

describe('events admin', () => {
  it('returns admin view data as JSON without fetching Liquid templates when requested', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      expect(url.pathname).toBe('/__cms/pages');
      expect(url.searchParams.get('page_type')).toBe('event');
      return Response.json({
        pages: [{ id: 12, name: 'Town & Country', start: '2026-10-12T09:00', timezone: '+0800', lect: {} }],
        total: 1,
      });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events?json', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', VIEWS: throwingViews() }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-cms-chrome')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      title: 'Events',
      template: 'events',
      data: {
        events: [
          {
            name: 'Town & Country',
            start: '2026-10-12 09:00 +0800',
            dashboardHref: '/admin/plugins/events/events/12',
          },
        ],
      },
    });
  });

  it('returns CMS event data as a client-rendered Liquid view', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      expect(url.pathname).toBe('/__cms/pages');
      expect(url.searchParams.get('page_type')).toBe('event');
      return Response.json({
        pages: [{ id: 12, name: 'Town & Country', start: '2026-10-12T09:00', timezone: '+0800', lect: {} }],
        total: 1,
      });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    expect(response.headers.get('x-cms-client-view')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/events.json');
    const payload = await response.json() as { events: Array<{ name: string; start: string; dashboardHref: string }> };
    expect(payload.events[0]).toMatchObject({
      name: 'Town & Country',
      start: '2026-10-12 09:00 +0800',
      dashboardHref: '/admin/plugins/events/events/12',
    });
    expect(cmsFetch).toHaveBeenCalledTimes(1);
  });

  it('shows events that are pending background deletion and hides repeat delete actions', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      expect(url.pathname).toBe('/__cms/pages');
      expect(url.searchParams.get('page_type')).toBe('event');
      return Response.json({
        pages: [
          { id: 12, name: 'Town & Country', start: '2026-10-12T09:00', timezone: '+0800', lect: { deleting: 'yes' } },
        ],
        total: 1,
      });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Deleting');
    expect(html).not.toContain('title="Duplicate event"');
    expect(html).not.toContain('title="Delete event"');
  });

  it('shows every event guest list with its RSVP summary', async () => {
    let guestQueries = 0;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'event', name: 'Town & Country', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        return Response.json({ page: adhocList(35, 12) });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        // mail_list / edm group under their event by the `event` pointer, so the
        // plugin lists the type and filters client-side (no page_id filter).
        return Response.json({
          pages: [{ id: 34, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '12' } } }],
          total: 1,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({
          pages: [{ id: 50, page_type: 'edm', name: 'Save the date', lect: { subject: { en: 'You are invited' }, _pointers: { event: '12' } } }],
          total: 1,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQueries += 1;
        expect(url.searchParams.get('pointer_values')).toBe('34,35');
        // 4 groups → 6 people; one confirmed+checked-in (2 people), one invited,
        // one on hold, one unknown status (counted "to be invited").
        return Response.json({
          pages: [
            { id: 1, page_type: 'guest', name: 'Ada', lect: { status: 'confirmed', plus_guests: '1', checkin: [{ status: 'checked-in' }], response: [{ status: 'confirmed', date: '2026-09-01T10:30:00Z', message: 'guest response' }], _pointers: { mail_list: '34' } } },
            { id: 2, page_type: 'guest', name: 'Grace', lect: { status: 'invited', _pointers: { mail_list: '34' } } },
            { id: 3, page_type: 'guest', name: 'Edith', lect: { status: 'onhold', _pointers: { mail_list: '34' } } },
            { id: 4, page_type: 'guest', name: 'Lin', lect: { status: 'mystery', plus_guests: '1', _pointers: { mail_list: '34' } } },
          ],
          total: 4,
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/12', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(guestQueries).toBe(1);
    const html = await renderedText(response);
    expect(html).toContain('Guest lists');
    expect(html).toContain('aria-label="Search guests"');
    expect(html).toContain('aria-label="Export guests"');
    expect(html).toContain('VIP');
    expect(html).toContain('6 people');
    expect(html).toContain('Confirmed 1');
    expect(html).toContain('response-state-confirmed');
    expect(html).toContain('style="color:#22c55e"');
    expect(html).toContain('response-state-to-be-invited');
    expect(html).toContain('style="color:#facc15"');
    expect(html).toContain('response-state-onhold');
    expect(html).toContain('response-state-onhold">On hold 1</span>');
    expect(html).toContain('response-state-invited');
    expect(html).toContain('style="color:#2563eb"');
    expect(html).toContain('response-state-declined');
    expect(html).toContain('style="color:#ef4444"');
    expect(html).toContain('Checked-in');
    // Email templates section: the event's EDM is listed.
    expect(html).toContain('Email templates');
    expect(html).toContain('Save the date');
    expect(html).toContain('You are invited');
    expect(html).toContain('title="Preview email template"');
    expect(html).toContain('href="/admin/plugins/events/edm/50/preview"');
    expect(html).toContain('<use href="/assets/icons.svg#eye"></use>');
    expect(html).toContain('title="Duplicate email template"');
    expect(html).toContain('<use href="/assets/icons.svg#duplicate"></use>');
    expect(html).toContain('title="Edit email template"');
    expect(html).toContain('<use href="/assets/icons.svg#pencil-square"></use>');
    const emailTemplates = html.slice(html.indexOf('Email templates'), html.indexOf('Guest responses'));
    expect(emailTemplates).toContain('data-reorder="/admin/pages/batch-weight"');
    expect(emailTemplates).toContain('data-reorder-key="updates"');
    expect(emailTemplates).toContain('data-reorder-handle-only');
    expect(emailTemplates).toContain('data-id="50"');
    expect(emailTemplates).toContain('data-reorder-handle');
    expect(html).not.toContain('Preview ↗');
    expect(html).not.toContain('Edit →');
    // Guest responses section: the confirmed guest appears, with her date.
    expect(html).toContain('Guest responses');
    expect(html).toContain('data-privacy-toggle');
    expect(html).toContain('class="hidden lg:inline" data-privacy-toggle-label');
    expect(html).toContain('<div data-privacy-control hidden></div>');
    expect(html).toContain('Ada');
    expect(html).toContain('2026-09-01');
  });

  it('renders email templates in saved weight order', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        return Response.json({ page: adhocList(10, 7) });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [
          { id: 50, page_type: 'edm', name: 'Follow up', weight: 20, lect: { _pointers: { event: '7' } } },
          { id: 51, page_type: 'edm', name: 'Invitation', weight: 10, lect: { _pointers: { event: '7' } } },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    const emailTemplates = html.slice(html.indexOf('Email templates'), html.indexOf('Guest responses'));
    expect(emailTemplates.indexOf('Invitation')).toBeLessThan(emailTemplates.indexOf('Follow up'));
  });

  it('shows a deleting notice on the event dashboard without creating adhoc lists', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'event', name: 'Town & Country', lect: { deleting: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        throw new Error('dashboard should not create an adhoc list while deleting');
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/12', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('This event is being deleted in the background.');
    expect(html).toContain('Deleting');
    expect(html).not.toContain('title="Edit event"');
    expect(html).not.toContain('title="Delete event"');
    expect(cmsFetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'POST' }));
  });

  it('reuses the dashboard guest-list read when creating the missing adhoc list', async () => {
    let mailListReads = 0;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        mailListReads += 1;
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        return Response.json({ page: adhocList(8, 7) });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(mailListReads).toBe(1);
  });

  it('renders archived events read-only without check-in or registration actions', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (init?.method && init.method !== 'GET') throw new Error('archived dashboard must not write');
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Past launch', lect: { archived: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [{ id: 50, page_type: 'edm', name: 'Invite', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [{ id: 55, page_type: 'guest', name: 'Ada', updated_at: '2026-01-01T10:00:00Z', lect: { status: 'confirmed', _pointers: { mail_list: '8' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    const response = await plugin.fetch(request('/__plugin/admin/events/7', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), testEnv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('This event is archived and read-only.');
    expect(html).toContain('href="/admin/plugins/events/edm/50/preview"');
    expect(html).not.toContain('title="Adhoc check-in"');
    expect(html).not.toContain('title="Public registrations"');
    expect(html).not.toContain('title="Edit event"');
    expect(html).toContain('title="Delete event"');
    expect(html).not.toContain('title="New guest list"');
    expect(html).not.toContain('aria-label="Import guests"');
    expect(html).not.toContain('title="Add template"');
    expect(html).not.toContain('title="Edit email template"');
    expect(html).not.toContain('title="Duplicate email template"');
    expect(html).not.toContain('/admin/pages/55/edit');

    for (const path of [
      '/__plugin/admin/events/7/adhoc-checkin',
      '/__plugin/admin/events/7/registrations',
    ]) {
      const blocked = await plugin.fetch(request(path, {
        headers: { 'x-plugin-secret': 'shared-secret' },
      }), testEnv);
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toContain('Archived events are read-only');
    }
  });

  it('makes archived guest lists and guest editors read-only and rejects direct writes', async () => {
    const writes: RequestInit[] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (init?.method === 'PUT' || init?.method === 'POST' || init?.method === 'DELETE') writes.push(init);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Past launch', lect: { archived: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [{ id: 55, page_type: 'guest', name: 'Ada', lect: { email: 'ada@example.com', status: 'confirmed', _pointers: { mail_list: '8' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    const listResponse = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), testEnv);
    const listHtml = await renderedText(listResponse);
    expect(listHtml).toContain('belongs to an archived event and is read-only');
    expect(listHtml).toContain('title="Export CSV"');
    expect(listHtml).not.toContain('title="Edit guest list"');
    expect(listHtml).not.toContain('title="New guest"');
    expect(listHtml).not.toContain('type="submit">Check in</button>');
    expect(listHtml).not.toContain('Edit →');
    expect(listHtml).not.toContain('Email template (EDM)');

    const blocked = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/status', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ status: 'declined' }),
    }), testEnv);
    expect(blocked.status).toBe(409);

    const editResponse = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({
        mode: 'edit',
        action: '/admin/pages/55',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: { id: 55, name: 'Ada', slug: 'ada', weight: 0, page_id: 8, lect: JSON.stringify({ email: 'ada@example.com', _pointers: { mail_list: '8' } }) },
      }),
    }), testEnv);
    const editHtml = await renderedText(editResponse);
    expect(editHtml).toContain('belongs to an archived event and is read-only');
    expect(editHtml).toContain('<fieldset disabled');
    expect(editHtml).not.toContain('Save guest');
    expect(editHtml).not.toContain('Update from contact');
    expect(editHtml).not.toContain('>Delete</button>');
    expect(writes).toEqual([]);
  });

  it('paginates event guest responses at 25 rows per page', async () => {
    const responseGuests = Array.from({ length: 30 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0');
      return {
        id: 100 + index,
        page_type: 'guest',
        name: `Guest ${day}`,
        lect: {
          email: `guest${day}@example.com`,
          status: 'confirmed',
          response: [{ status: 'confirmed', date: `2026-09-${day}T10:00:00Z` }],
          _pointers: { mail_list: '8' },
        },
      };
    });
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({
          pages: [
            { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } },
            adhocList(9, 7),
          ],
          total: 2,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        expect(url.searchParams.get('pointer_values')).toBe('8,9');
        return Response.json({ pages: responseGuests, total: responseGuests.length });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const pageOne = await plugin.fetch(request('/__plugin/admin/events/7', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(pageOne.status).toBe(200);
    const pageOneHtml = await renderedText(pageOne);
    expect(pageOneHtml).toContain('30 responses');
    expect(pageOneHtml).toContain('Showing 1-25 of 30');
    expect(pageOneHtml).toContain('Page 1 of 2');
    expect(pageOneHtml).toContain('href="/admin/plugins/events/events/7?responses_page=2#guest-responses"');
    expect(pageOneHtml).toContain('Guest 30');
    expect(pageOneHtml).toContain('Guest 06');
    expect(pageOneHtml).not.toContain('Guest 05');

    const pageTwo = await plugin.fetch(request('/__plugin/admin/events/7?responses_page=2', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(pageTwo.status).toBe(200);
    const pageTwoHtml = await renderedText(pageTwo);
    expect(pageTwoHtml).toContain('Showing 26-30 of 30');
    expect(pageTwoHtml).toContain('Page 2 of 2');
    expect(pageTwoHtml).toContain('href="/admin/plugins/events/events/7#guest-responses"');
    expect(pageTwoHtml).toContain('Guest 05');
    expect(pageTwoHtml).toContain('Guest 01');
    expect(pageTwoHtml).not.toContain('Guest 06');
  });

  it('renders event guest lists in saved weight order with drag handles', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({
          pages: [
            { id: 10, page_type: 'mail_list', name: 'Adhoc', weight: 0, lect: { _pointers: { event: '7' } } },
            { id: 8, page_type: 'mail_list', name: 'VIP', weight: 2, lect: { _pointers: { event: '7' } } },
            { id: 9, page_type: 'mail_list', name: 'General', weight: 1, lect: { _pointers: { event: '7' } } },
          ],
          total: 2,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html.indexOf('General')).toBeLessThan(html.indexOf('VIP'));
    expect(html).not.toContain('aria-label="Search guests"');
    expect(html).not.toContain('aria-label="Export guests"');
    expect(html).toContain('aria-label="Import guests"');
    expect(html).toContain('data-reorder="/admin/pages/batch-weight"');
    expect(html).toContain('data-reorder-key="updates"');
    expect(html).toContain('data-reorder-event-id="7"');
    expect(html).toContain('data-reorder-handle-only');
    expect(html).toContain('data-reorder-handle');
  });

  it('creates and checks in an adhoc guest through the CMS write-back API', async () => {
    const cmsRequests: Array<{ url: URL; init?: RequestInit }> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      cmsRequests.push({ url, init });
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { page_type: string };
        return Response.json({ page: { id: body.page_type === 'mail_list' ? 8 : 99 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/adhoc-checkin', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-plugin-secret': 'shared-secret',
      },
      body: new URLSearchParams({ name: 'Ada', plus_guests: '2' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    expect(cmsRequests).toHaveLength(4);
    const guestCreate = cmsRequests.at(-1)?.init;
    expect(guestCreate?.method).toBe('POST');
    expect(new Headers(guestCreate?.headers).get('x-plugin-id')).toBe('events');
    const createdGuest = JSON.parse(String(guestCreate?.body)) as { slug?: string };
    expect(createdGuest).toMatchObject({
      page_type: 'guest',
      name: 'Ada',
      page_id: 8,
      lect: {
        plus_guests: '2',
        status: 'confirmed',
        _pointers: { event: '7', mail_list: '8' },
        checkin: [{ status: 'checked-in' }],
      },
    });
    // Pseudonymous slug — the host must not derive a public identifier from
    // the guest's name (guest pages auto-publish).
    expect(createdGuest.slug).toMatch(/^g-[0-9a-f-]{36}$/);
  });

  it('creates a list under its selected event', async () => {
    let createRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        createRequest = init;
        return Response.json({ page: { id: 8 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/new?event_id=7', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ name: 'VIP guests', allow_checkin: 'no' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    // Grouped to the event by the pointer, not a parent page.
    expect(JSON.parse(String(createRequest?.body))).toMatchObject({
      page_type: 'mail_list', name: 'VIP guests',
      lect: { _pointers: { event: '7' }, allow_checkin: 'yes' },
    });
  });

  it('keeps the selected event in the new guest list form', async () => {
    const eventId = 21862006647168;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'event') {
        return Response.json({ pages: [{ id: 7, page_type: 'event', name: 'Other event', lect: {} }], total: 1 });
      }
      if (url.pathname === `/__cms/pages/${eventId}`) {
        return Response.json({ page: { id: eventId, page_type: 'event', name: 'Launch', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request(`/__plugin/admin/rsvp/new?event_id=${eventId}`, {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain(`action="/admin/plugins/events/rsvp/new?event_id=${eventId}"`);
    expect(html).toContain('New guest list — Launch');
    expect(html).toContain(`type="hidden" name="event_id" value="${eventId}"`);
    expect(html).not.toContain('name="event_id" required');
    expect(html).not.toContain('<option value="">Select an event</option>');
    expect(html).toContain('type="hidden" name="allow_checkin" value="yes"');
    expect(html).not.toContain('name="allow_checkin"><option value="yes">Enabled</option>');
    expect(html).toContain(`/admin/plugins/events/events/${eventId}`);
  });

  it('groups a guest list under its event by the `event` pointer, not its parent page', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        return Response.json({ page: adhocList(9, 7) });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        // The list's parent page (page_id 555) is a *different* page type; its
        // event is carried only by `_pointers.event`. It must still be listed.
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', page_id: 555, name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/lists', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('VIP'); // grouped by pointer despite the foreign parent page
    // The plugin never filters the list call by parent page id.
    const listCall = cmsFetch.mock.calls.find(([input]) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input : (input as Request).url);
      return u.pathname === '/__cms/pages' && u.searchParams.get('page_type') === 'mail_list';
    });
    expect(new URL(String(listCall?.[0])).searchParams.get('parent_id')).toBeNull();
  });

  it('delegates guest-list text search to CMS and filters status/color locally', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        expect(url.searchParams.get('q')).toBe('蘇');
        return Response.json({
          pages: [
            { id: 55, page_type: 'guest', name: '苏生', weight: 2, lect: { email: 'su@example.com', phone: '+852 5555 0000', status: 'confirmed', color_tag: 'blue' } },
            { id: 56, page_type: 'guest', name: '蘇太', weight: 1, lect: { email: 'mrs-su@example.com', phone: '+852 5555 9999', status: 'confirmed', color_tag: 'red' } },
            { id: 57, page_type: 'guest', name: '蘇小姐', weight: 3, lect: { email: 'miss-su@example.com', phone: '+852 1234 0000', status: 'invited', color_tag: 'blue' } },
          ],
          total: 3,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8?q=%E8%98%87&color=blue&status=confirmed', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('苏生');
    expect(html).not.toContain('蘇太');
    expect(html).not.toContain('蘇小姐');
    expect(html).toContain('value="蘇"');
    expect(html).toContain('<option value="blue" selected>blue</option>');
    expect(html).toContain('<option value="orange"');
    expect(html).toContain('<option value="purple"');
    expect(html).toContain('<option value="gray"');
    expect(html).not.toContain('aria-label="Search guests"');
    expect(html).toContain('data-table-filter-form');
    expect(html).toContain('data-table-filter="guests"');
    expect(html).toContain('data-filter-search="55 苏生 蘇生  su@example.com +852 5555 0000 蘇 苏"');
    expect(html).toContain('data-filter-status="confirmed"');
    expect(html).toContain('data-filter-color="blue"');
    expect(html).toContain('data-color-tag-picker');
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/guests/55/color"');
    expect(html).toContain('data-color-tag-color="blue"');
    expect(html).toContain('data-table-filter-count="guests">1</span>');
    expect(html).toContain('data-table-filter-count-label="guests" data-singular="guest" data-plural="guests">guest</span>');
  });

  it('renders moderator event guest lists read-only and blocks check-in writes', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55' && (!init || init.method === 'GET')) {
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: { _pointers: { mail_list: '8' }, status: 'confirmed' } } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({
          pages: [{ id: 55, page_type: 'guest', name: 'Ada', lect: { email: 'ada@example.com', status: 'confirmed', _pointers: { mail_list: '8' } } }],
          total: 1,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('moderator') },
    }), testEnv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Ada');
    expect(html).not.toContain('title="Import CSV"');
    expect(html).not.toContain('title="Export CSV"');
    expect(html).not.toContain('title="Edit guest list"');
    expect(html).not.toContain('title="New guest"');
    expect(html).not.toContain('type="submit">Check in</button>');
    expect(html).not.toContain('>QR</a>');
    expect(html).not.toContain('Edit →');

    const checkin = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/checkin', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('moderator') },
    }), testEnv);

    expect(checkin.status).toBe(403);
    expect(updates).toEqual([]);
  });

  it('lets event-helper check in the main guest without losing an existing companion check-in', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55' && (!init || init.method === 'GET')) {
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: { _pointers: { mail_list: '8' }, status: 'confirmed', plus_guests: '1', checkin: [{ status: 'checked-in', date: '2026-09-01T10:00:00Z', message: 'plus guest 1 checked-in at front desk' }] } } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({
          pages: [{ id: 55, page_type: 'guest', name: 'Ada', lect: { email: 'ada@example.com', status: 'confirmed', _pointers: { mail_list: '8' } } }],
          total: 1,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('event-helper') },
    }), testEnv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Ada');
    expect(html).toContain('type="submit">Check in</button>');
    expect(html).toContain('>QR</a>');
    expect(html).not.toContain('title="Import CSV"');
    expect(html).not.toContain('title="Export CSV"');
    expect(html).not.toContain('title="Edit guest list"');
    expect(html).not.toContain('Edit →');

    const checkin = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/checkin', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('event-helper') },
    }), testEnv);

    expect(checkin.status).toBe(302);
    expect(checkin.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      lect: {
        checkin: [
          { status: 'checked-in', message: 'plus guest 1 checked-in at front desk' },
          { status: 'checked-in', message: 'checked in by event admin' },
        ],
      },
    });
  });

  it('lets events:write roles edit and delete events data without import/export or check-in', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const removals: number[] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55' && (!init || init.method === 'GET')) {
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: { _pointers: { mail_list: '8' }, status: 'confirmed' } } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'DELETE') {
        removals.push(55);
        return Response.json({ success: true });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({
          pages: [{ id: 55, page_type: 'guest', name: 'Ada', lect: { email: 'ada@example.com', status: 'confirmed', _pointers: { mail_list: '8' } } }],
          total: 1,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const testEnv = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });
    const writerHeaders = { 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('event-writer', ['events:write']) };

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: writerHeaders,
    }), testEnv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('title="Edit guest list"');
    expect(html).toContain('title="New guest"');
    expect(html).toContain('Edit →');
    expect(html).toContain('Email template (EDM)');
    expect(html).toContain('Delete list');
    expect(html).not.toContain('title="Import CSV"');
    expect(html).not.toContain('title="Export CSV"');
    expect(html).not.toContain('type="submit">Check in</button>');
    expect(html).not.toContain('>QR</a>');

    const status = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/status', {
      method: 'POST',
      headers: { ...writerHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'declined' }),
    }), testEnv);
    expect(status.status).toBe(302);
    expect(updates[0]).toMatchObject({
      lect: {
        status: 'declined',
        response: [{ status: 'declined', message: 'status updated by event admin' }],
      },
    });

    const checkin = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/checkin', {
      method: 'POST',
      headers: { ...writerHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    }), testEnv);
    expect(checkin.status).toBe(403);

    const remove = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/delete', {
      method: 'POST',
      headers: writerHeaders,
    }), testEnv);
    expect(remove.status).toBe(302);
    expect(removals).toEqual([55]);
  });

  it('updates and clears a guest color tag through the RSVP admin route', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/55' && (!init || init.method === 'GET')) {
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: { _pointers: { mail_list: '8' }, color_tag: 'blue' } } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        updates.push(body);
        return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: body.lect } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const setResponse = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/color', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'x-plugin-secret': 'shared-secret',
        'x-requested-with': 'fetch',
      },
      body: new URLSearchParams({ color: 'gray' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(setResponse.status).toBe(200);
    await expect(setResponse.json()).resolves.toMatchObject({ status: 'success', payload: { id: 55, color: 'gray' } });
    expect(updates[0]).toEqual({ lect: { color_tag: 'gray' } });

    const clearResponse = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/color', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'x-plugin-secret': 'shared-secret',
        'x-requested-with': 'fetch',
      },
      body: new URLSearchParams({ color: '' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(clearResponse.status).toBe(200);
    await expect(clearResponse.json()).resolves.toMatchObject({ status: 'success', payload: { id: 55, color: '' } });
    expect(updates[1]).toEqual({ lect: { color_tag: '' } });
  });

  it('renders the selected RSVP custom field column on a guest list', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: {
          id: 7,
          page_type: 'event',
          name: 'Launch',
          lect: {
            _blocks: [
              {
                _type: 'rsvp-custom',
                _id: 'diet-block',
                custom_input: [
                  { type: 'select', label: { mis: 'Diet' }, default_value: 'vegan:Vegan|meat:Meat' },
                ],
              },
            ],
          },
        } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({
          pages: [
            { id: 55, page_type: 'guest', name: 'Ada', weight: 1, lect: { email: 'ada@example.com', status: 'confirmed', rsvp_custom_diet: 'vegan', _pointers: { mail_list: '8' } } },
            { id: 56, page_type: 'guest', name: 'Grace', weight: 2, lect: { email: 'grace@example.com', status: 'invited', latest_response: { admin: { 'rsvp-custom-diet': 'meat' } }, _pointers: { mail_list: '8' } } },
          ],
          total: 2,
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8?cf=rsvp-custom-diet', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('id="custom-field-selector"');
    expect(html).toContain('<option value="rsvp_custom_diet" selected>Diet</option>');
    expect(html).toContain('vegan');
    expect(html).toContain('meat');
    expect(html).toContain('response-state-confirmed');
    expect(html).toContain('style="color:#22c55e"');
  });

  it('does not render a delete button for the Adhoc guest list', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/35') return Response.json({ page: adhocList(35, 7) });
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/35', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).not.toContain('Delete list');
    expect(html).not.toContain('/admin/plugins/events/rsvp/35/delete');
  });

  it('renders the guest-list publish action from its current publish status', async () => {
    const render = async (isPublished: boolean) => {
      let requestedLiveStatus = false;
      const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
        if (url.pathname === '/__cms/pages/8') {
          requestedLiveStatus ||= url.searchParams.get('include_live_status') === '1';
          return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', ...(requestedLiveStatus ? { isPublished } : {}), lect: { _pointers: { event: '7' } } } });
        }
        if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
        if (url.pathname === '/__cms/pages') return Response.json({ pages: [], total: 0 });
        return new Response('not found', { status: 404 });
      });
      vi.stubGlobal('fetch', cmsFetch);
      const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
        headers: { 'x-plugin-secret': 'shared-secret' },
      }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
      expect(requestedLiveStatus).toBe(true);
      return renderedText(response);
    };

    const draftHtml = await render(false);
    expect(draftHtml).toContain('action="/admin/pages/8/publish"');
    expect(draftHtml).toContain('aria-label="Publish guest list"');
    expect(draftHtml).not.toContain('action="/admin/pages/8/unpublish"');

    const publishedHtml = await render(true);
    expect(publishedHtml).toContain('action="/admin/pages/8/unpublish"');
    expect(publishedHtml).toContain('aria-label="Unpublish guest list"');
    expect(publishedHtml).not.toContain('action="/admin/pages/8/publish"');
  });

  it('deletes a guest list via the server-side children delete, looping until done', async () => {
    // The host tears the guests down itself (DELETE /pages/delete-children) in
    // bounded slices — the plugin repeats while done=false, then removes the
    // list row. No per-guest ids ever stream back to the plugin.
    const childrenCalls: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/delete-children' && init?.method === 'POST') {
        childrenCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        // First slice fills the per-call bound; the second drains the rest.
        return Response.json(childrenCalls.length === 1 ? { trashed: 1000, done: false } : { trashed: 234, done: true });
      }
      if (url.pathname === '/__cms/pages/8' && init?.method === 'DELETE') return Response.json({ ok: true, id: 8 });
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        expect(url.searchParams.get('pointer_key')).toBe('mail_list');
        expect(url.searchParams.get('pointer_value')).toBe('8');
        return Response.json({ pages: [], total: 1234 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/delete', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp?event=7');
    expect(childrenCalls).toEqual([
      { pointer_key: 'mail_list', pointer_value: '8', page_type: 'guest' },
      { pointer_key: 'mail_list', pointer_value: '8', page_type: 'guest' },
    ]);
    expect(cmsFetch).toHaveBeenLastCalledWith(
      'https://cms.test/__cms/pages/8',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('exports every guest across an event as one CSV', async () => {
    let guestQueries = 0;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, name: 'VIP', lect: { _pointers: { event: '7' } } },
          { id: 9, name: 'General', lect: { _pointers: { event: '7' } } },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQueries += 1;
        expect(url.searchParams.get('pointer_values')).toBe('8,9');
        return Response.json({ pages: [
          {
            id: 1,
            name: 'Ada',
            lect: {
              status: 'confirmed',
              email: 'ada@x.io',
              // Older guests may retain custom answers only in this snapshot.
              latest_response: { '51': { 'rsvp-custom-diet': 'Vegan', submitted_at: '2026-07-22T10:00:00Z' } },
              _pointers: { mail_list: '8' },
            },
          },
          { id: 2, name: 'Grace', lect: { status: 'invited', rsvp_custom_parking: 'Accessible', _pointers: { mail_list: '9' } } },
        ], total: 2 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/export', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(guestQueries).toBe(1);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('content-disposition')).toContain('launch-all-guests.csv');
    const csv = await renderedText(response);
    expect(csv).toContain('"guest_list_name","name"');
    expect(csv).toContain('"VIP","Ada"');
    expect(csv).toContain('"General","Grace"');
    expect(csv).toContain('"ada@x.io"');
    expect(csv).toContain('"rsvp-custom-diet","rsvp_custom_parking"');
    expect(csv).toContain('"Vegan",""');
    expect(csv).toContain('"","Accessible"');
  });

  it('moves a guest into another list of the same event', async () => {
    let updateRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', page_id: 7, name: 'VIP', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/9') {
        return Response.json({ page: { id: 9, page_type: 'mail_list', page_id: 7, name: 'General', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updateRequest = init;
        return Response.json({ page: { id: 55 } });
      }
      if (url.pathname === '/__cms/pages/55') {
        return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: { _pointers: { event: '7', mail_list: '8' } } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/move', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ target_mail_list: '9' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/9');
    expect(JSON.parse(String(updateRequest?.body))).toMatchObject({
      page_id: 9,
      lect: { _pointers: { event: '7', mail_list: '9' } },
    });
  });

  it('rejects moving a guest into a list of a different event', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/99') {
        // A list belonging to a different event (event pointer 70).
        return Response.json({ page: { id: 99, page_type: 'mail_list', name: 'Other', lect: { _pointers: { event: '70' } } } });
      }
      if (url.pathname === '/__cms/pages/55') {
        return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/move', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ target_mail_list: '99' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(404);
    // No PUT was issued.
    expect(cmsFetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PUT' }));
  });

  it('keeps a valid guest list usable when its parent event can no longer be read', async () => {
    const listId = 21841367058779;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === `/__cms/pages/${listId}`) {
        return Response.json({ page: { id: listId, page_type: 'mail_list', page_id: 7, name: 'Recovered list', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ error: 'not_found' }, { status: 404 });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request(`/__plugin/admin/rsvp/${listId}/guests/new`, {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(await renderedText(response)).toContain('New guest');
  });

  it('redirects legacy event-based guest URLs to the event Adhoc list', async () => {
    const eventId = 21841367058779;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === `/__cms/pages/${eventId}`) {
        return Response.json({ page: { id: eventId, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 222, page_type: 'mail_list', name: 'Adhoc', lect: { _pointers: { event: String(eventId) } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request(`/__plugin/admin/rsvp/${eventId}/guests/new`, {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/222/guests/new');
  });
});

describe('event duplication', () => {
  it('renders the duplicate form with the three scope choices', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/duplicate', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('value="event"');
    expect(html).toContain('value="lists"');
    expect(html).toContain('value="guests"');
    expect(html).toContain('action="/admin/plugins/events/events/7/duplicate"');
  });

  it('duplicates the event only and opens the copy', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: {
          id: 7, page_type: 'event', name: 'Launch', page_id: 3,
          start: '2026-09-01T18:00', end: null, timezone: '+0800',
          lect: { _type: 'event', kiosk_title: 'Welcome', archived: 'yes', archiving: '', archived_at: '2026-10-01T00:00:00Z' },
        } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ page: { id: 99 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/duplicate', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ scope: 'event' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/99?flash=Event%20duplicated.');
    // Only the event page is created (no lists/guests), and its native date
    // columns plus the full lect ride along.
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      page_type: 'event', name: 'Copy of Launch', page_id: 3,
      start: '2026-09-01T18:00', timezone: '+0800',
      lect: { _type: 'event', kiosk_title: 'Welcome' },
    });
    // A copy of an archived event must be editable.
    expect(Object.keys(posts[0].lect as object)).toEqual(['_type', 'kiosk_title']);
  });

  it('duplicates the event with all guests, re-pointing lists and cloning guests server-side', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const duplicateCalls: Array<Record<string, unknown>> = [];
    let nextId = 99;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', page_id: null, lect: { _type: 'event' } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, page_type: 'mail_list', name: 'VIP', weight: 5, lect: { _type: 'mail_list', name: { en: 'VIP' }, allow_checkin: 'yes', _pointers: { event: '7', edm: '40' } } },
          adhocList(9, 7),
        ], total: 2 });
      }
      // The guests are cloned in the CMS Worker, not streamed back to the plugin.
      if (url.pathname === '/__cms/pages/duplicate' && init?.method === 'POST') {
        duplicateCalls.push(JSON.parse(String(init.body)));
        return Response.json({ count: 1, next_cursor: null, done: true });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ page: { id: nextId++ } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/duplicate', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ scope: 'guests' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/99?flash=Event%20duplicated.%20Guest%20lists%20and%20guests%20are%20copying%20in%20the%20background.');

    const eventCopy = posts.find((p) => p.page_type === 'event');
    const listCopy = posts.find((p) => p.page_type === 'mail_list');

    // The adhoc list is skipped (the copy grows its own), so only the VIP list copies.
    expect(posts.filter((p) => p.page_type === 'mail_list')).toHaveLength(1);
    // The list is re-pointed at the new event and loses its EDM assignment.
    expect(listCopy).toMatchObject({ page_type: 'mail_list', name: 'VIP', weight: 5, lect: { allow_checkin: 'yes', _pointers: { event: '99' } } });
    expect((listCopy?.lect as { _pointers: Record<string, unknown> })._pointers.edm).toBeUndefined();
    expect(eventCopy).toMatchObject({ name: 'Copy of Launch' });
    // A top-level source event (page_id null) must NOT send page_id — the host
    // coerces a null parent to 0 and the page self-FK would reject it.
    expect(eventCopy && 'page_id' in eventCopy).toBe(false);

    // Guests are cloned via one server-side call: source = the old VIP list (8),
    // target = the new list (100), with the fresh-invite transform.
    expect(duplicateCalls).toHaveLength(1);
    expect(duplicateCalls[0]).toMatchObject({
      // Guests are selected by the canonical mail_list pointer, not parent page.
      source_pointer_key: 'mail_list',
      source_pointer_value: '8',
      source_page_type: 'guest',
      target_page_id: 100,
      lect: { status: 'to be invited', _pointers: { event: '99', mail_list: '100' } },
      drop_lect: ['checkin', 'response'],
    });
    expect('source_page_id' in duplicateCalls[0]).toBe(false);
  });

  it('continues guest-list duplication in waitUntil when Worker context is available', async () => {
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: vi.fn((promise: Promise<unknown>) => waits.push(promise)),
    } as unknown as ExecutionContext;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', page_id: null, lect: { _type: 'event' } } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        return Response.json({ page: { id: 99 } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/duplicate', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ scope: 'lists' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }), ctx);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/99?flash=Event%20duplicated.%20Guest%20lists%20are%20copying%20in%20the%20background.');
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waits);
  });
});

describe('event deletion', () => {
  it('allows an archived event to open delete confirmation with guest list and template counts', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { archived: 'yes' } } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } },
          adhocList(9, 7),
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [{ id: 40, page_type: 'edm', name: 'Invite', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('2 guest lists');
    expect(html).toContain('1 email template');
    expect(html).toContain('action="/admin/plugins/events/events/7/delete/start"');
  });

  it('marks an event as deleting and completes a small event in the first bounded pass', async () => {
    let deletingUpdate: Record<string, unknown> | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { venue: 'Hall' } } });
      }
      if (url.pathname === '/__cms/pages/7' && init?.method === 'PUT') {
        deletingUpdate = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: deletingUpdate.lect } });
      }
      if (url.pathname === '/__cms/pages' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/7' && init?.method === 'DELETE') return Response.json({ ok: true });
      if (url.pathname === '/__cms/pages/delete-batch' && init?.method === 'POST') return Response.json({ ok: true });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete/start', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events?flash=Event%20deleted.');
    expect(deletingUpdate).toMatchObject({ lect: { venue: 'Hall', deleting: 'yes' } });
    expect((deletingUpdate?.lect as Record<string, unknown>).deleting_at).toEqual(expect.any(String));
  });

  it('renders a manual continuation when deletion is already marked in progress', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { deleting: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages/7' && init?.method === 'PUT') {
        throw new Error('already deleting events should not be updated again');
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete/start', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Deletion is already in progress.');
    expect(html).toContain('action="/admin/plugins/events/events/7/delete/continue"');
    expect(html).toContain('data-auto="0"');
  });

  it('deletes the event, trashing each list\'s guests server-side then the lists and templates', async () => {
    const removed: number[] = [];
    const batchRemoved: number[][] = [];
    const deleteChildrenCalls: Array<Record<string, unknown>> = [];
    const listQueries: Array<{ page_type: string | null; pointer_key: string | null; pointer_value: string | null; fields: string | null }> = [];
    let deletingUpdate: Record<string, unknown> | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { venue: 'Hall' } } });
      }
      if (url.pathname === '/__cms/pages/7' && init?.method === 'PUT') {
        deletingUpdate = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: deletingUpdate.lect } });
      }
      if (url.pathname === '/__cms/pages' && (init?.method ?? 'GET') === 'GET') {
        listQueries.push({
          page_type: url.searchParams.get('page_type'),
          pointer_key: url.searchParams.get('pointer_key'),
          pointer_value: url.searchParams.get('pointer_value'),
          fields: url.searchParams.get('fields'),
        });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        // fields=id projection: the host returns only ids.
        return Response.json({ pages: [{ id: 8 }, { id: 9 }], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [{ id: 40 }], total: 1 });
      }
      // Guests are trashed server-side by parent, not listed back to the plugin.
      if (url.pathname === '/__cms/pages/delete-children' && init?.method === 'POST') {
        deleteChildrenCalls.push(JSON.parse(String(init.body)));
        return Response.json({ trashed: 1, done: true });
      }
      if (url.pathname === '/__cms/pages/delete-batch' && init?.method === 'POST') {
        batchRemoved.push((JSON.parse(String(init.body)) as { ids: number[] }).ids);
        return Response.json({ ok: true });
      }
      const single = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (single && init?.method === 'DELETE') {
        removed.push(Number(single[1]));
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events?flash=Event%20deleted.');
    expect(deletingUpdate).toMatchObject({ lect: { venue: 'Hall', deleting: 'yes' } });
    expect((deletingUpdate?.lect as Record<string, unknown>).deleting_at).toEqual(expect.any(String));
    // Lists and EDMs are found by the indexed event pointer, projected to ids
    // only — the host never reads or serializes their lect for a teardown.
    expect(listQueries).toEqual(expect.arrayContaining([
      { page_type: 'mail_list', pointer_key: 'event', pointer_value: '7', fields: 'id' },
      { page_type: 'edm', pointer_key: 'event', pointer_value: '7', fields: 'id' },
    ]));
    // Each list's guests are trashed by a server-side delete call selecting on the
    // canonical mail_list pointer (one per list), not by parent page.
    expect(deleteChildrenCalls).toEqual([
      { pointer_key: 'mail_list', pointer_value: '8', page_type: 'guest' },
      { pointer_key: 'mail_list', pointer_value: '9', page_type: 'guest' },
    ]);
    // The event's EDMs are batch-trashed by id (few, group by pointer not parent).
    expect(batchRemoved).toContainEqual([40]);
    // Both lists and the event page itself are removed; the event goes last.
    expect(removed).toEqual([8, 9, 7]);
  });

  it('stops at the pass budget and returns an auto-continuing deletion page', async () => {
    let childCalls = 0;
    const removed: number[] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { deleting: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8 }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/delete-children' && init?.method === 'POST') {
        childCalls += 1;
        return Response.json({ trashed: 100, done: false });
      }
      const single = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (single && init?.method === 'DELETE') {
        removed.push(Number(single[1]));
        return Response.json({ ok: true });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete/continue', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('2800 guest(s) moved to trash');
    expect(html).toContain('1 guest list(s) remain');
    expect(html).toContain('data-auto="1"');
    expect(childCalls).toBe(28);
    expect(removed).toEqual([]);
  });

  it('requires a manual retry when a deletion slice makes no progress', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { deleting: 'yes' } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8 }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/delete-children' && init?.method === 'POST') {
        return Response.json({ trashed: 0, done: false });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/delete/continue', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('No items moved this pass');
    expect(html).toContain('data-auto="0"');
    expect(html).toContain('Press “Continue deletion” to retry.');
  });
});

describe('EDM and labels', () => {
  it('creates a minimal EDM under its event, then hands off to the page editor', async () => {
    let createRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        createRequest = init;
        return Response.json({ page: { id: 12 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ event_id: '7', name: 'Launch invitation' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    // Hands off to the page editor (plugin-rendered EDM edit view), returning to the EDM list.
    expect(response.headers.get('location'))
      .toBe('/admin/pages/12/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Fedm');
    // Grouped to the event by the pointer, not a parent page.
    expect(JSON.parse(String(createRequest?.body))).toMatchObject({
      page_type: 'edm', name: 'Launch invitation',
      lect: { _type: 'edm', name: { mis: 'Launch invitation' }, subject: { mis: 'Launch invitation' }, _pointers: { event: '7' } },
    });
  });

  it('duplicates an EDM under the same event and opens the copy', async () => {
    let createRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', page_id: 7,
          lect: { subject: { en: 'You are invited' }, _pointers: { event: '7' } },
        } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        createRequest = init;
        return Response.json({ page: { id: 88 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/duplicate', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    // Duplicating opens the copy directly in the page editor (no intermediate page).
    expect(response.headers.get('location')).toBe('/admin/pages/88/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Fedm');
    // The copy keeps the event via the cloned `event` pointer.
    expect(JSON.parse(String(createRequest?.body))).toMatchObject({
      page_type: 'edm', name: 'Copy of Invite',
      lect: { subject: { en: 'You are invited' }, _pointers: { event: '7' } },
    });
  });

  it('renders an EDM preview through the Liquid → MJML → HTML pipeline', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch Night', slug: 'launch-night', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', slug: 'invite', page_id: 7,
          lect: {
            subject: { en: 'You are invited' },
            heading: { en: 'Join us in October' },
            featured_image: '/media/pictures/invite-hero.jpg',
            body: { en: '<p>We would love to see you.</p>' },
            rsvp_button: { en: 'RSVP now' },
            bg_color: '#0f172a', text_color: '#e2e8f0', button_color: '#4f46e5',
            _pointers: { event: '7' },
            _blocks: [
              { _type: 'paragraph', _weight: 0, subject: { en: 'Agenda' }, body: { en: '<p>Talks &amp; dinner.</p>' } },
              { _type: 'button', _weight: 1, label: { en: 'Directions' }, url: { en: 'https://maps.example/x' } },
              { _type: 'table', _weight: 2, first_column_width: '120', row: [{ name: { en: 'Date' }, description: { en: '12 Oct' } }] },
            ],
          },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/preview', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', PUBLIC_BASE_URL: 'https://rsvp.eventuai.com' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    // Opts into same-origin framing so the editor's preview pane can embed it.
    expect(response.headers.get('x-cms-frame')).toBe('1');
    const html = await renderedText(response);
    // Compiled to real HTML — no MJML tags survive.
    expect(html).toContain('<!doctype html>');
    expect(html).not.toContain('<mjml');
    expect(html).not.toContain('<mj-');
    expect(html).toContain('role="status"');
    expect(html).toContain('Preview of EDM: Invite');
    expect(html).toContain('href="https://rsvp.eventuai.com/rsvp/launch-night/invite"');
    expect(html).toContain('Open registration form ↗');
    expect(html).toContain('RSVP now');
    // Tokens and blocks rendered.
    expect(html).toContain('Join us in October');
    expect(html).toContain('src="https://rsvp.eventuai.com/media/pictures/invite-hero.jpg"');
    expect(html).toContain('<p>We would love to see you.</p>');
    expect(html.indexOf('Join us in October')).toBeLessThan(html.indexOf('invite-hero.jpg'));
    expect(html.indexOf('invite-hero.jpg')).toBeLessThan(html.indexOf('We would love to see you.'));
    expect(html).toContain('Talks &amp; dinner.');
    expect(html).toContain('href="https://maps.example/x"');
    expect(html).toContain('Directions');
    expect(html).toContain('12 Oct');
    // Styling tokens applied.
    expect(html).toContain('#0f172a'); // bg color
    expect(html).toContain('#4f46e5'); // button color
  });

  it('publishes the event and EDM before rendering a button-triggered preview', async () => {
    const published: number[][] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/publish' && init?.method === 'POST') {
        const ids = (JSON.parse(String(init.body)) as { ids: number[] }).ids;
        published.push(ids);
        return Response.json({ published: ids, errors: [], count: ids.length });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch Night', slug: 'launch-night', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12,
          page_type: 'edm',
          name: 'Invite',
          slug: 'invite',
          lect: { _pointers: { event: '7' }, heading: { mis: 'Join us' }, rsvp_button: { mis: 'RSVP' } },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/preview?language=mis', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(published).toEqual([[7, 12]]);
    expect(await renderedText(response)).toContain('Preview of EDM: Invite');
  });

  it('renders the EDM preview in the requested language', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', page_id: 7,
          lect: {
            subject: { en: 'You are invited', 'zh-hant': '誠邀閣下' },
            heading: { en: 'Join us', 'zh-hant': '誠摯邀請' },
            body: { en: '<p>English body</p>', 'zh-hant': '<p>中文內容</p>' },
            rsvp_button: { en: 'RSVP', 'zh-hant': '回覆出席' },
          },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/preview?language=zh-hant', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('誠摯邀請');     // zh-hant heading
    expect(html).toContain('中文內容');     // zh-hant body
    expect(html).toContain('href="#"');
    expect(html).toContain('回覆出席');
    expect(html).not.toContain('Join us');  // not the English heading
  });

  it('compiles EDM MJML via the MJML API when credentials are set', async () => {
    let mjmlAuth: string | null = null;
    let mjmlBody = '';
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.hostname === 'api.mjml.io') {
        mjmlAuth = new Headers(init?.headers).get('authorization');
        mjmlBody = String(init?.body);
        return Response.json({ html: '<html><body>FROM_MJML_API</body></html>', errors: [] });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'edm', name: 'Invite', page_id: 7, lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' }, featured_image: '/media/pictures/invite-hero.jpg' } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/preview', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', MJML_APP_ID: 'app-1', MJML_SECRET_KEY: 'secret-2' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    // The API's HTML is used, with the admin-only preview banner inserted.
    expect(html).toContain('<body><div role="status"');
    expect(html).toContain('Preview of EDM: Invite');
    expect(html).toContain('FROM_MJML_API');
    // Basic auth uses APP_ID:SECRET_KEY and the body carries the rendered MJML.
    expect(mjmlAuth).toBe(`Basic ${btoa('app-1:secret-2')}`);
    expect(JSON.parse(mjmlBody).mjml).toContain('<mjml>');
    expect(JSON.parse(mjmlBody).mjml).toContain('Join us');
    expect(JSON.parse(mjmlBody).mjml).toContain('<mj-image src="/media/pictures/invite-hero.jpg" />');
  });

  it('sends a test email with the EDM reply-to and bcc applied', async () => {
    let sent: Record<string, unknown> | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', page_id: 7,
          lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' }, sender: 'events@example.com', reply_to: 'rsvp@example.com', bcc: 'archive@example.com, log@example.com' },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const EMAIL = { send: vi.fn(async (message: Record<string, unknown>) => { sent = message; }) };
    const response = await plugin.fetch(request('/__plugin/admin/edm/12/send-test', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ recipient: 'guest@example.com' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    expect(EMAIL.send).toHaveBeenCalledTimes(1);
    expect(sent).toMatchObject({
      from: 'events@example.com',
      to: 'guest@example.com',
      replyTo: 'rsvp@example.com',
      bcc: ['archive@example.com', 'log@example.com'],
    });
  });

  it('does not send when the email-per-second limit is zero', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/limits') {
        return Response.json({ limits: [{ key: 'send_email_per_second', value: 0 }] });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', page_id: 7,
          lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' }, sender: 'events@example.com' },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const EMAIL = { send: vi.fn(async () => undefined) };

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/send-test', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ recipient: 'guest@example.com' }),
    }), env({ CMS_URL: 'https://cms.disabled.test', PLUGIN_SECRET: 'shared-secret', EMAIL }));

    expect(response.status).toBe(200);
    expect(await renderedText(response)).toContain('Email sending is disabled under Plugins → Limits.');
    expect(EMAIL.send).not.toHaveBeenCalled();
  });

  it('paces consecutive deliveries to the configured per-second rate', async () => {
    const sentAt: number[] = [];
    const delivery = { from: 'events@example.com', to: 'guest@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi', edmId: 12 };
    const deliveryEnv = {
      CMS_URL: 'https://cms.pacing.test',
      EMAIL: { send: vi.fn(async () => { sentAt.push(Date.now()); }) },
    } satisfies EdmEnv;

    await deliverQueuedEmail(deliveryEnv, delivery, 20);
    await deliverQueuedEmail(deliveryEnv, delivery, 20);

    expect(sentAt).toHaveLength(2);
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(45);
  });

  it('sends the test email through AWS SES when the AWS vars are configured', async () => {
    let sesBody: string | undefined;
    let sesAuth: string | null | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.hostname === 'email.ap-southeast-1.amazonaws.com') {
        sesBody = String(init?.body);
        sesAuth = new Headers(init?.headers).get('authorization');
        return Response.json({ MessageId: 'ses-1' });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: {
          id: 12, page_type: 'edm', name: 'Invite', page_id: 7,
          lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' }, sender: 'events@example.com' },
        } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/send-test', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ recipient: 'guest@example.com' }),
    }), env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      // No EMAIL binding — SES is the sole backend here.
      AWS_SES_REGION: 'ap-southeast-1',
      AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'secret-key',
    }));

    expect(response.status).toBe(302);
    expect(sesAuth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\//);
    expect(JSON.parse(sesBody ?? '')).toMatchObject({
      FromEmailAddress: 'events@example.com',
      Destination: { ToAddresses: ['guest@example.com'] },
      Content: { Simple: { Subject: { Data: 'Hi' } } },
    });
  });

  it('caches MJML API output in KV and reuses it on the next render', async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => { store.set(key, value); },
    } as unknown as KVNamespace;
    let apiCalls = 0;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.hostname === 'api.mjml.io') {
        apiCalls++;
        return Response.json({ html: '<html><body>CACHED_OUTPUT</body></html>', errors: [] });
      }
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'edm', name: 'Invite', page_id: 7, lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' } } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const e = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', MJML_APP_ID: 'app-1', MJML_SECRET_KEY: 'secret-2', MAIL_TRACKING: kv });
    const preview = () => plugin.fetch(request('/__plugin/admin/edm/12/preview', { headers: { 'x-plugin-secret': 'shared-secret' } }), e);

    const first = await preview();
    const firstHtml = await first.text();
    expect(firstHtml).toContain('Preview of EDM: Invite');
    expect(firstHtml).toContain('CACHED_OUTPUT');
    expect(apiCalls).toBe(1);
    expect(store.size).toBe(1);

    const second = await preview();
    expect(await second.text()).toBe(firstHtml);
    // Served from KV — the API was not hit again.
    expect(apiCalls).toBe(1);
  });

  it('falls back to the built-in compiler when the MJML API errors', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.hostname === 'api.mjml.io') return new Response('rate limited', { status: 429 });
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'edm', name: 'Invite', page_id: 7, lect: { subject: { en: 'Hi' }, heading: { en: 'Join us' } } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm/12/preview', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', MJML_APP_ID: 'app-1', MJML_SECRET_KEY: 'secret-2' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    // Built-in compiler output: real HTML, no MJML tags, with the heading.
    expect(html).toContain('<!doctype html>');
    expect(html).not.toContain('<mj-');
    expect(html).toContain('Join us');
  });

});

describe('EDM edit view (plugin-rendered page editor)', () => {
  it('declares plugin-rendered edit and new views in the manifest', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({ PLUGIN_SECRET: 'shared-secret' }));
    await expect(response.json()).resolves.toMatchObject({
      editViews: ['edm', 'guest'],
      newViews: ['event'],
    });
  });

  it('links the EDM list straight to the page editor (no intermediate page)', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [{ id: 50, page_type: 'edm', name: 'Save the date', page_id: 12, lect: { subject: { en: 'Hi' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'event') {
        return Response.json({ pages: [{ id: 12, page_type: 'event', name: 'Gala', lect: {} }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/edm', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('href="/admin/pages/50/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Fedm"');
    // The old standalone landing page (/edm/50 with no sub-route) is not linked.
    expect(html).not.toContain('href="/admin/plugins/events/edm/50"');
  });

  it('forwards a bare /edm/:id to the page editor', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    const response = await plugin.fetch(request('/__plugin/admin/edm/50', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/pages/50/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Fedm');
  });

  function editContext(overrides: Record<string, unknown> = {}) {
    return {
      mode: 'edit',
      action: '/admin/pages/50',
      backHref: '/admin/plugins/events/edm/50',
      language: 'mis',
      pageType: 'edm',
      page: {
        id: 50,
        name: 'Save the date',
        slug: 'save-the-date',
        pageType: 'edm',
        weight: 5,
        start: null,
        end: null,
        timezone: null,
        editors: null,
        lect: JSON.stringify({
          _type: 'edm',
          _pointers: { event: '12' },
          sender: 'events@example.com',
          subject: { mis: 'You are invited' },
          featured_image: '/media/pictures/invite-hero.jpg',
          _blocks: [
            { _type: 'paragraph', _weight: 0, subject: { mis: 'Welcome' }, body: { mis: 'See you there' } },
            // Reproduces the old editor bug: saving omitted #1@_type, so CMS
            // persisted `default` even though the picture value survived.
            { _type: 'default', _weight: 1, picture: '/media/pictures/invite.jpg', caption: { mis: 'Hero' } },
          ],
        }),
      },
      versions: [],
      ...overrides,
    };
  }

  it('renders the bespoke EDM editor and wraps it in CMS chrome', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') {
        return Response.json({ page: { id: 12, page_type: 'event', name: 'Town & Country', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext()),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    expect(response.headers.get('x-cms-client-view')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/sections/edm-edit.liquid');
    const payload = await response.clone().json() as {
      action: string;
      name: string;
      eventId: number;
      eventName: string;
      sender: string;
      subject: { name: string; value: string };
      featured_image_field: { name: string; value: string; templateName: string };
      blocks: Array<{ fields: Array<{ name: string; value: string }>; deleteAction: string }>;
      previewHref: string;
      previewPublishAction: string;
      previewLangs: Array<{ href: string }>;
      responseSwitchFields: Array<{ name: string; value: string }>;
    };
    // Form posts back to the CMS save handler.
    expect(payload.action).toBe('/admin/pages/50');
    // Page-basics carried as hidden fields + the event pointer.
    expect(payload.eventId).toBe(12);
    // Template name, sender attribute (@field) and subject value (.field|lang).
    expect(payload.name).toBe('Save the date');
    expect(payload.sender).toBe('events@example.com');
    expect(payload.subject).toMatchObject({ name: '.subject|mis', value: 'You are invited' });
    expect(payload.featured_image_field).toMatchObject({
      name: '@featured_image',
      value: '/media/pictures/invite-hero.jpg',
      templateName: 'snippets/pagefield/picture/basic',
    });
    // The paragraph block is rendered with #<index> field names + a delete action.
    expect(payload.blocks[0].fields[0]).toMatchObject({ name: '#0.subject|mis', value: 'Welcome' });
    expect(payload.blocks[0].deleteAction).toBe('block-delete:0');
    expect(payload.blocks[1].fields[0]).toMatchObject({ name: '#1@picture', value: '/media/pictures/invite.jpg' });
    // The parent event name appears in the header.
    expect(payload.eventName).toBe('Town & Country');
    // The preview pane is embedded as a same-origin iframe, scoped to the language,
    // with per-language tabs that retarget it.
    expect(payload.previewHref).toBe('/admin/plugins/events/edm/50/preview?language=mis');
    expect(payload.previewPublishAction).toBe('/admin/plugins/events/edm/50/preview?language=mis');
    expect(payload.previewLangs.some((lang) => lang.href === '/admin/plugins/events/edm/50/preview?language=en')).toBe(true);
    expect(payload.responseSwitchFields[0]).toMatchObject({ name: '@quick_confirm', value: 'no' });

    const html = await renderedText(response);
    expect(html).toContain('id="edm-name"');
    expect(html).toContain('id="edm-slug"');
    expect(html).toContain('name="slug" value="save-the-date"');
    expect(html).not.toContain('Internal only — not shown to guests.');
    expect(html).toContain('name="@sender"');
    expect(html).toContain('<h2 class="text-lg font-bold text-gray-900">Sender</h2>');
    expect(html).toContain('name=".subject|mis"');
    expect(html).toContain('data-picture-url type="text" name="@featured_image"');
    expect(html.indexOf('name=".heading|mis"')).toBeLessThan(html.indexOf('name="@featured_image"'));
    expect(html.indexOf('name="@featured_image"')).toBeLessThan(html.indexOf('name=".body|mis"'));
    expect(html).toContain('name="#0.subject|mis"');
    expect(html).toContain('name="#0.body|mis"');
    expect(html).toContain('name="#0@_type" value="paragraph"');
    expect(html).toContain('name="#1@_type" value="picture"');
    expect(html).toContain('data-picture-url type="text" name="#1@picture"');
    expect(html).not.toContain('type="url" name="#1@picture"');
    expect(html).toContain('data-picture-url type="text" name="@thankyou_picture"');
    expect(html).not.toContain('type="url" name="@thankyou_picture"');
    expect(html).not.toContain('/admin/plugins/events/assets/picture-upload.js');
    expect(html.indexOf('RSVP &amp; response pages')).toBeLessThan(html.indexOf('<summary class="text-lg font-bold text-gray-900 cursor-pointer">Styling</summary>'));

    const htmlWithPresence = await renderView(views(), '/sections/edm-edit.liquid', {
      ...payload,
      cmsEditPresence: { pageId: '50', currentUserId: '42', userAvatar: '' },
    });
    expect(htmlWithPresence).toContain('id="presence-bar"');
    expect(htmlWithPresence).toContain('data-page-id="50"');
    expect(htmlWithPresence).toContain('data-editor-form');
    expect(htmlWithPresence).toContain('method="post" action="/admin/plugins/events/edm/50/preview?language=mis" target="_blank"');
    expect(htmlWithPresence).toContain('<script src="/admin/plugins/events/assets/editor-scroll.js" defer></script>');
    expect(htmlWithPresence).toContain('<script src="/admin/plugins/events/assets/event-new.js" defer></script>');
  });

  it('uses a supported-type selector for RSVP custom-input rows', async () => {
    const context = editContext();
    const page = context.page as { lect: string };
    page.lect = JSON.stringify({
      _type: 'edm',
      _pointers: { event: '12' },
      _blocks: [{
        _type: 'rsvp-custom',
        _weight: 0,
        custom_input: [{ required: 'yes', type: 'select', label: { mis: 'Meal preference' }, default_value: { mis: 'veg:Vegetarian|meat:Meat' } }],
      }, {
        _type: 'table',
        _weight: 1,
        row: [
          { _weight: 8, name: { mis: 'Later row' }, description: { mis: 'Second' } },
          { _weight: 2, name: { mis: 'Earlier row' }, description: { mis: 'First' } },
        ],
      }],
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') return Response.json({ page: { id: 12, page_type: 'event', name: 'Gala', lect: {} } });
      return new Response('not found', { status: 404 });
    }));

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(context),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    const payload = await response.clone().json() as {
      blocks: Array<{ rows: Array<{ canDelete: boolean; weightName: string; weightValue: number; fields: Array<{ inputName: string; type: string; options: Array<{ value: string; selected: boolean }> }> }> }>;
    };
    const typeField = payload.blocks[0].rows[0].fields.find((field) => field.inputName === '#0.custom_input[0]@type');
    expect(payload.blocks[0].rows[0].canDelete).toBe(false);
    expect(payload.blocks[0].rows[0]).toMatchObject({ weightName: '#0.custom_input[0]@_weight', weightValue: 0 });
    expect(payload.blocks[1].rows.map((row) => row.weightName)).toEqual([
      '#1.row[1]@_weight',
      '#1.row[0]@_weight',
    ]);
    expect(payload.blocks[1].rows.map((row) => row.weightValue)).toEqual([2, 8]);
    expect(typeField?.type).toBe('select');
    expect(typeField?.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 'select', selected: true }),
      expect.objectContaining({ value: 'textarea', selected: false }),
    ]));

    const html = await renderedText(response);
    expect(html).toContain('data-weight-sortable');
    expect(html).toContain('data-weight-sortable-handle');
    expect(html).toContain('name="#0.custom_input[0]@_weight"');
    expect(html).toContain('name="#0.custom_input[0]@type"');
    expect(html).toContain('>Select<');
    expect(html).not.toContain('value="block-item-delete:0|custom_input|0"');
  });

  it('shows Custom Input remove buttons when more than one input remains', async () => {
    const context = editContext();
    const page = context.page as { lect: string };
    page.lect = JSON.stringify({
      _type: 'edm',
      _pointers: { event: '12' },
      _blocks: [{
        _type: 'rsvp-custom',
        _weight: 0,
        custom_input: [
          { type: 'text', label: { mis: 'Dietary requirements' } },
          { type: 'text', label: { mis: 'Accessibility requirements' } },
        ],
      }],
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/12') return Response.json({ page: { id: 12, page_type: 'event', name: 'Gala', lect: {} } });
      return new Response('not found', { status: 404 });
    }));

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(context),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('value="block-item-delete:0|custom_input|0"');
    expect(html).toContain('value="block-item-delete:0|custom_input|1"');
  });

  it('renders the new event override with simple details and use cases', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/credits') {
        return Response.json({ balance: 1000, credits: [
          { key: 'create_event', value: 100 },
          { key: 'create_guest_list', value: 25 },
          { key: 'create_edm', value: 50 },
        ] });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        mode: 'new',
        action: '/admin/pages',
        backHref: '/admin/plugins/events/events',
        pageType: 'event',
        page: {
          id: '',
          name: '',
          slug: '',
          pageType: 'event',
          weight: 0,
          start: '2026-09-01T18:00:00',
          end: '2026-09-01T21:00:00',
          timezone: '+0800',
          editors: null,
          lect: JSON.stringify({ event_use_case: 'rsvp_plus_one' }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/sections/event-new.liquid');
    const html = await renderedText(response);
    expect(html).toContain('action="/admin/plugins/events/events/new"');
    expect(html).toContain('data-editor-form');
    expect(html).toContain('name="page_type" value="event"');
    expect(html).toContain('id="event-name"');
    expect(html).toContain('id="event-slug"');
    expect(html).toContain('name="slug"');
    expect(html).toContain('<script src="/admin/plugins/events/assets/event-new.js" defer></script>');
    expect(html).toContain('name="start" type="datetime-local" value="2026-09-01T18:00"');
    expect(html).toContain('name="end" type="datetime-local" value="2026-09-01T21:00"');
    expect(html).toContain('name="timezone"');
    expect(html).toContain('<option value="+0800" selected>Hong Kong (UTC+08:00)</option>');
    expect(html).toContain('name="@event_use_case" value="manual_qr_single"');
    expect(html).toContain('Guest list, single session, manually send QR code for checkin');
    expect(html).toContain('name="@event_use_case" value="rsvp_plus_one" checked');
    expect(html).toContain('Label Printing with RFID tracking');
    // Every event gets one auto-created Adhoc guest list. Manual QR creates no
    // EDM; the RSVP/QR use cases also seed two EDM templates.
    expect(html).toContain('>125 credits</span>');
    expect(html).toContain('>225 credits</span>');
    expect(html).toContain('One-time setup cost.');
  });

  it('creates an event through the plugin route and redirects to the new event dashboard', async () => {
    const creates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        expect(init.headers).toMatchObject({
          'x-cms-signature': expect.stringMatching(/^v1=/),
          'x-plugin-id': 'events',
        });
        const body = JSON.parse(String(init.body));
        creates.push(body);
        return Response.json({
          page: {
            id: body.page_type === 'event' ? 77 : 100 + creates.length,
            page_type: body.page_type,
            name: body.name,
            slug: body.slug ?? body.name,
            lect: body.lect ?? {},
          },
        }, { status: 201 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [], total: 0 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/new', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-plugin-secret': 'shared-secret',
        'x-cms-user': cmsUser('admin'),
      },
      body: new URLSearchParams({
        page_type: 'event',
        name: 'Launch',
        slug: 'launch',
        weight: '7',
        start: '2026-09-01T18:00',
        end: '2026-09-01T21:00',
        timezone: '+0800',
        '@type': 'event',
        '@event_use_case': 'rsvp_qr_single',
      }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/77');
    expect(creates).toEqual([
      {
        page_type: 'event',
        name: 'Launch',
        slug: 'launch',
        weight: 7,
        start: '2026-09-01T18:00',
        end: '2026-09-01T21:00',
        timezone: '+0800',
        lect: {
          type: 'event',
          event_use_case: 'rsvp_qr_single',
          sample_edms_seeded: 'yes',
        },
      },
      expect.objectContaining({
        page_type: 'edm',
        name: 'Sample RSVP EDM',
        lect: expect.objectContaining({
          sample_kind: 'sample-rsvp',
          subject: { mis: 'RSVP for Launch' },
          _pointers: { event: '77' },
        }),
      }),
      expect.objectContaining({
        page_type: 'edm',
        name: 'Sample QR code confirmation EDM',
        lect: expect.objectContaining({
          sample_kind: 'sample-qr',
          subject: { mis: 'QR code confirmation for Launch' },
          _pointers: { event: '77' },
        }),
      }),
    ]);
  });

  it('renders the bespoke guest editor with RSVP custom fields from the event', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: {
          id: 7,
          page_type: 'event',
          name: 'Town & Country',
          lect: {
            _blocks: [
              {
                _type: 'rsvp-custom',
                _id: 'diet-block',
                title: { mis: 'RSVP Details' },
                custom_input: [
                  { type: 'select', required: 'yes', label: { mis: 'Diet' }, default_value: 'vegan:Vegan|meat:Meat' },
                ],
              },
            ],
          },
        } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/9',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: {
          id: 9,
          name: 'Ada Lovelace',
          slug: 'ada-lovelace',
          pageType: 'guest',
          page_id: 8,
          lect: JSON.stringify({
            _type: 'guest',
            name: { mis: 'Ada Lovelace' },
            first_name: { mis: 'Ada' },
            last_name: { mis: 'Lovelace' },
            picture: '/media/pictures/ada.jpg',
            email: 'ada@example.com',
            phone: '+85290001000',
            cc: 'assistant@example.com',
            organization: 'Analytical Engines',
            job_title: 'Mathematician',
            contact_id: '200',
            allow_refill: 'yes',
            primary_guest: '123',
            max_main_checkin: '2',
            nationality: 'GB',
            parent: 'Ada Sr.',
            rsvp_code: 'RSVP-123',
            status: 'confirmed',
            checkin_remark: 'Front desk note',
            qrcode_remark: 'QR note',
            not_send: 'true',
            no: '42',
            prefix: 'Ms',
            prefer_language: 'en',
            zh_hant_name: 'Ada ZH-Hant',
            zh_hans_name: 'Ada ZH-Hans',
            wechat: 'ada-wechat',
            total_guests: '3',
            plus_guests: '1',
            companion_model: 'linked-v1',
            companion_links: [{ guest_id: 44, source_key: 'rsvp-plus-one-1', name: 'Charles Babbage', organization: 'Difference Engine Ltd' }],
            latest_response: {
              latest: {
                'rsvp-plus-one-1:name': 'Charles Babbage',
                'rsvp-plus-one-1:organization': 'Difference Engine Ltd',
                'rsvp-plus-one-1:diet': 'Vegetarian',
              },
            },
            color_tag: 'blue',
            remarks: 'VIP guest',
            qrcode: 'ticket-qr-123',
            paired_qrcode: 'BADGE-QR-789',
            barcode: 'BAR-456',
            _pointers: { event: '7', mail_list: '8' },
            rsvp_custom_diet: 'vegan',
          }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-chrome')).toBe('1');
    const payload = await response.clone().json() as Record<string, unknown>;
    const html = await renderedText(response);
    expect(html).toContain('action="/admin/pages/9"');
    expect(html).toContain('name="page_type" value="guest"');
    expect(html).toContain('name="page_id" value="8"');
    expect(html).toContain('name="*mail_list" value="8"');
    expect(html).toContain('name="return_to" value="/admin/plugins/events/rsvp/8"');
    expect(html).toContain('Town &amp; Country');
    expect(html).toContain('name="@phone"');
    expect(html).toContain('name="*contact" value="200"');
    expect(html).toContain('name="@picture"');
    expect(html).toContain('value="/media/pictures/ada.jpg"');
    expect(html).not.toContain('name="@primary_guest"');
    expect(html).toContain('/admin/plugins/events/rsvp/8/guests/9/primary-guest');
    expect(html).toContain('Guest 123');
    expect(html).toContain('name="@max_main_checkin"');
    expect(html).toContain('value="2"');
    expect(html).toContain('name="@nationality"');
    expect(html).toContain('value="GB"');
    expect(html).toContain('name="@rsvp_code"');
    expect(html).toContain('value="RSVP-123"');
    expect(html).toContain('name="@checkin_remark"');
    expect(html).toContain('Front desk note');
    expect(html).toContain('name="@qrcode_remark"');
    expect(html).toContain('QR note');
    expect(html).toContain('name="@not_send"');
    expect(html).toContain('name="@zh_hant_name"');
    expect(html).toContain('value="Ada ZH-Hant"');
    expect(html).toContain('name="@total_guests"');
    expect(html).toContain('value="3"');
    expect(html).toContain('Named companion guests');
    expect(html).toContain('Unnamed plus guests');
    expect(html).toContain('Charles Babbage');
    expect(html).toContain('Difference Engine Ltd');
    expect(html).toContain('Unnamed plus guest');
    expect(html).toContain('/admin/plugins/events/rsvp/8/guests/44/qrcode');
    expect(html).toContain('name="@color_tag"');
    expect(html).toContain('<option value="blue" selected>blue</option>');
    expect(html).toContain('name="@qrcode"');
    expect(html).toContain('value="ticket-qr-123"');
    expect(html).toContain('name="@paired_qrcode"');
    expect(html).toContain('value="BADGE-QR-789"');
    expect(html).toContain('name="@barcode"');
    expect(html).toContain('value="BAR-456"');
    expect(html).toContain('data-guest-qr-preview');
    expect(html).toContain(`data-guest-qr-payload="${compactCheckinCode(8, 9)}"`);
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/9/qrcode"');
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/9/qrcode.png" download');
    expect(html).toContain('Open full QR ticket');
    expect(html).not.toContain('name=".last_name|mis"');
    expect(html).toContain('name="@display_name"');
    expect(html).toContain('name="@bio"');
    expect(html).toContain('Additional information');
    expect(html).toContain('name="@rsvp_custom_diet"');
    expect(html).toContain('<option value="vegan" selected>Vegan</option>');

    const htmlWithPresence = await renderView(views(), '/sections/guest-form.liquid', {
      ...payload,
      cmsEditPresence: { pageId: '9', currentUserId: '42', userAvatar: '' },
    });
    expect(htmlWithPresence).toContain('id="presence-bar"');
    expect(htmlWithPresence).toContain('data-page-id="9"');
    expect(htmlWithPresence).toContain('data-editor-form');
  });

  it('uses the newest matching public RSVP answer for additional-information fields', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/ingest/submissions') return Response.json({ scanned: 0, created: 0, more: false });
      if (url.pathname === '/__cms/pages/9') {
        return Response.json({ page: {
          id: 9,
          page_type: 'guest',
          page_id: 8,
          name: 'Ada Lovelace',
          lect: { _pointers: { event: '7', mail_list: '8' } },
        } });
      }
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: {
          id: 7,
          page_type: 'event',
          name: 'Town & Country',
          lect: { _blocks: [{
            _type: 'rsvp-custom',
            custom_input: [
              { type: 'text', label: { mis: 'Dietary requirements' } },
              { type: 'text', required: 'yes', label: { mis: 'Accessibility requirements' } },
            ],
          }] },
        } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'rsvp_response') {
        return Response.json({ pages: [
          {
            id: -1001,
            uuid: 'response-old',
            page_type: 'rsvp_response',
            page_id: 9,
            lect: {
              submitted_at: '2026-07-20T09:00:00Z',
              answers: {
                'rsvp-custom-dietary-requirements': 'Vegetarian',
                'rsvp-custom-accessibility-requirements': 'No assistance needed',
              },
            },
          },
          {
            id: -1002,
            uuid: 'response-new',
            page_type: 'rsvp_response',
            page_id: 9,
            lect: {
              submitted_at: '2026-07-21T09:00:00Z',
              answers: {
                'rsvp-custom-dietary-requirements': 'Vegan',
                'rsvp-custom-accessibility-requirements': 'Wheelchair access',
              },
            },
          },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/9',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: {
          id: 9,
          name: 'Ada Lovelace',
          slug: 'ada-lovelace',
          pageType: 'guest',
          page_id: 8,
          lect: JSON.stringify({ _pointers: { event: '7', mail_list: '8' } }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const payload = await response.clone().json() as {
      adminCustomFields: Array<{ key: string; value: string; placeholder: string }>;
    };
    expect(payload.adminCustomFields).toContainEqual(expect.objectContaining({
      key: 'rsvp_custom_dietary_requirements',
      value: '',
      placeholder: 'Vegan',
    }));
    expect(payload.adminCustomFields).toContainEqual(expect.objectContaining({
      key: 'rsvp_custom_accessibility_requirements',
      value: 'Wheelchair access',
      placeholder: '',
      required: true,
    }));
    const html = await renderedText(response);
    expect(html).toMatch(/name="@rsvp_custom_dietary_requirements"[^>]*value=""[^>]*placeholder="Vegan"/);
    expect(html).not.toMatch(/name="@rsvp_custom_dietary_requirements"[^>]*value="Vegan"/);
    expect(html).toMatch(/name="@rsvp_custom_accessibility_requirements"[^>]*value="Wheelchair access"[^>]*placeholder=""[^>]*required/);
  });

  it('renders an RSVP-created companion as an independent guest linked to its primary', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/55',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: {
          id: 55,
          name: 'Charles Babbage',
          slug: 'charles-babbage',
          pageType: 'guest',
          page_id: 8,
          lect: JSON.stringify({ primary_guest: '9', primary_guest_name: 'Ada Lovelace', companion_answers: [{ label: 'Diet', value: 'Vegetarian' }], organization: 'Difference Engine Ltd', _pointers: { mail_list: '8', event: '7', primary_guest: '9' } }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('Named companion of');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Diet');
    expect(html).toContain('Vegetarian');
    expect(html).toContain('/admin/pages/9/edit');
  });

  it('renders guest Activity from RSVP, check-in and sent EDM history', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Town & Country', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/50') {
        return Response.json({ page: {
          id: 50,
          page_type: 'edm',
          name: 'Annual invite',
          lect: {
            _blocks: [{
              _type: 'rsvp-custom',
              custom_input: [
                { label: { mis: 'How did you hear about this event' } },
                { label: { mis: 'Accessibility requirements' } },
              ],
            }],
          },
        } });
      }
      if (url.pathname === '/__cms/pages/51') {
        return Response.json({ page: {
          id: 51,
          page_type: 'edm',
          name: 'Reminder invite',
          lect: {
            _blocks: [{
              _type: 'rsvp-custom',
              custom_input: [{ label: { mis: 'Parking requirements' } }],
            }],
          },
        } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/9',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: {
          id: 9,
          name: 'Ada Lovelace',
          slug: 'ada-lovelace',
          pageType: 'guest',
          page_id: 8,
          lect: JSON.stringify({
            _type: 'guest',
            name: { mis: 'Ada Lovelace' },
            email: 'ada@example.com',
            status: 'confirmed',
            // Refill re-opened for eDM 51 only.
            refill: [{ edm: '51' }],
            _pointers: { event: '7', mail_list: '8' },
            response: [
              { status: 'confirmed', date: '2026-06-25T09:30:00Z', message: 'Looking forward to it', _ref: 'response-50' },
              { status: 'confirmed', date: '2026-06-25T10:30:00Z', message: 'Updated response', _ref: 'response-51' },
            ],
            checkin: [{ status: 'checked-in', date: '2026-06-26T01:15:00Z', message: 'front desk' }],
            sent_edm: [{ edm: '50', date: '2026-06-24T08:00:00Z', message: 'manual send' }],
            latest_response: {
              admin: { 'rsvp-custom-internal-note': 'Do not display' },
              '50': {
                'rsvp-custom-how-did-you-hear-about-this-event': 'From Instagram',
                'rsvp-custom-accessibility-requirements': 'No',
                status: 'confirmed',
                submitted_at: '2026-06-25T09:30:00Z',
                _ref: 'response-50',
              },
              '51': {
                'rsvp-custom-parking-requirements': 'Accessible parking space',
                status: 'confirmed',
                submitted_at: '2026-06-25T10:30:00Z',
                _ref: 'response-51',
              },
            },
          }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Activity');
    expect(html).toContain('Response');
    expect(html).toContain('Confirmed');
    expect(html).toContain('Looking forward to it');
    expect(html).toContain('Check-in');
    expect(html).toContain('front desk');
    expect(html).toContain('Sent eDM');
    expect(html).toContain('Annual invite');
    expect(html).toContain('manual send');
    expect(html).toContain('Custom information');
    expect(html).toContain('How did you hear about this event:');
    expect(html).toContain('From Instagram');
    expect(html).toContain('Accessibility requirements:');
    expect(html).toContain('Parking requirements:');
    expect(html.match(/From Instagram/g)).toHaveLength(2);
    expect(html.match(/Accessible parking space/g)).toHaveLength(2);
    expect(html).toContain('data-response-edm-id="50"');
    expect(html).toContain('data-response-edm-id="51"');
    expect(html).toContain('Re-open (refill)');
    expect(html).toContain('data-response-heading class="flex flex-wrap items-center justify-between gap-3"');
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/9/preview?edm=50" target="_blank"');
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/9/preview?edm=51" target="_blank"');
    // One refill checkbox per eDM — each with its own repeater row — and only
    // the eDM listed in `refill` is ticked.
    expect(html).toMatch(/type="checkbox" name="\.refill\[0]@edm" value="50" form="guest-form"(?! checked)/);
    expect(html).toMatch(/type="checkbox" name="\.refill\[1]@edm" value="51" form="guest-form" checked/);
    // Every checkbox carries an empty twin so unticking clears the stored row.
    expect(html.match(/type="hidden" name="\.refill\[\d]@edm" value=""/g)).toHaveLength(2);
    expect(html).not.toContain('/responses/50/reopen');
    expect(html.match(/data-activity-response-details/g)).toHaveLength(2);
    expect(html).not.toMatch(/<details[^>]*data-activity-response-details[^>]*\sopen(?:\s|>)/);
    expect(html).not.toContain('Do not display');
    expect(html.indexOf('Custom information')).toBeLessThan(html.indexOf('Activity'));
  });

  it('shows only the latest submission per email title in Response while keeping every detail in Activity', async () => {
    const responsePages = [
      {
        id: -1001,
        uuid: 'response-first',
        page_type: 'rsvp_response',
        page_id: 9,
        name: 'Ada — confirmed',
        lect: {
          edm_id: '50',
          status: 'confirmed',
          submitted_at: '2026-06-25T09:30:00Z',
          applied_at: '2026-06-25T09:31:00Z',
          answers: { 'rsvp-custom-parking-requirements': 'No parking needed' },
        },
      },
      {
        id: -1002,
        uuid: 'response-second',
        page_type: 'rsvp_response',
        page_id: 9,
        name: 'Ada — confirmed',
        lect: {
          edm_id: '51',
          status: 'confirmed',
          submitted_at: '2026-06-26T11:00:00Z',
          applied_at: '2026-06-26T11:01:00Z',
          answers: { 'rsvp-custom-parking-requirements': 'Accessible parking space' },
        },
      },
    ];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/ingest/submissions') return Response.json({ scanned: 0, created: 0, more: false });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'rsvp_response') {
        return Response.json({ pages: responsePages, total: responsePages.length });
      }
      if (url.pathname === '/__cms/pages/9') {
        return Response.json({ page: {
          id: 9,
          page_type: 'guest',
          page_id: 8,
          name: 'Ada Lovelace',
          lect: {
            status: 'confirmed',
            _pointers: { event: '7', mail_list: '8' },
            response: [
              { status: 'confirmed', date: '2026-06-25T09:30:00Z', _ref: 'response-first' },
              { status: 'confirmed', date: '2026-06-26T11:00:00Z', _ref: 'response-second' },
            ],
            // Only the newest submit survives here — the history must not
            // depend on this collapsed snapshot.
            latest_response: {
              '50': {
                'rsvp-custom-parking-requirements': 'No parking needed',
                submitted_at: '2026-06-25T09:30:00Z',
                _ref: 'response-first',
              },
              '51': {
                'rsvp-custom-parking-requirements': 'Accessible parking space',
                submitted_at: '2026-06-26T11:00:00Z',
                _ref: 'response-second',
              },
            },
          },
        } });
      }
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/50') {
        return Response.json({ page: {
          id: 50,
          page_type: 'edm',
          name: 'Annual invite',
          lect: { _blocks: [{ _type: 'rsvp-custom', custom_input: [{ label: { mis: 'Parking requirements' } }] }] },
        } });
      }
      if (url.pathname === '/__cms/pages/51') {
        return Response.json({ page: {
          id: 51,
          page_type: 'edm',
          // A different EDM can reuse the same visible email title.
          name: 'Annual invite',
          lect: { _blocks: [{ _type: 'rsvp-custom', custom_input: [{ label: { mis: 'Parking requirements' } }] }] },
        } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/9',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: { id: 9, name: 'Ada Lovelace', slug: 'ada-lovelace', pageType: 'guest', page_id: 8, lect: '{}' },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    // Response is a latest-per-title summary, so only the newer of the two
    // EDM records named "Annual invite" appears there.
    expect(html.match(/data-response-submission/g)).toHaveLength(1);
    expect(html).toContain('data-response-ref="response-second"');
    expect(html).not.toContain('data-response-ref="response-first"');
    // Activity retains both collapsed submission details.
    expect(html.match(/data-activity-response-details/g)).toHaveLength(2);
    expect(html).toContain('data-response-edm-id="50"');
    expect(html).toContain('data-response-edm-id="51"');
    expect(html.match(/No parking needed/g)).toHaveLength(1);
    expect(html.match(/Accessible parking space/g)).toHaveLength(2);
    // Rendered in the runtime's local zone — assert the day, not the offset.
    expect(html).toMatch(/2026-06-25 \d{2}:\d{2}/);
    expect(html).toMatch(/2026-06-26 \d{2}:\d{2}/);
  });

  it('refreshes public submissions before rendering the guest refill checkbox', async () => {
    let submissionsRefreshed = false;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/ingest/submissions' && init?.method === 'POST') {
        submissionsRefreshed = true;
        return Response.json({ scanned: 1, created: 1, more: false });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'rsvp_response') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/9') {
        return Response.json({ page: {
          id: 9,
          page_type: 'guest',
          page_id: 8,
          name: 'Ada Lovelace',
          slug: 'ada-lovelace',
          weight: 0,
          lect: {
            refill: submissionsRefreshed ? [] : [{ edm: '50' }],
            latest_response: {
              '50': {
                'rsvp-custom-diet': 'Vegan',
                submitted_at: '2026-07-22T10:00:00Z',
              },
            },
            _pointers: { event: '7', mail_list: '8' },
          },
        } });
      }
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/50') {
        return Response.json({ page: { id: 50, page_type: 'edm', name: 'Invite', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({
        action: '/admin/pages/9',
        backHref: '/admin/plugins/events/rsvp/8',
        pageType: 'guest',
        page: {
          id: 9,
          name: 'Ada Lovelace',
          slug: 'ada-lovelace',
          pageType: 'guest',
          page_id: 8,
          // This is the stale snapshot the CMS loaded before the plugin pulled
          // the just-submitted refill response.
          lect: JSON.stringify({
            refill: [{ edm: '50' }],
            latest_response: { '50': { 'rsvp-custom-diet': 'Vegetarian' } },
            _pointers: { event: '7', mail_list: '8' },
          }),
        },
      })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(submissionsRefreshed).toBe(true);
    const html = await renderedText(response);
    expect(html).not.toMatch(/name="\.refill\[0]@edm" value="50"[^>]* checked/);
    expect(html).toContain('Vegan');
    expect(html).not.toContain('Vegetarian');
  });

  it('does not serve the old plugin guest edit URL', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/9', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(404);

    const post = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/9', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(post.status).toBe(404);
  });

  it('falls back (404) for existing events and unrelated page types', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    const eventEdit = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({ pageType: 'event' })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(eventEdit.status).toBe(404);

    const other = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/json' },
      body: JSON.stringify(editContext({ pageType: 'article' })),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(other.status).toBe(404);
  });

  it('rejects the edit view without the shared secret', async () => {
    const response = await plugin.fetch(request('/__plugin/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(editContext()),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(response.status).toBe(403);
  });
});

describe('event tooling (reorder, import, all-guests, QR)', () => {
  it('persists guest-list order by writing each list weight', async () => {
    const updates: Array<{ id: string; body: unknown }> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (init?.method === 'PUT') {
        updates.push({ id: url.pathname.split('/').pop()!, body: JSON.parse(String(init.body)) });
        return Response.json({ page: {} });
      }
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/9') return Response.json({ page: { id: 9, page_type: 'mail_list', name: 'General', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/reorder-guest-lists', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({ reorder: [{ id: 9, weight: 0 }, { id: 8, weight: 1 }] }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(updates).toEqual([
      { id: '9', body: { weight: 0 } },
      { id: '8', body: { weight: 1 } },
    ]);
  });

  it('reorders sessions by writing an in-place weight (never moving array rows)', async () => {
    let updateBody: { lect?: { session?: Array<{ _weight?: number }> } } | undefined;
    const sessions = [{ name: { en: 'Keynote' } }, { name: { en: 'Lunch' } }, { name: { en: 'Workshop' } }];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7' && init?.method === 'PUT') {
        updateBody = JSON.parse(String(init.body));
        return Response.json({ page: { id: 7 } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { session: sessions } } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    // New display order = [original idx 2, 0, 1] → weights idx0=1, idx1=2, idx2=0.
    const response = await plugin.fetch(request('/__plugin/admin/events/7/reorder-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({ order: [2, 0, 1] }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    // Only `_weight` is patched, in the original array order — no row data moves.
    expect(updateBody?.lect?.session).toEqual([{ _weight: 1 }, { _weight: 2 }, { _weight: 0 }]);
  });

  it('rejects a session reorder whose indices do not cover every row', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { session: [{}, {}] } } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/reorder-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plugin-secret': 'shared-secret' },
      body: JSON.stringify({ order: [0, 0] }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(400);
    expect(cmsFetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'PUT' }));
  });

  it('imports guests into per-list groups, creating missing lists', async () => {
    const listCreates: Array<Record<string, unknown>> = [];
    const guestCreates: Array<Record<string, unknown>> = [];
    const guestQueryPointers: string[] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } },
          { id: 10, page_type: 'mail_list', name: 'Staff', lect: { _pointers: { event: '7' } } },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQueryPointers.push(url.searchParams.get('pointer_values') ?? '');
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.page_type === 'mail_list') listCreates.push(body);
        if (body.page_type === 'guest') guestCreates.push(body);
        return Response.json({ page: { id: 99, name: body.name } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const csv = '\uFEFFguest_list_name,name,primary_email,cc_email,company,job_title\nVIP,Ada,ada@x.io,pa@x.io,Analytical Engines,Engineer\nStaff,Lin,lin@x.io,,Compiler Co,Engineer\nGeneral,Grace,grace@x.io,,Compiler Co,Admiral\n';
    const file = new File([csv], 'guests.csv', { type: 'text/csv' });
    const form = new FormData();
    form.set('file', file);
    const preview = await plugin.fetch(request('/__plugin/admin/events/7/import', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: form,
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(preview.status).toBe(200);
    const html = await renderedText(preview);
    expect(html).toContain('Preview import');
    expect(html).toContain('VIP');
    expect(html).toContain('Staff');
    expect(html).toContain('General');
    expect(html).toContain('Will create');
    expect(html).toContain('+ Organisation:</span> Analytical Engines');
    expect(html).toContain('+ Organisation:</span> Compiler Co');
    expect(listCreates).toHaveLength(0);
    expect(guestCreates).toHaveLength(0);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/7/all-guests');
    // Preview and confirm each read both existing lists in one generic query.
    expect(guestQueryPointers).toEqual(['8,10', '8,10']);
    // "General" did not exist, so it was created; "VIP" already existed.
    expect(listCreates).toHaveLength(1);
    expect(listCreates[0]).toMatchObject({ page_type: 'mail_list', name: 'General', lect: { _pointers: { event: '7' } } });
    expect(guestCreates).toHaveLength(3);
    expect(guestCreates.map((guest) => guest.name)).toEqual(['Ada', 'Lin', 'Grace']);
    expect(guestCreates[0].lect).toMatchObject({ email: 'ada@x.io', cc: 'pa@x.io', organization: 'Analytical Engines', job_title: 'Engineer' });
  });

  it('renders a flat all-guests view filtered by search, status and color tag', async () => {
    let guestQueries = 0;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: {
        id: 7,
        page_type: 'event',
        name: 'Launch',
        lect: {
          _blocks: [
            { _type: 'rsvp-custom', custom_input: [{ type: 'select', label: { mis: 'Diet' }, default_value: 'vegan:Vegan|meat:Meat' }] },
          ],
        },
      } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, name: 'VIP', weight: 0, lect: { _pointers: { event: '7', edm: '50' } } },
          { id: 9, name: 'General', weight: 1, lect: { _pointers: { event: '7' } } },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQueries += 1;
        expect(url.searchParams.get('q')).toBe('5555');
        expect(url.searchParams.get('pointer_values')).toBe('8,9');
        return Response.json({ pages: [
          { id: 1, name: '苏生', lect: { email: 'ada@x.io', phone: '+852 5555 0000', status: 'confirmed', color_tag: 'blue', rsvp_custom_diet: 'vegan', _pointers: { mail_list: '8' } } },
          { id: 3, name: 'Lin', lect: { email: 'lin@x.io', phone: '+852 5555 1111', status: 'confirmed', color_tag: 'red', _pointers: { mail_list: '8' } } },
          { id: 2, name: 'Grace', lect: { email: 'grace@x.io', phone: '+852 5555 2222', status: 'invited', color_tag: 'blue', _pointers: { mail_list: '9' } } },
        ], total: 3 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/all-guests?q=5555&status=confirmed&color=blue&cf=rsvp-custom-diet', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(guestQueries).toBe(1);
    const html = await renderedText(response);
    expect(html).toContain('Search result for 5555');
    expect(html).not.toContain('>All guests<');
    expect(html).toContain('苏生');
    expect(html).not.toContain('Lin');
    expect(html).not.toContain('Grace');
    expect(html).toContain('value="5555"');
    expect(html).toContain('<option value="blue" selected>blue</option>');
    expect(html).toContain('<option value="yellow"');
    expect(html).toContain('<option value="purple"');
    expect(html).toContain('<option value="gray"');
    expect(html).toContain('data-table-filter-form');
    expect(html).toContain('data-table-filter="guests"');
    expect(html).toContain('<th class="px-6 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">List</th>');
    expect(html).not.toContain('Email&nbsp;send'); // email sending lives on the per-list guest list, not the cross-list all-guests view
    expect(html).toContain('id="custom-field-selector"');
    expect(html).toContain('<option value="rsvp_custom_diet" selected>Diet</option>');
    expect(html).toContain('vegan');
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/guests/1/status"');
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/guests/1/color"');
    expect(html).not.toContain('action="/admin/plugins/events/rsvp/8/guests/1/checkin"');
    expect(html).toContain('Not checked in');
    expect(html).toContain('name="return_to" value="/admin/plugins/events/events/7/all-guests?q=5555&amp;status=confirmed&amp;color=blue&amp;cf=rsvp-custom-diet"');
    expect(html).toContain('href="/admin/plugins/events/rsvp/8/guests/1/qrcode"');
    expect(html).toContain('style="color:#22c55e"');
    expect(html).toContain('data-table-filter-count="guests">1</span> of 3 guests');
  });

  it('renders the first 100 all-guests rows with Liquid and embeds the rest as script-safe JSON', async () => {
    let guestQueries = 0;
    const guests = Array.from({ length: 105 }, (_, index) => ({
      id: index + 1,
      name: index === 104 ? '</script><script>unsafe()</script>' : `Guest ${index + 1}`,
      lect: { email: `guest-${index + 1}@example.com`, status: 'confirmed', _pointers: { mail_list: '8' } },
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, name: 'VIP', weight: 0, lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQueries += 1;
        expect(url.searchParams.get('pointer_values')).toBe('8');
        return Response.json({ pages: guests, total: guests.length });
      }
      return new Response('not found', { status: 404 });
    }));

    const response = await plugin.fetch(request('/__plugin/admin/events/7/all-guests', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    const html = await renderedText(response);

    expect(guestQueries).toBe(1);
    expect(html).toContain('>All guests<');
    expect(html).toContain('data-all-guests-async');
    expect(html).toContain('Rendering 100 of 105 matching guests…');
    expect(html).toContain('<script src="/admin/plugins/events/assets/all-guests-embedded.js" defer></script>');
    expect((html.match(/data-guest-row/g) ?? [])).toHaveLength(100);
    expect(html).toContain('Guest 100');
    expect(html).not.toContain('Guest 101</a>');
    expect(html).toContain('\\u003c/script\\u003e');

    const embedded = html.match(/<div hidden data-all-guests-json>([\s\S]*?)<\/div>/);
    expect(embedded).not.toBeNull();
    expect(html).not.toContain('<script type="application/json" data-all-guests-json>');
    // The renderer auto-escapes the JSON into the div; the browser reads it
    // back via textContent, which decodes entities — mirror that here.
    const decodedJson = (embedded?.[1] ?? '[]')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#34;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
    const deferred = JSON.parse(decodedJson) as Array<{ id: number; name: string }>;
    expect(deferred).toHaveLength(5);
    expect(deferred[0]).toMatchObject({ id: 101, name: 'Guest 101' });
    expect(deferred[4]).toMatchObject({ id: 105, name: '</script><script>unsafe()</script>' });
  });

  it('renders the sessions view in event order', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: { session: [{ name: { en: 'Keynote' }, start: '09:00' }, { name: { en: 'Lunch' } }] } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/sessions', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Sessions');
    expect(html).toContain('Keynote');
    expect(html).toContain('data-reorder-mode="order"');
    expect(html).toContain('data-index="0"');
  });

  it('renders the event-wide import form', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/import', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Import guests');
    expect(html).toContain('type="file"');
  });

  it('refreshes a guest from its linked contact and logs the change', async () => {
    let updateBody: { name?: string; lect?: Record<string, unknown> } | undefined;
    const contact = {
      id: 200, page_type: 'contact', name: 'Ada Lovelace',
      lect: {
        first_name: { en: 'Ada' }, last_name: { en: 'Lovelace' }, prefix: 'Ms', nationality: 'GB', prefer_language: 'en',
        primary_email: 'ADA@WORK.IO', nickname: [{ name: 'Later', _weight: 3 }, { name: 'Countess', _weight: 1 }], bio: { en: 'First programmer.\n\nWriter.' }, spouse: [{ email: 'spouse@ada.io' }],
        position: [{ organization_name: { en: 'Analytical Engines' }, title: { en: 'Engineer' }, email: 'ada@work.io', direct_phone: '+44 20 7946 0000' }],
        email: [{ email: 'ada@primary.io' }],
        assistant: [{ email: 'pa@ada.io' }],
      },
    };
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updateBody = JSON.parse(String(init.body));
        return Response.json({ page: { id: 55 } });
      }
      if (url.pathname === '/__cms/pages/55') return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Stale', lect: { contact_id: '200', status: 'invited', _pointers: { mail_list: '8' }, response: [{ status: 'invited' }] } } });
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', page_id: 7, name: 'VIP', lect: {} } });
      if (url.pathname === '/__cms/pages/200') return Response.json({ page: contact });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/update-from-contact', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/pages/55/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Frsvp%2F8');
    expect(updateBody?.name).toBe('Ada Lovelace');
    expect(updateBody?.lect).toMatchObject({
      name: { en: 'Ada Lovelace' },
      email: 'ada@work.io', // explicit primary selection wins over personal email
      display_name: 'Countess',
      bio: 'First programmer.\n\nWriter.',
      first_name: { en: 'Ada' },
      last_name: { en: 'Lovelace' },
      phone: '+44 20 7946 0000',
      cc: 'pa@ada.io',
      organization: 'Analytical Engines',
      job_title: 'Engineer',
      prefix: 'Ms',
    });
    // Existing history is preserved and a refresh entry appended.
    const response_log = (updateBody?.lect as { response: Array<{ message?: string }> }).response;
    expect(response_log).toHaveLength(2);
    expect(response_log[1].message).toContain('Contact ID: 200');
  });

  it('skips guests without a contact link when updating a whole list', async () => {
    const puts: string[] = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (init?.method === 'PUT') { puts.push(url.pathname); return Response.json({ page: {} }); }
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', page_id: 7, name: 'VIP', lect: {} } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/200') return Response.json({ page: { id: 200, page_type: 'contact', name: 'Ada', lect: { first_name: { en: 'Ada' } } } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [
          { id: 1, page_type: 'guest', page_id: 8, name: 'Linked', lect: { contact_id: '200' } },
          { id: 2, page_type: 'guest', page_id: 8, name: 'Unlinked', lect: {} },
        ], total: 2 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/update-from-contacts', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    // Only the linked guest (id 1) was written.
    expect(puts).toEqual(['/__cms/pages/1']);
  });

  it('renders a scannable per-guest QR with a signed check-in payload', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', page_id: 7, name: 'VIP', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55') return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: { organization: 'Analytical Engines', job_title: 'Programmer', qrcode_remark: 'Bring photo ID', plus_guests: '1', companion_model: 'linked-v1', companion_links: [{ guest_id: 56, source_key: 'rsvp-plus-one-1', name: 'Charles Babbage', organization: 'Difference Engine Ltd' }], paired_qrcode: 'BADGE-OLD', latest_response: { latest: { 'rsvp-plus-one-1:name': 'Charles Babbage', 'rsvp-plus-one-1:organization': 'Difference Engine Ltd' } }, _pointers: { mail_list: '8' } } } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/qrcode?json=1', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const view = await response.json() as {
      data: {
        payload: string;
        qrSvg: string;
        qrPngSrc: string;
        pairAction: string;
        pairedQrCode: string;
        plusGuestQrs: Array<{ label: string; organization: string; payload: string; qrSvg: string; pngSrc: string; filename: string }>;
        linkedCompanionQrs: Array<{ guestId: number; name: string; organization: string; qrHref: string }>;
      };
    };
    const html = await renderView(views(), '/templates/guest-qr.json', view.data as unknown as Record<string, unknown>);
    expect(html).toContain('<svg');
    expect(html).toContain('Download PNG');
    expect(html).not.toContain('<img src="/admin/plugins/events/rsvp/8/guests/55/qrcode.png');
    expect(view.data.qrPngSrc).toBe('/admin/plugins/events/rsvp/8/guests/55/qrcode.png');
    expect(view.data.qrSvg).toContain('<svg');
    expect(view.data.payload).toBe(compactCheckinCode(8, 55));
    expect(view.data.pairAction).toBe('/admin/plugins/events/rsvp/8/guests/55/pair-qrcode');
    expect(view.data.pairedQrCode).toBe('BADGE-OLD');
    expect(view.data.plusGuestQrs).toMatchObject([
      { label: 'Ada — Plus guest 1', organization: '', payload: compactCheckinCode(8, 55, 0), pngSrc: '/admin/plugins/events/rsvp/8/guests/55/qrcode-plus/0.png', filename: 'guest-55-plus-1-qrcode.png' },
    ]);
    expect(view.data.plusGuestQrs[0].qrSvg).toContain('<svg');
    expect(view.data.linkedCompanionQrs).toEqual([{
      guestId: 56,
      sourceKey: 'rsvp-plus-one-1',
      name: 'Charles Babbage',
      organization: 'Difference Engine Ltd',
      qrHref: '/admin/plugins/events/rsvp/8/guests/56/qrcode',
    }]);
  });

  it('rasterizes the guest QR ticket to PNG with Browser Run', async () => {
    const browser = browserRun();
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55') return Response.json({ page: { id: 55, page_type: 'guest', name: '爗苏蘇', lect: { organization: 'Analytical Engines', _pointers: { mail_list: '8' } } } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/qrcode.png', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', BROWSER: browser.binding }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-disposition')).toContain('guest-55-qrcode.png');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(response.headers.get('x-browser-ms-used')).toBe('12');
    expect(browser.quickAction).toHaveBeenCalledOnce();
    expect(browser.quickAction).toHaveBeenCalledWith('screenshot', expect.objectContaining({
      html: expect.stringContaining('爗苏蘇'),
      selector: '#ticket',
      cacheTTL: 86400,
      screenshotOptions: expect.objectContaining({ type: 'png', captureBeyondViewport: true }),
    }));
  });

  it('rasterizes an individual named plus-guest QR ticket with Browser Run', async () => {
    const browser = browserRun();
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages/55') return Response.json({ page: { id: 55, page_type: 'guest', name: 'Ada', lect: { plus_guests: '1', latest_response: { latest: { 'rsvp-plus-one-1:name': 'Charles Babbage', 'rsvp-plus-one-1:organization': 'Difference Engine Ltd' } }, _pointers: { mail_list: '8' } } } });
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/qrcode-plus/0.png', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', BROWSER: browser.binding }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-disposition')).toContain('guest-55-plus-1-qrcode.png');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(browser.quickAction).toHaveBeenCalledOnce();
    expect(browser.quickAction).toHaveBeenCalledWith('screenshot', expect.objectContaining({
      html: expect.stringContaining('Charles Babbage'),
      selector: '#ticket',
    }));
  });

  it('pairs a badge QR code to a guest and checks them in when needed', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/55' && init?.method === 'PUT') {
        updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ page: { id: 55 } });
      }
      if (url.pathname === '/__cms/pages/55') {
        return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: { _pointers: { mail_list: '8' } } } });
      }
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/pair-qrcode', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ paired_qrcode: 'BADGE-QR-001' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8/guests/55/qrcode');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      lect: {
        paired_qrcode: 'BADGE-QR-001',
        checkin: [{ status: 'checked-in', message: 'checked in by badge QR pairing' }],
      },
    });
  });
});

describe('RSVP EDM sending (guest-list controls)', () => {
  // A list (8) under event 7, linked to EDM 50, with one good-quality guest (55).
  function rsvpEdmFetch(
    captured?: { put?: RequestInit; published?: number[][] },
    includeQr = false,
    guestLect: Record<string, unknown> = {},
    edmLect: Record<string, unknown> = {},
  ) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      const p = url.pathname;
      if (p === '/__cms/pages/publish' && init?.method === 'POST') {
        const ids = (JSON.parse(String(init.body)) as { ids: number[] }).ids;
        if (captured) (captured.published ??= []).push(ids);
        return Response.json({ published: ids, errors: [], count: ids.length });
      }
      if (p === '/__cms/pages/8' && init?.method === 'PUT') {
        if (captured) captured.put = init;
        return Response.json({ page: { id: 8 } });
      }
      if (p === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', page_id: 7, name: 'VIP', lect: { _pointers: { event: '7', edm: '50' } } } });
      }
      if (p === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (p === '/__cms/pages/50') {
        return Response.json({ page: { id: 50, page_type: 'edm', name: 'Invite', page_id: 7, lect: {
          subject: { en: 'Hi' },
          heading: { en: 'Join us' },
          body: { en: '<p>Hello {{name}}, {{company||organization}}.</p>' },
          rsvp_button: { en: 'RSVP now' },
          sender: 'events@example.com',
          _blocks: includeQr ? [{ _type: 'rsvp-qrcode', title: { en: 'Your pass' }, message: { en: 'Present this code at the door.' }, size: '180' }] : [],
          ...edmLect,
        } } });
      }
      if (p === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') {
        return Response.json({ pages: [{ id: 50, page_type: 'edm', name: 'Invite', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (p === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [{ id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: { email: 'ada@example.com', organization: 'Analytical Engines', _pointers: { mail_list: '8' }, ...guestLect } }], total: 1 });
      }
      if (p === '/__cms/pages/55' && init?.method === 'PUT') { if (captured) captured.put = init; return Response.json({ page: { id: 55 } }); }
      if (p === '/__cms/pages/55') return Response.json({ page: { id: 55, page_type: 'guest', page_id: 8, name: 'Ada', lect: { email: 'ada@example.com', organization: 'Analytical Engines', _pointers: { mail_list: '8' }, ...guestLect } } });
      return new Response('not found', { status: 404 });
    });
  }

  it('renders the EDM dropdown, send and auto-send controls when the list has an EDM', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch());
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Auto Send (Good)');
    expect(html).toContain('Auto Send (Risky)');
    expect(html).toContain('/admin/plugins/events/rsvp/8/send-edm?quality=good');
    expect(html).toContain('data-autosubmit');                                   // EDM dropdown
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/guests/55/send"'); // per-guest send
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/guests/55/preview" target="_blank"');
    expect(html).not.toContain('href="/admin/plugins/events/rsvp/8/guests/55/preview"');
    expect(html).not.toContain('Are you sure you want to re-send the email to this guest?');
    expect(html).toContain('href="/admin/pages/55/edit?return_to=%2Fadmin%2Fplugins%2Fevents%2Frsvp%2F8"');
    expect(html).not.toContain('href="/admin/plugins/events/rsvp/8/guests/55"');
    expect(html).toContain('>good<');                                            // quality chip
  });

  it('renders a gray Re-send button for a legacy sent EDM activity record', async () => {
    const baseFetch = rsvpEdmFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [{
          id: 55,
          page_type: 'guest',
          page_id: 8,
          name: 'Ada',
          lect: {
            email: 'ada@example.com',
            sent_edm: [{ edm: '50', date: '2026-06-24T08:00:00Z', message: 'manual send' }],
            _pointers: { mail_list: '8' },
          },
        }], total: 1 });
      }
      return baseFetch(input, init);
    }));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    const html = await renderedText(response);
    expect(html).toContain('bg-white text-gray-700 border-gray-300');
    expect(html).toContain('>Re-send</button>');
    expect(html).toContain('data-confirm="Are you sure you want to re-send the email to this guest? This will send another copy of the invitation email."');
  });

  it('sends the EDM to one guest and records it as sent', async () => {
    const captured: { put?: RequestInit; published?: number[][] } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured, false, { cc: 'pa@example.com,ADA@example.com,PA@example.com,invalid' }, { cc_enable: 'yes' }));
    const sent: Record<string, unknown>[] = [];
    const EMAIL = { send: vi.fn(async (m: Record<string, unknown>) => { sent.push(m); }) };

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/send', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    expect(captured.published).toEqual([[7, 8, 50, 55]]);
    expect(EMAIL.send).toHaveBeenCalledTimes(1);
    expect(sent[0]).toMatchObject({ to: 'ada@example.com', cc: ['pa@example.com'] });
    // A structured record survives CMS lect normalization, drives Activity,
    // and makes the button flip to "Re-send" on the next page render.
    expect(JSON.parse(String(captured.put?.body))).toMatchObject({ lect: { sent_edm: [{
      edm: '50',
      message: 'email sent (Hi)',
    }], status: 'invited' } });
    expect(JSON.parse(String(captured.put?.body)).lect.sent_edm[0].date).toBeTruthy();
  });

  it('records re-send activity without replacing a confirmed RSVP status', async () => {
    const captured: { put?: RequestInit } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured, false, {
      status: 'confirmed',
      sent_edm: [{ edm: '50', date: '2026-06-24T08:00:00Z', message: 'first send' }],
    }));
    const EMAIL = { send: vi.fn(async () => undefined) };

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/send', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    const update = JSON.parse(String(captured.put?.body));
    expect(update.lect.status).toBe('confirmed');
    expect(update.lect.sent_edm).toHaveLength(2);
    expect(update.lect.sent_edm[1]).toMatchObject({ edm: '50', message: 'email sent (Hi)' });
  });

  it('redirects GET /rsvp/:id/edm back to the guest list detail', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch());
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/edm', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
  });

  it('clears the linked EDM when the No EDM option is selected', async () => {
    const captured: { put?: RequestInit } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/edm', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ edm_id: '' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    expect(JSON.parse(String(captured.put?.body))).toMatchObject({
      lect: { _pointers: { event: '7', edm: '' } },
    });
  });

  it.each([
    { email: 'ada@example.com', status: 'invalid', sends: 0 },
    { email: 'info@example.com', status: 'verified', sends: 1 },
  ])('uses actual per-email quality for auto-send: $status', async ({ email, status, sends }) => {
    const EMAIL = { send: vi.fn(async () => {}) };
    const base = rsvpEdmFetch({}, false, { email });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'email_quality') return Response.json({ pages: [{ id: 90, page_type: 'email_quality', name: email, lect: { email, status } }], total: 1 });
      return base(input, init);
    }));
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/send-edm?quality=good', { method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' }, body: new URLSearchParams({ guest_ids: '55' }) }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));
    expect(response.status).toBe(302); expect(EMAIL.send).toHaveBeenCalledTimes(sends);
  });

  it('auto-sends to good-quality guests and skips others', async () => {
    const captured: { published?: number[][] } = {};
    const EMAIL = { send: vi.fn(async () => {}) };
    vi.stubGlobal('fetch', rsvpEdmFetch(captured));
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/send-edm?quality=good', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ guest_ids: '55' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    expect(captured.published).toEqual([[7, 8, 50, 55]]);
    expect(response.headers.get('location')).toContain('/admin/plugins/events/rsvp/8?flash=');
    expect(EMAIL.send).toHaveBeenCalledTimes(1); // the one good guest
  });

  it('gives auto-send the guest ids and script it needs on the guest list page', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch());
    const html = await renderedText(await plugin.fetch(request('/__plugin/admin/rsvp/8', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' })));
    expect(html).toContain('data-guest-row="55"');
    expect(html).toContain('data-table-filter="guests"');
    expect(html.match(/<form[^>]*data-auto-send-form/g)).toHaveLength(2);
    expect(html).toContain('/admin/plugins/events/assets/auto-send.js');
  });

  it('auto-sends only to the guests shown and refuses when the page does not say which', async () => {
    const guests = [55, 56, 57].map((id) => ({
      id, page_type: 'guest', page_id: 8, name: `Guest ${id}`, lect: { email: `g${id}@example.com`, _pointers: { mail_list: '8' } },
    }));
    const base = rsvpEdmFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') return Response.json({ pages: guests, total: 3 });
      if (init?.method === 'PUT') return Response.json({ page: { id: 1 } });
      return base(input, init);
    }));
    const EMAIL = { send: vi.fn(async (_message: Record<string, unknown>) => {}) };
    const bindings = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' });
    const send = (body?: URLSearchParams) => plugin.fetch(request('/__plugin/admin/rsvp/8/send-edm?quality=good', {
      method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' }, body,
    }), bindings);

    for (const body of [undefined, new URLSearchParams({ guest_ids: '' })]) {
      expect(decodeURIComponent((await send(body)).headers.get('location') ?? '')).toContain('Nothing was sent');
    }
    expect(EMAIL.send).not.toHaveBeenCalled();

    // 999 is not on this list.
    await send(new URLSearchParams({ guest_ids: '56,999' }));
    expect(EMAIL.send.mock.calls.map(([message]) => message.to)).toEqual(['g56@example.com']);
  });

  const attachmentBlocks = { _blocks: [{ _type: 'edm-attachments', attachment: [
    { _weight: 1, file: '/media/files/map.png', name: 'Map.png' },
    { _weight: 0, file: '/media/files/a1b2.pdf', name: 'Programme' },
    { _weight: 2, file: '', name: 'Empty row' },
  ] }] };

  it('attaches the EDM files in order, adding a missing extension', async () => {
    const base = rsvpEdmFetch({}, false, {}, attachmentBlocks);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/media/files/a1b2.pdf') return new Response('%PDF', { headers: { 'content-type': 'application/pdf' } });
      if (url.pathname === '/media/files/map.png') return new Response('PNG', { headers: { 'content-type': 'image/png' } });
      return base(input, init);
    }));
    const EMAIL = { send: vi.fn(async (_message: Record<string, unknown>) => {}) };
    await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/send', {
      method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    const message = EMAIL.send.mock.calls[0][0];
    const attachments = message.attachments as Array<{ filename: string; type: string; disposition: string; content: ArrayBuffer }>;
    expect(attachments.map(({ content, ...file }) => ({ ...file, text: new TextDecoder().decode(content) }))).toEqual([
      { filename: 'Programme.pdf', type: 'application/pdf', disposition: 'attachment', text: '%PDF' },
      { filename: 'Map.png', type: 'image/png', disposition: 'attachment', text: 'PNG' },
    ]);
    expect(message).not.toHaveProperty('attachmentFiles');
  });

  it.each([
    ['missing', '/media/files/gone.pdf', 'could not be loaded (404)'],
    ['hosted elsewhere', 'https://other.test/a.pdf', 'must be a file uploaded to the CMS'],
  ])('sends nothing when an attachment is %s', async (_case, file, error) => {
    const fetcher = rsvpEdmFetch({}, false, {}, { _blocks: [{ _type: 'edm-attachments', attachment: [{ file, name: 'A' }] }] });
    vi.stubGlobal('fetch', fetcher);
    const EMAIL = { send: vi.fn(async () => {}) };
    const sendBatch = vi.fn(async () => undefined);
    const bindings = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' });
    const post = (path: string, body: Record<string, string>, target = bindings) => plugin.fetch(request(path, {
      method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' }, body: new URLSearchParams(body),
    }), target);

    for (const path of ['/__plugin/admin/rsvp/8/guests/55/send', '/__plugin/admin/rsvp/8/send-edm?quality=good']) {
      const response = await post(path, { guest_ids: '55' });
      expect(decodeURIComponent(response.headers.get('location') ?? '')).toContain(error);
    }
    expect(await renderedText(await post('/__plugin/admin/edm/50/send-test', { recipient: 'me@example.com' }))).toContain(error);
    const queued = await post('/__plugin/admin/edm/50/send-list', { list_id: '8' }, env({ ...bindings, MAIL_QUEUE: { sendBatch } }));
    expect(await renderedText(queued)).toContain(error);
    expect(EMAIL.send).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([input]) => String(input).startsWith('https://other.test'))).toBe(false);
  });

  it('queues attachment references rather than file contents', async () => {
    const base = rsvpEdmFetch({}, false, {}, attachmentBlocks);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      new URL(String(input)).pathname.startsWith('/media/') ? new Response('x') : base(input, init))));
    const sendBatch = vi.fn(async (_messages: Array<{ body: Record<string, unknown> }>) => undefined);
    await plugin.fetch(request('/__plugin/admin/edm/50/send-list', {
      method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' }, body: new URLSearchParams({ list_id: '8' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', MAIL_QUEUE: { sendBatch } }));
    const { body } = sendBatch.mock.calls[0][0][0];
    expect(body).not.toHaveProperty('attachments');
    expect(body.attachmentFiles).toEqual([
      { filename: 'Programme.pdf', url: '/media/files/a1b2.pdf' }, { filename: 'Map.png', url: '/media/files/map.png' },
    ]);
  });

  async function previewHtml(guestLect: Record<string, unknown>, edmLect: Record<string, unknown>) {
    vi.stubGlobal('fetch', rsvpEdmFetch({}, false, guestLect, edmLect));
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      method: 'POST', headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', PUBLIC_BASE_URL: 'https://rsvp.eventuai.com' }));
    return renderedText(response);
  }

  it('renders Accept and Decline buttons for a quick-confirm EDM', async () => {
    const html = await previewHtml({}, {
      quick_confirm: 'yes', rsvp_form_button: { en: 'Count me in' }, rsvp_form_decline_button: { en: 'Cannot come' },
    });
    expect(html).not.toContain('RSVP now');
    expect(html).toMatch(/href="https:\/\/rsvp\.eventuai\.com\/rsvp\/7\/8\/55\/[0-9a-f]+\?edm=50"[^>]*>Count me in</);
    expect(html).toMatch(/href="[^"]+\?edm=50&amp;decline=true"[^>]*>Cannot come</);
    expect(await previewHtml({}, { quick_confirm: 'yes', rsvp_button: { en: '' } })).not.toContain('decline=true');
  });

  it('gives queued blasts a per-guest decline link and leaves the editor preview link intact', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch({}, false, {}, { quick_confirm: 'yes' }));
    const sendBatch = vi.fn(async (_messages: Array<{ body: Record<string, unknown> }>) => undefined);
    const bindings = env({
      CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', PUBLIC_BASE_URL: 'https://rsvp.eventuai.com', MAIL_QUEUE: { sendBatch },
    });
    const headers = { 'x-plugin-secret': 'shared-secret' };
    await plugin.fetch(request('/__plugin/admin/edm/50/send-list', { method: 'POST', headers, body: new URLSearchParams({ list_id: '8' }) }), bindings);
    const html = String(sendBatch.mock.calls[0][0][0].body.html);
    expect(html).toMatch(/href="https:\/\/rsvp\.eventuai\.com\/rsvp\/7\/8\/55\/[0-9a-f]+\?edm=50&(amp;)?decline=true"/);
    expect(html).not.toContain('__edm_rsvp_url__');

    const preview = await renderedText(await plugin.fetch(request('/__plugin/admin/edm/50/preview', { headers }), bindings));
    expect(preview).toContain('>Decline<');
    expect(preview).not.toContain('decline=true');
  });

  it.each([
    [{ prefix: 'mr' }, 'Mr.|先生|先生'],
    [{ prefix: 'Ms.', prefer_language: 'zh-hant' }, '女士|女士|女士'],
    [{ prefix: 'Sir' }, 'Sir|Sir|Sir'],
    [{}, '||'],
  ])('translates the salutation for %j', async (guestLect, expected) => {
    const body = '<p>[{{salutation}}|{{zh_hant_salutation}}|{{zh_hans_salutation}}]</p>';
    expect(await previewHtml(guestLect, { body: { mis: body, en: body, 'zh-hant': body } })).toContain(`[${expected}]`);
  });

  it('previews a guest EDM by compiling MJML before replacing legacy placeholders', async () => {
    const captured: { published?: number[][] } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      PUBLIC_BASE_URL: 'https://cms.eventuai.com',
    }));

    expect(response.status).toBe(200);
    expect(captured.published).toEqual([[7, 8, 50, 55]]);
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = await renderedText(response);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Hello Ada, Analytical Engines.');
    expect(html).toContain('href="https://cms.eventuai.com/rsvp/7/8/55/');
    expect(html).toContain('RSVP now');
    expect(html).not.toContain('{{name}}');
    expect(html).not.toContain('{{company||organization}}');
  });

  it('shows the configured RSVP button in a guest preview without a public RSVP origin', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch());

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('href="#"');
    expect(html).toContain('RSVP now');
  });

  it('hides the generated RSVP button when its configured text is blank', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch(undefined, false, {}, { rsvp_button: { en: '' } }));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      PUBLIC_BASE_URL: 'https://rsvp.eventuai.com',
    }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).not.toContain('RSVP now');
    expect(html).not.toContain('href="https://rsvp.eventuai.com/rsvp/7/8/55/');
  });

  it('reloads a guest preview over GET without publishing RSVP context', async () => {
    const captured: { published?: number[][] } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(captured.published).toBeUndefined();
    expect(response.headers.get('content-type')).toContain('text/html');
    const html = await renderedText(response);
    expect(html).toContain('Hello Ada, Analytical Engines.');
    expect(html).toContain('RSVP now');
  });

  it('renders the response-linked EDM as the guest, not the generic EDM preview', async () => {
    const captured: { published?: number[][] } = {};
    const baseFetch = rsvpEdmFetch(captured);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/51') {
        return Response.json({ page: {
          id: 51,
          page_type: 'edm',
          name: 'Reminder',
          page_id: 7,
          lect: {
            subject: { en: 'Reminder' },
            body: { en: '<p>Response email for {{name}}</p>' },
            rsvp_button: { en: 'RSVP now' },
          },
        } });
      }
      return baseFetch(input, init);
    }));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview?edm=51', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(captured.published).toBeUndefined();
    const html = await renderedText(response);
    expect(html).toContain('Response email for Ada');
    expect(html).not.toContain('Hello Ada, Analytical Engines.');
  });

  it('does not send when publishing the RSVP context fails', async () => {
    const baseFetch = rsvpEdmFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/publish') {
        return Response.json({
          published: [7, 50, 55],
          errors: [{ index: 1, id: 8, error: 'publish_failed', failed_targets: ['d1'] }],
          count: 3,
        });
      }
      return baseFetch(input, init);
    }));
    const EMAIL = { send: vi.fn(async () => undefined) };

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/send', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('Unable%20to%20publish%20RSVP');
    expect(EMAIL.send).not.toHaveBeenCalled();
  });

  it('does not publish or send when the guest relationship is inconsistent', async () => {
    const baseFetch = rsvpEdmFetch();
    let publishCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/55' && init?.method !== 'PUT') {
        return Response.json({
          page: {
            id: 55,
            page_type: 'guest',
            page_id: 999,
            name: 'Ada',
            lect: { email: 'ada@example.com', _pointers: { mail_list: '8' } },
          },
        });
      }
      if (url.pathname === '/__cms/pages/publish') publishCalls++;
      return baseFetch(input, init);
    }));
    const EMAIL = { send: vi.fn(async () => undefined) };

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/send', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL, EMAIL_FROM: 'noreply@example.com' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('does%20not%20belong%20to%20guest%20list');
    expect(publishCalls).toBe(0);
    expect(EMAIL.send).not.toHaveBeenCalled();
  });

  it('publishes every recipient context before queueing a guest-list blast', async () => {
    const captured: { published?: number[][] } = {};
    vi.stubGlobal('fetch', rsvpEdmFetch(captured, false, { cc: 'pa@example.com' }, { cc_enable: 'yes' }));
    const sendBatch = vi.fn(async (_messages: Array<{ body: Record<string, unknown> }>) => undefined);

    const response = await plugin.fetch(request('/__plugin/admin/edm/50/send-list', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ list_id: '8' }),
    }), env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      PUBLIC_BASE_URL: 'https://rsvp.eventuai.com',
      MAIL_QUEUE: { sendBatch },
    }));

    expect(response.status).toBe(302);
    expect(captured.published).toEqual([[7, 8, 50, 55]]);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(sendBatch.mock.calls[0][0]).toHaveLength(1);
    expect(sendBatch.mock.calls[0][0][0].body.cc).toEqual(['pa@example.com']);
  });

  it.each(['queue', 'auto'] as const)('charges a retried %s EDM batch only once', async (mode) => {
    const baseFetch = rsvpEdmFetch();
    const attempts: string[] = [];
    const debits = new Map<string, number>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/credits/charge') {
        const body = JSON.parse(String(init?.body)) as { charge_id: string; key: string; quantity: number };
        expect(new Headers(init?.headers).get('x-acting-user-id')).toBe('42');
        // The CMS refuses to charge a user this token does not prove.
        expect(new Headers(init?.headers).get('x-acting-user-token')).toBe('signed-token');
        expect(body).toMatchObject({ key: 'send_edm', quantity: 1 });
        expect(body.charge_id).toMatch(/^edm-(list|auto):50:8:/);
        attempts.push(body.charge_id);
        if (!debits.has(body.charge_id)) {
          debits.set(body.charge_id, body.quantity);
          // The CMS committed the debit, but the response never reached Events.
          if (attempts.length === 1) throw new Error('charge response lost');
        }
        return Response.json({ ok: true, charged: debits.get(body.charge_id), balance: 20, currency: 'credit' });
      }
      if (url.pathname === '/__cms/limits') return Response.json({ limits: [] });
      return baseFetch(input, init);
    }));
    const sendBatch = vi.fn(async () => undefined);
    const send = vi.fn(async () => undefined);
    const bindings = env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      MAIL_QUEUE: { sendBatch },
      EMAIL: { send },
      EMAIL_FROM: 'noreply@example.com',
    });
    const submit = (batchId: string) => plugin.fetch(request(
      mode === 'queue' ? '/__plugin/admin/edm/50/send-list' : `/__plugin/admin/rsvp/8/send-edm?quality=good&batch_id=${batchId}`,
      {
        method: 'POST',
        headers: {
          'x-plugin-secret': 'shared-secret',
          'x-cms-user': JSON.stringify({ id: 42, email: 'a@b.c', name: 'Admin', role: 'admin', pii_reveal: true, acting_token: 'signed-token' }),
        },
        body: new URLSearchParams(mode === 'queue' ? { list_id: '8', batch_id: batchId } : { guest_ids: '55' }),
      },
    ), bindings);

    expect((await submit('batch-one')).status).toBe(302);
    expect((await submit('batch-one')).status).toBe(302);
    expect(attempts).toHaveLength(mode === 'queue' ? 1 : 2);
    if (mode === 'auto') expect(attempts[1]).toBe(attempts[0]);
    expect([...debits.values()]).toEqual([1]);
    if (mode === 'queue') expect(sendBatch).toHaveBeenCalledOnce();

    expect((await submit('batch-two')).status).toBe(302);
    expect(attempts).toHaveLength(mode === 'queue' ? 2 : 3);
    expect(attempts.at(-1)).not.toBe(attempts[0]);
    expect([...debits.values()]).toEqual([1, 1]);
  });

  it.each([
    { error: 'Queue overloaded (10250)', decision: null },
    { error: 'Client disconnected (10201)', decision: 'not_accepted' },
    { error: 'Response lost', decision: 'accepted' },
  ])('resumes an EDM blast from its checkpoint after $error', async ({ error, decision }) => {
    const baseFetch = rsvpEdmFetch();
    const recipients = Array.from({ length: 105 }, (_, index) => ({
      id: 1000 + index, page_type: 'guest', page_id: 8, name: `Guest ${index}`,
      lect: { email: `guest${index}@example.com`, _pointers: { mail_list: '8' } },
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: recipients, total: recipients.length });
      }
      return baseFetch(input, init);
    }));
    const calls: number[][] = [];
    const sendBatch = vi.fn(async (messages: Array<{ body: Record<string, unknown> }>) => {
      calls.push(messages.map(({ body }) => Number(body.guestId)));
      if (calls.length === 2) throw new Error(error);
    });
    const checkpoint = queueCheckpoints({ MAIL_QUEUE: { sendBatch } as unknown as Queue });
    const bindings = env({
      CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', MAIL_QUEUE: { sendBatch },
      EDM_QUEUE_PROGRESS: checkpoint.binding,
    });
    const headers = { 'x-plugin-secret': 'shared-secret' };
    const enqueue = () => plugin.fetch(request('/__plugin/admin/edm/50/send-list?json', {
      method: 'POST', headers, body: new URLSearchParams({ list_id: '8', batch_id: 'resume-batch' }),
    }), bindings);
    const review = '/__plugin/admin/edm/50/queue-review?list_id=8&batch_id=resume-batch';
    const incomplete = await enqueue();
    expect(incomplete.status).toBe(decision ? 409 : 503);
    expect(await incomplete.json()).toMatchObject({ next: 100, total: 105, status: decision ? 'review' : 'retryable' });
    expect(calls).toEqual([recipients.slice(0, 100).map(({ id }) => id), recipients.slice(100).map(({ id }) => id)]);

    checkpoint.restart();
    if (decision) {
      expect((await enqueue()).status).toBe(409);
      expect(calls).toHaveLength(2);
      const view = await plugin.fetch(request(review, { headers }), bindings);
      const html = await renderedText(view);
      expect(html).toContain('Confirmed not accepted');
      expect(html).toContain('101–105');
      const state = await (await plugin.fetch(request(`${review}&json`, { headers }), bindings)).json() as {
        pending: { id: string; count: number };
      };
      expect(state.pending.count).toBe(5);
      const resolve = (attempt: string) => plugin.fetch(request(`${review}&json`, {
        method: 'POST', headers, body: new URLSearchParams({ attempt, decision }),
      }), bindings);
      expect((await resolve('stale')).status).toBe(409);
      expect((await resolve(state.pending.id)).status).toBe(200);
    }
    expect((await enqueue()).status).toBe(302);
    if (decision === 'accepted') {
      expect(calls).toHaveLength(2);
    } else {
      expect(calls).toHaveLength(3);
      expect(calls[2]).toEqual(calls[1]);
    }
    expect((await enqueue()).status).toBe(302);
    expect(calls).toHaveLength(decision === 'accepted' ? 2 : 3);
  });

  it('renders a guest-specific signed check-in QR in an EDM', async () => {
    vi.stubGlobal('fetch', rsvpEdmFetch(undefined, true));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/guests/55/preview', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({
      CMS_URL: 'https://cms.test',
      PLUGIN_SECRET: 'shared-secret',
      CHECKIN_BASE_URL: 'https://checkin.test',
    }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Your pass');
    expect(html).toContain('Present this code at the door.');
    expect(html).toContain('data:image/svg+xml;base64,');
    expect(html).toContain('https://checkin.test/checkin/8/55/');
    expect(html).not.toContain('__edm_checkin_');
  });
});

describe('check-in detection', () => {
  it('ignores the empty check-in row the host seeds on new guests', () => {
    // The guest blueprint declares a `checkin` block, so the host seeds one
    // empty row on create. That must not read as a real check-in.
    expect(checkins({ checkin: [{ status: '', date: '', message: '' }] })).toHaveLength(0);
    expect(checkins({})).toHaveLength(0);
    expect(checkins({ checkin: [{ status: 'checked-in', date: '2026-06-10T01:00:00Z' }] })).toHaveLength(1);
    expect(checkins({ checkin: [{ date: '2026-06-10T01:00:00Z' }] })).toHaveLength(1);
  });
});

describe('legacy guest import', () => {
  it('groups by guest_list_name and carries over check-in state', async () => {
    const batches: Array<{ pages: Array<{ name: string; lect: Record<string, unknown> }> }> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [], total: 0 }); // no lists yet
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { name: string };
        return Response.json({ page: { id: 50, name: body.name, lect: {} } });
      }
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'POST') {
        batches.push(JSON.parse(String(init.body)));
        return Response.json({ created: [], errors: [] });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const csv = [
      'guest_list_name,name,email,checkin_status,checkin_date,checkin_message',
      'VIP,Ada,ada@x.io,checked-in,2026-06-10T01:00:00Z,from kiosk',
      'VIP,Bob,bob@x.io,,,',
      'VIP,Cleo,cleo@x.io,session-checked-in,2026-06-10T02:00:00Z,Lunch',
      'VIP,Dre,dre@x.io,undo-main-attendee,,',
      '',
    ].join('\n');
    const response = await plugin.fetch(request('/__plugin/admin/events/7/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(batches).toHaveLength(1);
    // Every imported guest gets a pseudonymous slug, never a name-derived one.
    for (const page of batches[0].pages as Array<{ slug?: string }>) {
      expect(page.slug).toMatch(/^g-[0-9a-f-]{36}$/);
    }
    const guests = new Map(batches[0].pages.map((p) => [p.name, p.lect]));
    expect(checkins(guests.get('Ada')!)).toHaveLength(1);
    expect((guests.get('Ada')!.checkin as Array<Record<string, string>>)[0]).toMatchObject({ status: 'checked-in', date: '2026-06-10T01:00:00Z', message: 'from kiosk' });
    expect(checkins(guests.get('Cleo')!)).toHaveLength(1); // session check-in counts
    expect(guests.get('Bob')!.checkin).toBeUndefined(); // never checked in
    expect(guests.get('Dre')!.checkin).toBeUndefined(); // undo-* is not a check-in
  });
});

describe('per-list import preview', () => {
  type ImportTestGuest = {
    id: number;
    page_type: string;
    page_id: number;
    name: string;
    lect: Record<string, unknown>;
  };

  // Existing guest in list 8: Ada (ada@x.io) with no phone.
  const existingGuests: ImportTestGuest[] = [
    { id: 100, page_type: 'guest', page_id: 8, name: 'Ada', lect: { name: { en: 'Ada' }, email: 'ada@x.io', status: 'invited' } },
  ];
  type ImportSink = {
    batches?: Array<{ pages: Array<Record<string, unknown>> }>;
    creates?: unknown[];
    failNextBatch?: boolean;
    updates?: Array<{ id: number; body: unknown }>;
  };

  const listFetch = (sink?: ImportSink, guests = existingGuests) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') return Response.json({ pages: guests, total: guests.length });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'edm') return Response.json({ pages: [], total: 0 });
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { pages: Array<Record<string, unknown>> };
        sink?.batches?.push(body);
        if (sink?.failNextBatch) {
          sink.failNextBatch = false;
          return Response.json({ error: 'error' }, { status: 503 });
        }
        return Response.json({ created: body.pages.map((page, index) => ({ id: 300 + index, ...page })), errors: [] });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        sink?.creates?.push(JSON.parse(String(init.body)));
        return Response.json({ page: { id: 200 } });
      }
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { pages: Array<{ id: number; lect: unknown }> };
        for (const page of body.pages) sink?.updates?.push({ id: page.id, body: { lect: page.lect } });
        return Response.json({ updated: body.pages.map((page) => ({ id: page.id })), errors: [] });
      }
      const updateMatch = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (updateMatch && init?.method === 'PUT') {
        sink?.updates?.push({ id: Number(updateMatch[1]), body: JSON.parse(String(init.body)) });
        return Response.json({ page: { id: Number(updateMatch[1]) } });
      }
      return new Response('not found', { status: 404 });
    });

  const importCsv = (path: string, csv: string) => {
    const form = new FormData();
    form.set('file', new File([csv], 'g.csv', { type: 'text/csv' }));
    return plugin.fetch(request(path, {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: form,
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
  };

  it('classifies rows as new vs existing (with a diff) without writing', async () => {
    const sink = { creates: [] as unknown[], updates: [] as Array<{ id: number; body: unknown }> };
    vi.stubGlobal('fetch', listFetch(sink));

    // Ada already exists (gets phone added); Bob is new.
    const csv = 'name,email,phone\nAda,ada@x.io,555-1234\nBob,bob@x.io,555-9999\n';
    const response = await importCsv('/__plugin/admin/rsvp/8/import', csv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Preview import');
    expect(html).toContain('1 new');
    expect(html).toContain('1 to update');
    expect(html).toContain('555-1234'); // the value being added to Ada
    expect(sink.creates).toHaveLength(0); // preview is read-only
    expect(sink.updates).toHaveLength(0);
  });

  it('warns in the preview when planned creates would cross a host quota', async () => {
    const base = listFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/limits') {
        expect(url.searchParams.get('pointer_value')).toBe('8');
        return Response.json({
          limits: [{
            key: 'max_guests_per_list', label: 'Guests per guest list', description: '',
            page_type: 'guest', scope: 'per_pointer', pointer_key: 'mail_list',
            value: 1, configured: true, usage: 1,
          }],
        });
      }
      return base(input, init);
    }));

    const csv = 'name,email\nBob,bob@x.io\nCara,cara@x.io\n';
    const response = await importCsv('/__plugin/admin/rsvp/8/import', csv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Guests per guest list');
    expect(html).toContain('Confirming will fail');
  });

  it('warns when the import would cost more credits than the balance, echoing the acting user', async () => {
    const base = listFetch();
    const actingHeaders: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      actingHeaders.push(new Headers(init?.headers).get('x-acting-user-id'));
      if (url.pathname === '/__cms/credits') {
        return Response.json({
          balance: 10,
          credits: [{
            key: 'import_guest', label: 'Import a guest', description: '', charge: 'page_create',
            page_type: 'guest', unit: 'action', value: 25, configured: true,
          }],
        });
      }
      return base(input, init);
    }));

    const form = new FormData();
    form.set('file', new File(['name,email\nBob,bob@x.io\nCara,cara@x.io\n'], 'g.csv', { type: 'text/csv' }));
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/import', {
      method: 'POST',
      headers: {
        'x-plugin-secret': 'shared-secret',
        'x-cms-user': JSON.stringify({ id: 42, email: 'a@b.c', name: 'Admin', role: 'admin', pii_reveal: true }),
      },
      body: form,
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('costs 50 credits');
    expect(html).toContain('you have 10');
    // Every CMS call in the request carries the echoed acting user id.
    expect(actingHeaders).toContain('42');
    expect(actingHeaders).not.toContain(null);
  });

  it('previews without a warning when the host has no limits endpoint', async () => {
    // listFetch 404s /__cms/limits — the quota lookup is best-effort UX and
    // must never block the preview.
    vi.stubGlobal('fetch', listFetch());
    const response = await importCsv('/__plugin/admin/rsvp/8/import', 'name,email\nBob,bob@x.io\n');
    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Preview import');
    expect(html).not.toContain('Confirming will fail');
  });

  // The confirm step carries the raw CSV (not an expanded payload) and re-derives
  // the plan server-side against the list's current guests.
  const confirmCsv = 'name,email,phone\nAda,ada@x.io,555-1234\nBob,bob@x.io,555-9999\n';
  const confirm = (mode: string, sink: ImportSink) => {
    vi.stubGlobal('fetch', listFetch(sink));
    return plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode, csv: confirmCsv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
  };

  it('re-importing a file with duplicate emails shows no updates (idempotent)', async () => {
    // Two existing guests share an email (one guest per CSV row was created on
    // the first import). Re-importing must match each to its own twin, not both
    // to the first — so nothing shows as an update.
    const dupGuests = [
      { id: 100, page_type: 'guest', page_id: 8, name: 'Ada', lect: { name: { en: 'Ada' }, email: 'dup@x.io', phone: '111' } },
      { id: 101, page_type: 'guest', page_id: 8, name: 'Ada Two', lect: { name: { en: 'Ada Two' }, email: 'dup@x.io', phone: '222' } },
    ];
    vi.stubGlobal('fetch', listFetch(undefined, dupGuests));
    const csv = 'name,email,phone\nAda,dup@x.io,111\nAda Two,dup@x.io,222\n';
    const response = await importCsv('/__plugin/admin/rsvp/8/import', csv);

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('0 new');
    expect(html).toContain('0 to update');
  });

  it('on confirm with the default mode, creates new and updates existing', async () => {
    const sink = { creates: [] as Array<Record<string, unknown>>, updates: [] as Array<{ id: number; body: unknown }> };
    const response = await confirm('new_and_update', sink);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    expect(sink.creates).toHaveLength(1);
    expect(sink.creates[0]).toMatchObject({ page_type: 'guest', page_id: 8, name: 'Bob' }); // new
    // Ada (id 100) matched by email → her missing phone is added.
    expect(sink.updates).toEqual([{ id: 100, body: { lect: { phone: '555-1234' } } }]);
  });

  it('batches multiple new guests on confirm', async () => {
    const sink = { batches: [] as Array<{ pages: Array<Record<string, unknown>> }>, creates: [] as unknown[], updates: [] as Array<{ id: number; body: unknown }> };
    vi.stubGlobal('fetch', listFetch(sink, []));
    const csv = [
      'name,email',
      'Bob,bob@x.io',
      'Cleo,cleo@x.io',
      'Dee,dee@x.io',
      'Eve,eve@x.io',
      'Finn,finn@x.io',
    ].join('\n');

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(sink.batches).toHaveLength(1);
    expect(sink.batches[0].pages.map((page) => page.name)).toEqual(['Bob', 'Cleo', 'Dee', 'Eve', 'Finn']);
    expect(sink.creates).toHaveLength(0);
  });

  it('splits a transiently failing import batch instead of failing the confirm', async () => {
    const sink = {
      batches: [] as Array<{ pages: Array<Record<string, unknown>> }>,
      creates: [] as Array<Record<string, unknown>>,
      failNextBatch: true,
      updates: [] as Array<{ id: number; body: unknown }>,
    };
    vi.stubGlobal('fetch', listFetch(sink, []));
    const csv = 'name,email\nBob,bob@x.io\nCleo,cleo@x.io\nDee,dee@x.io\n';

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(sink.batches.map((batch) => batch.pages.map((page) => page.name))).toEqual([
      ['Bob', 'Cleo', 'Dee'],
      ['Bob', 'Cleo'],
    ]);
    expect(sink.creates.map((page) => page.name)).toEqual(['Dee']);
  });

  it('mode new_only skips updates; update_only skips creates', async () => {
    const newOnly = { creates: [] as unknown[], updates: [] as Array<{ id: number; body: unknown }> };
    await confirm('new_only', newOnly);
    expect(newOnly.creates).toHaveLength(1); // Bob created
    expect(newOnly.updates).toHaveLength(0); // Ada untouched

    const updateOnly = { creates: [] as unknown[], updates: [] as Array<{ id: number; body: unknown }> };
    await confirm('update_only', updateOnly);
    expect(updateOnly.creates).toHaveLength(0); // Bob not created
    expect(updateOnly.updates).toHaveLength(1); // Ada updated
  });
});

// A confirm pass stops at its write budget (or when the runtime subrequest cap
// fires) and hands back a progress page that resubmits the same CSV, instead of
// dying with an unhandled "Too many subrequests" (Cloudflare error 1101).
describe('resumable import confirm', () => {
  // Updates go 25 guests per batch call, so 41 calls (one over the 40-call
  // pass budget) need 1001+ updates: 1005 leaves 5 for the follow-up pass.
  const GUEST_COUNT = 1005;

  // Existing guests g1..g1005; the first `withPhone` already have the CSV's phone.
  const manyGuests = (withPhone: number) => Array.from({ length: GUEST_COUNT }, (_, i) => ({
    id: 100 + i,
    page_type: 'guest',
    page_id: 8,
    name: `G${i + 1}`,
    lect: { name: { en: `G${i + 1}` }, email: `g${i + 1}@x.io`, ...(i < withPhone ? { phone: `555-${1000 + i}` } : {}) },
  }));
  const manyCsv = ['name,email,phone', ...Array.from({ length: GUEST_COUNT }, (_, i) => `G${i + 1},g${i + 1}@x.io,555-${1000 + i}`)].join('\n');

  type Sink = { calls: number; updates: Array<{ id: number; lect: unknown }> };

  // Mirrors listFetch, plus an optional batch-call count after which the
  // runtime subrequest cap "fires" (fetch itself throws; no request goes out).
  const resumableFetch = (guests: Array<Record<string, unknown>>, sink: Sink, capAfterCalls = Infinity) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: guests, total: guests.length });
      }
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'PATCH') {
        if (sink.calls >= capAfterCalls) throw new Error('Too many subrequests.');
        sink.calls += 1;
        const body = JSON.parse(String(init.body)) as { pages: Array<{ id: number; lect: unknown }> };
        sink.updates.push(...body.pages);
        return Response.json({ updated: body.pages.map((page) => ({ id: page.id })), errors: [] });
      }
      return new Response('not found', { status: 404 });
    });

  const confirmMany = () => plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
    body: new URLSearchParams({ mode: 'new_and_update', csv: manyCsv }),
  }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

  it('stops at the pass budget and returns an auto-continuing progress page', async () => {
    const sink: Sink = { calls: 0, updates: [] };
    vi.stubGlobal('fetch', resumableFetch(manyGuests(0), sink));

    const response = await confirmMany();

    expect(response.status).toBe(200);
    expect(sink.calls).toBe(40); // pass budget: 40 batch calls of 25 guests
    expect(sink.updates).toHaveLength(1000);
    const html = await renderedText(response);
    expect(html).toContain('1000 updated this pass');
    expect(html).toContain('5 record(s) left');
    expect(html).toContain('data-auto="1"');
    expect(html).toContain('name="csv"');
  });

  it('completes on the follow-up pass once earlier rows re-classify as unchanged', async () => {
    // Same CSV, but the first 1000 guests now carry the imported phone (the
    // previous pass wrote them) — classify leaves only the last 5 to update.
    const sink: Sink = { calls: 0, updates: [] };
    vi.stubGlobal('fetch', resumableFetch(manyGuests(1000), sink));

    const response = await confirmMany();

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    expect(sink.calls).toBe(1);
    expect(sink.updates.map((entry) => entry.id)).toEqual([1100, 1101, 1102, 1103, 1104]);
  });

  it('turns a mid-pass runtime subrequest cap into a progress page instead of crashing', async () => {
    const sink: Sink = { calls: 0, updates: [] };
    vi.stubGlobal('fetch', resumableFetch(manyGuests(0), sink, 3));

    const response = await confirmMany();

    expect(response.status).toBe(200);
    expect(sink.updates).toHaveLength(75);
    const html = await renderedText(response);
    expect(html).toContain('75 updated this pass');
    expect(html).toContain('930 record(s) left');
    expect(html).toContain('data-auto="1"');
  });

  it('does not auto-continue a pass that wrote nothing', async () => {
    const sink: Sink = { calls: 0, updates: [] };
    vi.stubGlobal('fetch', resumableFetch(manyGuests(0), sink, 0)); // cap fires on the first write

    const response = await confirmMany();

    expect(response.status).toBe(200);
    expect(sink.updates).toHaveLength(0);
    const html = await renderedText(response);
    expect(html).toContain('data-auto="0"');
    expect(html).toContain('could not apply');
  });

  it('defers unreached lists of an event import to the next pass', async () => {
    const guestCreates: Array<Record<string, unknown>> = [];
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [{ id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } }], total: 1 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        // The cap fires while creating the missing "General" list.
        if (body.page_type === 'mail_list') throw new Error('Too many subrequests.');
        guestCreates.push(body);
        return Response.json({ page: { id: 99, name: body.name } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const csv = 'guest_list_name,name,email\nVIP,Ada,ada@x.io\nGeneral,Grace,grace@x.io\n';
    const response = await plugin.fetch(request('/__plugin/admin/events/7/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    expect(guestCreates.map((guest) => guest.name)).toEqual(['Ada']); // VIP applied before the cap
    const html = await renderedText(response);
    expect(html).toContain('1 list(s) left');
    expect(html).toContain('data-auto="1"'); // Ada counts as progress → safe to auto-continue
  });
});

// CSV rows may carry an `id` column (preserved from legacy exports). When a
// requested id is already taken the host rejects it (id_conflict); the confirm
// now offers "assign new IDs" instead of dumping the raw batch error.
describe('import id conflict recovery', () => {
  type Sink = { creates: Array<Record<string, unknown>>; batches: Array<{ pages: Array<Record<string, unknown>> }> };

  // Host where guest id 555 is already taken: batch items requesting it error
  // with id_conflict (the rest of the batch is created); a single POST /pages
  // requesting it gets a 409.
  const conflictFetch = (sink: Sink) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { pages: Array<Record<string, unknown>> };
        sink.batches.push(body);
        const errors = body.pages.flatMap((page, index) => (page.id === 555 ? [{ index, error: 'id_conflict' }] : []));
        const created = body.pages.filter((page) => page.id !== 555).map((page, index) => ({ id: 300 + index, ...page }));
        return Response.json({ created, errors });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.id === 555) return Response.json({ error: 'id_conflict' }, { status: 409 });
        sink.creates.push(body);
        return Response.json({ page: { id: 900, ...body } });
      }
      return new Response('not found', { status: 404 });
    });

  const conflictCsv = 'id,name,email\n555,Ada,ada@x.io\n556,Bob,bob@x.io\n';
  const confirmWith = (body: Record<string, string>) => plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
    body: new URLSearchParams(body),
  }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

  it('offers to assign new IDs when a batch row conflicts', async () => {
    const sink: Sink = { creates: [], batches: [] };
    vi.stubGlobal('fetch', conflictFetch(sink));

    const response = await confirmWith({ mode: 'new_and_update', csv: conflictCsv });

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Import ID conflict');
    expect(html).toContain('Ada');
    expect(html).toContain('555');
    expect(html).toContain('name="assign_new_ids"');
    // Bob (id 556, free) was created by the same batch call before the stop.
    expect(sink.batches).toHaveLength(1);
  });

  it('retries only the conflicting rows without ids when assign_new_ids is set', async () => {
    const sink: Sink = { creates: [], batches: [] };
    vi.stubGlobal('fetch', conflictFetch(sink));

    const response = await confirmWith({ mode: 'new_and_update', csv: conflictCsv, assign_new_ids: '1' });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/rsvp/8');
    // The retry recreated only Ada, with the id dropped so the host assigns one.
    expect(sink.creates).toHaveLength(1);
    expect(sink.creates[0]).toMatchObject({ name: 'Ada' });
    expect(sink.creates[0].id).toBeUndefined();
  });

  it('surfaces a single-create conflict the same way', async () => {
    const sink: Sink = { creates: [], batches: [] };
    vi.stubGlobal('fetch', conflictFetch(sink));

    const response = await confirmWith({ mode: 'new_and_update', csv: 'id,name,email\n555,Ada,ada@x.io\n' });

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('Import ID conflict');
    expect(html).toContain('Ada');
  });
});

// The host clamps /__cms/pages to 500 rows per call, so a single list() call
// silently truncates guest lists past 500 — imports then re-created the
// un-fetched tail as duplicates and views/exports appeared capped at 500.
// listAll pages by offset until `total` is covered.
describe('guest lists past the host 500-row page cap', () => {
  it('classifies an import against the full list, paging by offset', async () => {
    const TOTAL = 700;
    const all = Array.from({ length: TOTAL }, (_, i) => ({
      id: 100 + i,
      page_type: 'guest',
      page_id: 8,
      name: `G${i + 1}`,
      lect: { name: { en: `G${i + 1}` }, email: `g${i + 1}@x.io`, phone: `555-${i}` },
    }));
    const listCalls: Array<{ offset: number; count: string | null }> = [];
    const writes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && (init?.method ?? 'GET') === 'GET' && url.searchParams.get('page_type') === 'guest') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 500); // the host's clamp
        const count = url.searchParams.get('count');
        listCalls.push({ offset, count });
        return Response.json({ pages: all.slice(offset, offset + limit), total: count === '0' ? -1 : TOTAL });
      }
      if (init?.method === 'POST' || init?.method === 'PUT') {
        writes.push(`${init.method} ${url.pathname}`);
        return Response.json({ page: { id: 999 } });
      }
      return new Response('not found', { status: 404 });
    }));

    // This row matches guest #650 — beyond the first 500-row page. Before
    // pagination it classified as "new" and re-imported as a duplicate.
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv: 'name,email,phone\nG650,g650@x.io,555-649\n' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302); // unchanged → nothing to write
    expect(writes).toHaveLength(0);
    // Paged through the whole list; only the first page pays for the COUNT(*).
    expect(listCalls).toEqual([
      { offset: 0, count: null },
      { offset: 500, count: '0' },
    ]);
  });

  it('halves the page size when a page blows the host CPU budget (1102/503)', async () => {
    const TOTAL = 700;
    const all = Array.from({ length: TOTAL }, (_, i) => ({
      id: 100 + i,
      page_type: 'guest',
      page_id: 8,
      name: `G${i + 1}`,
      lect: { name: { en: `G${i + 1}` }, email: `g${i + 1}@x.io`, phone: `555-${i}` },
    }));
    const listCalls: Array<{ offset: number; limit: number }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && (init?.method ?? 'GET') === 'GET' && url.searchParams.get('page_type') === 'guest') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 50);
        listCalls.push({ offset, limit });
        // Serializing 500 fat rows exceeds the host's per-request CPU.
        if (limit > 250) return new Response('error code: 1102', { status: 503 });
        return Response.json({ pages: all.slice(offset, offset + limit), total: TOTAL });
      }
      return new Response('not found', { status: 404 });
    }));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/import/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ mode: 'new_and_update', csv: 'name,email,phone\nG650,g650@x.io,555-649\n' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302); // completed despite the failing 500-row page
    expect(listCalls).toEqual([
      { offset: 0, limit: 500 }, // blows up
      { offset: 0, limit: 250 }, // retried smaller, same offset
      { offset: 250, limit: 250 },
      { offset: 500, limit: 250 },
    ]);
  });
});

// Cleanup for lists bloated by the pre-pagination import bug: identical copies
// (same name + every field) group; copies with activity are kept, the rest are
// soft-deleted to trash.
describe('remove duplicate guests', () => {
  const guests = [
    // Ada in triplicate — the copy with a check-in wins over the lowest id.
    { id: 100, page_type: 'guest', page_id: 8, name: 'Ada', lect: { name: { en: 'Ada' }, email: 'a@x.io', phone: '1' } },
    { id: 101, page_type: 'guest', page_id: 8, name: 'Ada', lect: { name: { en: 'Ada' }, email: 'a@x.io', phone: '1' } },
    { id: 102, page_type: 'guest', page_id: 8, name: 'Ada', lect: { name: { en: 'Ada' }, email: 'a@x.io', phone: '1', checkin: [{ status: 'checked-in', date: '2026-07-01T00:00:00Z' }] } },
    // Same email, different names — legitimate pair, never grouped.
    { id: 200, page_type: 'guest', page_id: 8, name: 'Bob', lect: { name: { en: 'Bob' }, email: 'shared@x.io' } },
    { id: 201, page_type: 'guest', page_id: 8, name: 'Bobby', lect: { name: { en: 'Bobby' }, email: 'shared@x.io' } },
    // Same name+email but a differing field — not identical, never grouped.
    { id: 300, page_type: 'guest', page_id: 8, name: 'Cara', lect: { name: { en: 'Cara' }, email: 'c@x.io', phone: '1' } },
    { id: 301, page_type: 'guest', page_id: 8, name: 'Cara', lect: { name: { en: 'Cara' }, email: 'c@x.io', phone: '2' } },
  ];

  const dedupeFetch = (removed: number[][]) =>
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/8') {
        return Response.json({ page: { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } } });
      }
      if (url.pathname === '/__cms/pages/7') return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      if (url.pathname === '/__cms/pages' && (init?.method ?? 'GET') === 'GET' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: guests, total: guests.length });
      }
      if (url.pathname === '/__cms/pages/delete-batch' && init?.method === 'POST') {
        removed.push((JSON.parse(String(init.body)) as { ids: number[] }).ids);
        return Response.json({ deleted: true });
      }
      return new Response('not found', { status: 404 });
    });

  it('previews only provably identical copies', async () => {
    vi.stubGlobal('fetch', dedupeFetch([]));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/dedupe', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('2 identical copies in 1 group(s)');
    expect(html).toContain('Ada');
    expect(html).not.toContain('Bobby'); // same email, different name — untouched
    expect(html).not.toContain('Cara'); // differing phone — untouched
  });

  it('deletes the inactive copies, keeping the checked-in one', async () => {
    const removed: number[][] = [];
    vi.stubGlobal('fetch', dedupeFetch(removed));

    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/dedupe', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('flash=Removed%202%20duplicate%20guest(s)');
    expect(removed).toEqual([[100, 101]]); // 102 (checked in) survives
  });
});

describe('add/remove guests from contacts', () => {
  const CONTACT_ADA = {
    id: 70,
    page_type: 'contact',
    name: 'Ada Lovelace',
    lect: {
      first_name: { en: 'Ada' },
      last_name: { en: 'Lovelace' },
      email: [{ type: 'personal', email: 'ada@example.com' }],
      phone: [{ type: 'mobile', phone: '+852 9876' }],
      position: [{ organization_name: { en: 'Analytical Engines' }, title: { en: 'Director' } }],
    },
  };
  const CONTACT_ALAN = {
    id: 71,
    page_type: 'contact',
    name: 'Alan Turing',
    lect: { first_name: { en: 'Alan' }, last_name: { en: 'Turing' }, email: [{ email: 'alan@example.com' }] },
  };
  const LIST = { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } };
  const EVENT = { id: 7, page_type: 'event', name: 'Launch', lect: {} };
  // Ada is already on the list, linked via the contact pointer.
  const GUEST_ADA = {
    id: 90, page_type: 'guest', name: 'Ada Lovelace', page_id: 8,
    lect: { email: 'ada@example.com', _pointers: { mail_list: '8', contact: '70' } },
  };

  function matching(term: string, seesEmails: boolean) {
    const pages = [CONTACT_ADA, CONTACT_ALAN].filter((page) => JSON.stringify(seesEmails ? page : { ...page, lect: { ...page.lect, email: [] } })
      .toLowerCase().includes(term.toLowerCase()));
    return { pages, total: pages.length };
  }

  function contactsCms() {
    const batches: Array<Record<string, unknown>> = [];
    const deletes: number[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages' && (!init?.method || init.method === 'GET')) {
        const type = url.searchParams.get('page_type');
        // Like the host: the list's `q` cannot see inside encrypted emails, advanced search can.
        if (type === 'contact') return Response.json(matching(url.searchParams.get('q') ?? '', false));
        if (type === 'mail_list') return Response.json({ pages: [LIST], total: 1 });
        if (type === 'guest') return Response.json({ pages: [GUEST_ADA], total: 1 });
        return Response.json({ pages: [], total: 0 });
      }
      if (url.pathname === '/__cms/pages/search') {
        const body = JSON.parse(String(init?.body)) as { page_type: string; criteria: Array<{ term: string }> };
        expect(body.page_type).toBe('contact');
        return Response.json(matching(body.criteria[0].term, true));
      }
      if (url.pathname === '/__cms/pages/batch' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        batches.push(body);
        const inputs = body.pages as Array<Record<string, unknown>>;
        return Response.json({ pages: inputs.map((page, index) => ({ id: 900 + index, ...page })) });
      }
      const idMatch = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (idMatch && init?.method === 'DELETE') {
        deletes.push(Number(idMatch[1]));
        return Response.json({ ok: true });
      }
      if (idMatch) {
        const page = [CONTACT_ADA, CONTACT_ALAN, LIST, EVENT, GUEST_ADA].find((entry) => entry.id === Number(idMatch[1]));
        return page ? Response.json({ page }) : new Response('not found', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    return { batches, deletes };
  }

  it('withholds contact and guest emails and denies downloads without personal-data reveal', async () => {
    const { batches } = contactsCms();
    const headers = { 'x-plugin-secret': 'shared-secret', 'x-cms-user': '{"role":"editor","pii_reveal":false}' };
    const options = env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' });

    for (const route of ['/rsvp/8/contacts?json=1', '/rsvp/8?json=1', '/events/7/all-guests?json=1']) {
      const response = await plugin.fetch(request('/__plugin/admin' + route, { headers }), options);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('Ada Lovelace');
      expect(body).not.toContain('ada@example.com');
      expect(body).not.toContain('alan@example.com');
    }
    for (const route of ['/rsvp/8/export', '/events/7/export']) {
      const response = await plugin.fetch(request('/__plugin/admin' + route, { headers }), options);
      expect(response.status).toBe(403);
    }
    for (const route of ['/rsvp/8', '/events/7/all-guests']) {
      const response = await plugin.fetch(request('/__plugin/admin' + route + '?json=1&q=ada%40example.com', { headers }), options);
      const body = await response.json() as { data: { guests: unknown[] } };
      expect(body.data.guests).toEqual([]);
    }
    const add = await plugin.fetch(request('/__plugin/admin/rsvp/8/contacts/add', {
      method: 'POST', headers, body: new URLSearchParams({ contact_ids: '71' }),
    }), options);
    expect(add.status).toBe(403);
    expect(batches).toHaveLength(0);
  });

  it('browses contacts showing who is already on the list', async () => {
    contactsCms();
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/contacts?q=a', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Alan Turing');
    // Ada flagged as already on the list; the add/remove buttons post back.
    expect(html).toContain('>yes</span>');
    expect(html).toContain('action="/admin/plugins/events/rsvp/8/contacts/add"');
    expect(html).toContain('formaction="/admin/plugins/events/rsvp/8/contacts/remove"');
  });

  it('finds contacts by email only for people who may see emails', async () => {
    contactsCms();
    const search = async (q: string, reveal: boolean) => {
      const response = await plugin.fetch(request(`/__plugin/admin/rsvp/8/contacts?json=1&q=${encodeURIComponent(q)}`, {
        headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': JSON.stringify({ role: 'admin', pii_reveal: reveal }) },
      }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
      return (await response.json() as { data: { rows: Array<{ name: string }> } }).data.rows.map((row) => row.name);
    };
    expect(await search('alan@example.com', true)).toEqual(['Alan Turing']);
    expect(await search('alan@example.com', false)).toEqual([]);
    expect(await search('turing', false)).toEqual(['Alan Turing']);
  });

  it('adds selected contacts as linked guests, skipping ones already on the list', async () => {
    const { batches } = contactsCms();
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/contacts/add', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([['contact_ids', '70'], ['contact_ids', '71'], ['q', '']]),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('Added%201%20guest(s)%2C%201%20already%20on%20the%20list');
    expect(batches).toHaveLength(1);
    const created = (batches[0].pages as Array<Record<string, unknown>>);
    expect(created).toHaveLength(1);
    const guest = created[0] as { name: string; page_id: number; lect: Record<string, unknown> };
    expect(guest.name).toBe('Alan Turing');
    expect(guest.page_id).toBe(8);
    expect(guest.lect.email).toBe('alan@example.com');
    expect((guest.lect._pointers as Record<string, string>).contact).toBe('71');
    expect((guest.lect._pointers as Record<string, string>).mail_list).toBe('8');
  });

  it('removes the guests linked to the selected contacts', async () => {
    const { deletes } = contactsCms();
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/contacts/remove', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([['contact_ids', '70'], ['q', '']]),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(deletes).toEqual([90]);
  });

  it('denies the contact flows without edit access', async () => {
    contactsCms();
    const response = await plugin.fetch(request('/__plugin/admin/rsvp/8/contacts', {
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': cmsUser('viewer', ['events:view']) },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));
    expect(response.status).toBe(403);
  });
});

describe('Label templates', () => {
  const sampleDesign = {
    labelConfig: { width: 60, height: 60, backgroundColor: '#ffffff', borderColor: '#000000', borderWidth: 1, borderRadius: 0 },
    elementIdCounter: 10,
    textElements: [{
      elementId: 'text-6', elementName: '', x: '167', y: '150', text: '[@name]',
      fontSize: '27', fontSizeSecondary: '18', fontSizeTertiary: '16', lineHeight: '1',
      maxWidth: '325', maxLines: '2', autoSplit: '0', balanceOrphans: '0',
      fontFamily: 'Arial, "Noto Sans CJK SC", "Noto Sans SC", sans-serif',
      fontPrimary: '', fontSecondary: '', fontTertiary: '', fontFallback: 'Arial, sans-serif',
      fontUnicodePrimary: '', fontUnicodeSecondary: '', fontUnicodeTertiary: '',
      fill: 'rgb(0, 0, 0)', fontWeight: 'bold', fontStyle: 'normal', textDecoration: 'none',
      textAnchor: 'middle', growDirection: 'down', rotation: '0',
      parent: 'label', anchorX: 'left', anchorY: 'top', offsetX: '167', offsetY: '150', zIndex: 2,
    }],
    imageElements: [],
    shapeElements: [],
    qrcodeElements: [{
      elementId: 'qrcode-10', elementName: '', x: '114.5', y: '10', size: '100',
      qrText: '[@checkin_qrcode]', errorLevel: 'M', rotation: '0',
      parent: 'label', anchorX: 'left', anchorY: 'top', offsetX: '114.5', offsetY: '10', zIndex: 3,
    }],
    rotatePreview: false,
    exportedAt: '2026-07-14T01:16:20.461Z',
    version: '1.0',
  };

  it('lists label templates with sizes parsed from the stored design', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'label') {
        expect(url.searchParams.get('include_live_status')).toBe('1');
        return Response.json({ pages: [
          { id: 21, page_type: 'label', page_id: 7, name: 'Badge', weight: 20, isPublished: true, lect: { design: JSON.stringify(sampleDesign) } },
          { id: 22, page_type: 'label', page_id: 7, name: 'Blank', weight: 10, lect: {} },
        ], total: 2 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    expect(html).toContain('href="/admin/plugins/events/events/7/labels/21"');
    expect(html).toContain('60mm × 60mm');
    // A label without a stored design falls back to the default size.
    expect(html).toContain('60mm × 30mm');
    expect(html).toContain('Published');
    expect(html).toContain('Draft');
    expect(html).toContain('action="/admin/pages/21/unpublish?return_to=%2Fadmin%2Fplugins%2Fevents%2Fevents%2F7%2Flabels"');
    expect(html).toContain('action="/admin/pages/22/publish?return_to=%2Fadmin%2Fplugins%2Fevents%2Fevents%2F7%2Flabels"');
    expect(html).toContain('action="/admin/plugins/events/events/7/labels/21/delete"');
    expect(html.indexOf('Blank')).toBeLessThan(html.indexOf('Badge'));
    expect(html).toContain('data-reorder="/admin/pages/batch-weight"');
    expect(html).toContain('data-reorder-key="updates"');
    expect(html).toContain('data-reorder-handle-only');
    expect(html).toContain('data-id="21"');
    expect(html).toContain('data-reorder-handle');
  });

  it('creates a label page with a default legacy-format design document', async () => {
    let createRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        createRequest = init;
        return Response.json({ page: { id: 21 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ name: 'Badge', width: '60', height: '60' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/7/labels/21');
    const body = JSON.parse(String(createRequest?.body)) as { page_type: string; lect: { _type: string; design: string } };
    expect(body.page_type).toBe('label');
    const design = JSON.parse(body.lect.design);
    expect(design.labelConfig).toMatchObject({ width: 60, height: 60, backgroundColor: '#ffffff' });
    expect(design.textElements).toEqual([]);
    expect(design.qrcodeElements).toEqual([]);
  });

  it('creates a label seeded from an uploaded legacy design file', async () => {
    let createRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        createRequest = init;
        return Response.json({ page: { id: 21 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const designJson = JSON.stringify(sampleDesign, null, 2);
    const form = new FormData();
    form.set('name', 'Imported badge');
    form.set('width', '40');
    form.set('height', '20');
    form.set('design_file', new File([designJson], 'label-design-2026-07-14.json', { type: 'application/json' }));
    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/new', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: form,
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/7/labels/21');
    const body = JSON.parse(String(createRequest?.body)) as { lect: { design: string } };
    // The uploaded file is stored verbatim; its labelConfig wins over the size fields.
    expect(body.lect.design).toBe(designJson);
  });

  it('rejects an uploaded design file that is not a legacy-format document', async () => {
    let created = false;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        created = true;
        return Response.json({ page: { id: 21 } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const form = new FormData();
    form.set('name', 'Imported badge');
    form.set('design_file', new File(['not json at all'], 'notes.txt', { type: 'text/plain' }));
    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/new', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
      body: form,
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location'))
      .toBe('/admin/plugins/events/events/7/labels/new?flash=Design%20is%20not%20valid%20JSON');
    expect(created).toBe(false);
  });

  it('renders the label editor with the stored design, tokens and editor scripts', async () => {
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', slug: 'launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/21') {
        expect(url.searchParams.get('include_live_status')).toBe('1');
        return Response.json({ page: { id: 21, page_type: 'label', page_id: 7, name: 'Badge', isPublished: true, lect: { design: JSON.stringify(sampleDesign) } } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, page_type: 'mail_list', name: 'VIP', weight: 20, lect: {} },
          { id: 15, page_type: 'mail_list', name: 'General', weight: 1, lect: {} },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        return Response.json({ pages: [
          { id: 9, page_type: 'guest', page_id: 8, name: 'Ada Wong', lect: { organization: 'Umbrella', prefer_language: 'zh-hant', zh_hant_name: '王阿達' } },
        ], total: 1 });
      }
      if (url.pathname === '/__cms/pages/9') {
        return Response.json({ page: { id: 9, page_type: 'guest', page_id: 8, name: 'Ada Wong', lect: { organization: 'Umbrella', prefer_language: 'zh-hant', zh_hant_name: '王阿達' } } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/21?list=8&guest=9', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    const html = await renderedText(response);
    // The stored design round-trips into the save form untouched (escaped).
    expect(html).toContain('id="labelDesignField"');
    expect(html).toContain('[@checkin_qrcode]');
    // Guest preview tokens include the legacy conveniences: the compact
    // check-in QR payload and the preferred-language name/company.
    expect(html).toContain('&#34;checkin_qrcode&#34;:&#34;EAI8:1:M:');
    expect(html).toContain('&#34;prefer_name&#34;:&#34;王阿達&#34;');
    expect(html).toContain('&#34;prefer_company&#34;:&#34;Umbrella&#34;');
    // The editor is progressive enhancement: approved scripts, fallback notice.
    expect(html).toContain('<script src="/admin/plugins/events/assets/qrcode.min.js" defer></script>');
    expect(html).toContain('<script src="/admin/plugins/events/assets/label-encoder.js" defer></script>');
    expect(html).toContain('<script src="/admin/plugins/events/assets/label-printer.js" defer></script>');
    expect(html).toContain('<script src="/admin/plugins/events/assets/label-editor.js" defer></script>');
    expect(html).toContain('href="/admin/plugins/checkin/kiosk/7/settings"');
    // Selecting a list exposes the legacy-style persistent batch queue. Its
    // guest token payload uses the same server-side token enrichment as the
    // single-label preview.
    expect(html).toContain('id="batchPrintPanel"');
    expect(html).toContain('data-storage-key="events-label-batch-21-8"');
    expect(html).toContain('class="batch-guest-checkbox h-4 w-4 mt-0.5" data-guest-id="9"');
    expect(html).toContain('data-batch-tokens="9"');
    expect(html).toContain('id="batchPrintButton"');
    expect(html).toContain('id="labelEditorFallback"');
    expect(html.indexOf('>General</option>')).toBeLessThan(html.indexOf('>VIP</option>'));
    expect(html).toContain('action="/admin/plugins/events/events/7/labels/21"');
    expect(html).toContain('id="label-name" form="labelSaveForm"');
    expect(html).toContain('placeholder="Template name"');
    expect(html).toContain('action="/admin/pages/21/unpublish?return_to=%2Fadmin%2Fplugins%2Fevents%2Fevents%2F7%2Flabels%2F21"');
    expect(html).toContain('aria-label="Unpublish label"');
  });

  it('searches guests across the whole event for the preview picker', async () => {
    let guestQuery: URLSearchParams | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', slug: 'launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/21') {
        return Response.json({ page: { id: 21, page_type: 'label', page_id: 7, name: 'Badge', lect: {} } });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'mail_list') {
        return Response.json({ pages: [
          { id: 8, page_type: 'mail_list', name: 'VIP', lect: {} },
          { id: 15, page_type: 'mail_list', name: 'Media', lect: {} },
        ], total: 2 });
      }
      if (url.pathname === '/__cms/pages' && url.searchParams.get('page_type') === 'guest') {
        guestQuery = url.searchParams;
        return Response.json({ pages: [
          // Moved guest: the mail_list pointer (8) wins over a stale page_id.
          { id: 9, page_type: 'guest', page_id: 15, name: 'Ada Wong', lect: { _pointers: { mail_list: '8' } } },
          // Legacy guest without pointers falls back to page_id.
          { id: 30, page_type: 'guest', page_id: 15, name: 'Adam Smith', lect: {} },
        ], total: 2 });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/21?q=ada', {
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(200);
    // The search fans out over the event's guest-list ids (guests only
    // reliably carry a mail_list pointer, not an event pointer), and the q
    // goes to the host so its Chinese variant widening applies.
    expect(guestQuery?.get('q')).toBe('ada');
    expect(guestQuery?.get('pointer_key')).toBe('mail_list');
    expect(guestQuery?.get('pointer_values')).toBe('15,8');
    const html = await renderedText(response);
    // Matches are labeled with their guest list so same-name guests are tellable apart.
    expect(html).toContain('Ada Wong — VIP');
    expect(html).toContain('Adam Smith — Media');
    expect(html).toContain('id="guestSearchInput"');
    expect(html).toContain('value="ada"');
    expect(html).toContain('2 matching guests…');
    // The first match previews immediately — a search with hits must visibly
    // change the page, not just reword the dropdown placeholder.
    expect(html).toContain('<option value="9" selected>');
    expect(html).toContain('&#34;lead_id&#34;:&#34;9&#34;');
  });

  it('saves a legacy design document unchanged and preserves the preview selection', async () => {
    let updateRequest: RequestInit | undefined;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/21') {
        if (init?.method === 'PUT') {
          updateRequest = init;
          return Response.json({ page: { id: 21 } });
        }
        return Response.json({ page: { id: 21, page_type: 'label', page_id: 7, name: 'Badge', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const designJson = JSON.stringify(sampleDesign);
    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/21', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ name: 'Badge', design: designJson, list: '8', guest: '9' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location'))
      .toBe('/admin/plugins/events/events/7/labels/21?list=8&guest=9&flash=Label%20saved');
    const body = JSON.parse(String(updateRequest?.body)) as { lect: { design: string } };
    // Byte-identical round trip — legacy exports stay loadable in the legacy tool.
    expect(body.lect.design).toBe(designJson);
  });

  it('rejects a design that is not a legacy-format document', async () => {
    let updated = false;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/21') {
        if (init?.method === 'PUT') updated = true;
        return Response.json({ page: { id: 21, page_type: 'label', page_id: 7, name: 'Badge', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/21', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-plugin-secret': 'shared-secret' },
      body: new URLSearchParams({ name: 'Badge', design: '{"nope":true}' }),
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('flash=Design%20is%20missing%20labelConfig');
    expect(updated).toBe(false);
  });

  it('deletes a label template after confirming it belongs to the event', async () => {
    let removed = false;
    const cmsFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/7') {
        return Response.json({ page: { id: 7, page_type: 'event', name: 'Launch', lect: {} } });
      }
      if (url.pathname === '/__cms/pages/21') {
        if (init?.method === 'DELETE') {
          removed = true;
          return Response.json({ ok: true });
        }
        return Response.json({ page: { id: 21, page_type: 'label', page_id: 7, name: 'Badge', lect: {} } });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', cmsFetch);

    const response = await plugin.fetch(request('/__plugin/admin/events/7/labels/21/delete', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/admin/plugins/events/events/7/labels');
    expect(removed).toBe(true);
  });

  it('serves the label editor assets for CMS approval', async () => {
    const editorAsset = await plugin.fetch(request('/assets/label-editor.js'), env({ PLUGIN_SECRET: 'shared-secret' }));
    expect(editorAsset.status).toBe(200);
    const editorScript = await editorAsset.text();
    expect(editorScript).toContain("document.getElementById('labelSvg')");
    expect(editorScript).toContain('connectAndPrintWithBitmap');
    expect(editorScript).toContain('var width = Math.round(svgWidth * 2)');
    expect(editorScript).toContain('var height = Math.round(svgHeight * 2)');
    expect(editorScript).toContain("          'threshold'\n");
    expect(editorScript).toContain('async function encodeCurrentLabel()');
    expect(editorScript).toContain("localStorage.setItem(batchStorageKey, JSON.stringify(checkedBatchIds()))");
    expect(editorScript).toContain("editor.tokens = JSON.parse(guestTokensField.value) || {}");
    expect(editorScript).toContain("getPrinterMode() === 'server'");
    expect(editorScript).not.toContain('window.print');

    const qrAsset = await plugin.fetch(request('/assets/qrcode.min.js'), env({ PLUGIN_SECRET: 'shared-secret' }));
    expect(qrAsset.status).toBe(200);
    expect(await qrAsset.text()).toContain('qrcode');

    const encoderAsset = await plugin.fetch(request('/assets/label-encoder.js'), env({ PLUGIN_SECRET: 'shared-secret' }));
    expect(encoderAsset.status).toBe(200);
    const encoderScript = await encoderAsset.text();
    expect(encoderScript).toContain('class LabelEncoder');
    expect(encoderScript).toContain("'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgData)");
    expect(encoderScript).toContain("callback(new Error('The label SVG could not be rasterized'))");

    const printerAsset = await plugin.fetch(request('/assets/label-printer.js'), env({ PLUGIN_SECRET: 'shared-secret' }));
    expect(printerAsset.status).toBe(200);
    const printerScript = await printerAsset.text();
    expect(printerScript).toContain("checkin_printer_server_enabled");
    expect(printerScript).toContain('navigator.usb');
    expect(printerScript).toContain('return false');
  });
});
