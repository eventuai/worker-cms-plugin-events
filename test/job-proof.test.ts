import { afterEach, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import worker from './signed-worker';

const config = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret' };
const token = 'r'.repeat(43);
const capability = 'scoped-service-identity';
afterEach(() => { vi.unstubAllGlobals(); });

function hook(proof?: string) {
  const request = new Request('https://events.test/__plugin/hooks/submission', {
    method: 'POST',
    headers: { 'x-plugin-secret': config.PLUGIN_SECRET, 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'submission', page: { id: 501, page_type: 'rsvp_response' } }),
  });
  return Reflect.apply(worker.fetch, worker, [request, { ...config, SERVICE_TOKEN_RSVP: proof }]);
}

it('refuses missing and malformed RSVP grants before contacting the host', async () => {
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  for (const proof of [undefined, 'bad']) expect((await hook(proof)).status).toBe(503);
  expect(network).not.toHaveBeenCalled();
});

it('withholds credentials and page requests when discovery fails', async () => {
  for (const capabilities of [[], [capability, capability], [capability, null]]) {
    const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return Response.json({ security: { version: 1, capabilities }, path: request.url });
    });
    vi.stubGlobal('fetch', network);
    expect((await hook(token)).status).toBe(503);
    expect(network).toHaveBeenCalledTimes(1);
    const request = new Request(...network.mock.calls[0]);
    expect(new URL(request.url).pathname).toBe('/__cms/protocol');
    expect(request.headers.has('x-cms-service-token')).toBe(false);
  }
});

it('uses one service identity for SDK and raw page calls and keeps discovery separate', async () => {
  const calls: Array<[string, string | null]> = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push([path, request.headers.get('x-cms-service-token')]);
    if (path === '/__cms/protocol') return Response.json({ version: 1, security: { version: 1, capabilities: [capability] } });
    return Response.json({ pages: [], total: 0, page: { id: 7, uuid: 'test-7', lect: {} } });
  });
  const job = await new CmsClient(config).forJob(token);
  await job.listIdsPage('mail_list');
  await job.get(7);
  await job.update(7, { name: 'Sent' });
  await job.getProtocol();
  expect(calls).toEqual([
    ['/__cms/protocol', null], ['/__cms/pages', token], ['/__cms/pages/7', token],
    ['/__cms/pages/7', token], ['/__cms/protocol', null],
  ]);
  expect(() => job.actAs(42)).toThrow('acting_context_conflict');
  await expect(new CmsClient(config).actAs(42).forJob(token)).rejects.toThrow('acting_context_conflict');
});
