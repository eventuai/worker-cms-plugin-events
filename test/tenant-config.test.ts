import { beforeEach, describe, expect, it } from 'vitest';
import { clearTenantCache } from '@lionrockjs/worker-cms-plugin';
import MANIFEST from '../src/manifest.json';
import plugin from './signed-worker';

const CMS = 'https://cms.test';
const SECRET = 'a'.repeat(64);

function fakeKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
    async list({ prefix = '' }: { prefix?: string } = {}) {
      return { keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: '' };
    },
  } as unknown as KVNamespace;
}

function hostRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('x-cms-tenant', CMS);
  headers.set('x-plugin-secret', SECRET);
  return new Request(`https://events.test${path}`, { ...init, headers });
}

beforeEach(() => {
  clearTenantCache();
});

describe('tenant variables', () => {
  it('declares EMAIL_QUALITY_KEY in the manifest', () => {
    expect(MANIFEST.tenantVars).toEqual(['EMAIL_QUALITY_KEY']);
  });

  it('stores and reads EMAIL_QUALITY_KEY per tenant and refuses undeclared vars', async () => {
    const tenants = fakeKv();
    await tenants.put(`tenant:${CMS}`, JSON.stringify({ id: CMS, cmsUrl: CMS, secret: SECRET }));
    const env = { VIEWS: { fetch: () => new Response('not found', { status: 404 }) }, TENANTS: tenants };

    const put = await plugin.fetch(hostRequest('/__plugin/tenants/config', {
      method: 'PUT',
      body: JSON.stringify({ vars: { EMAIL_QUALITY_KEY: 'host-configured-key' } }),
    }), env as never);
    expect(put.status).toBe(200);

    const read = await (await plugin.fetch(hostRequest('/__plugin/tenants/config'), env as never)).json() as { vars: Record<string, string> };
    expect(read).toMatchObject({ vars: { EMAIL_QUALITY_KEY: '' }, configured: ['EMAIL_QUALITY_KEY'] });

    const rejected = await plugin.fetch(hostRequest('/__plugin/tenants/config', {
      method: 'PUT',
      body: JSON.stringify({ vars: { PLUGIN_SECRET: 'nope' } }),
    }), env as never);
    expect(rejected.status).toBe(400);
  });
});
