import { afterEach, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import manifest from '../src/manifest.json';
import { actingToken } from '../src/permissions';

const SIGNED_IN = JSON.stringify({ id: 7, role: 'editor', acting_token: 'v1.7.9.1900000000.mac' });
const request = (user?: string) => new Request('https://plugin.test/__plugin/admin', { headers: user === undefined ? {} : { 'x-cms-user': user } });
const calls: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
const stub = (body: unknown = { pages: [], total: 0, sealed: false }) => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init, headers: new Headers(init.headers) });
    return Response.json(body);
  }));
};
afterEach(() => vi.unstubAllGlobals());

it('reads the signed token only from a well-formed user header', () => {
  expect(actingToken(request(SIGNED_IN))).toBe('v1.7.9.1900000000.mac');
  for (const user of [undefined, '', 'null', '{', '{"acting_token":5}', '{"id":7}']) expect(actingToken(request(user))).toBeNull();
});

it('proves the user to the CMS on every call, and never follows a redirect', async () => {
  const cms = () => new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret' });
  for (const [client, id, token] of [[cms().actAs(7, 'token'), '7', 'token'], [cms(), null, null], [cms().actAs(null, 'token'), null, null]] as const) {
    stub({ pages: [], total: 0, limits: [], published: [5], errors: [] });
    await client.list('guest');
    await client.listWithLiveStatus('guest');
    await client.limits();
    await client.publishMany([5]);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.headers.get('x-acting-user-id')).toBe(id);
      expect(call.headers.get('x-acting-user-token')).toBe(token);
      expect(call.init.redirect, call.url).toBe('manual');
    }
  }
});

it('asks for the approval it needs to publish pages', () => {
  expect(manifest.capabilities).toContain('publish:trigger');
});
