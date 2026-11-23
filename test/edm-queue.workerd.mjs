import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve('wrangler/package.json');
const { Miniflare } = createRequire(wranglerPackage)('miniflare');

const guests = Array.from({ length: 105 }, (_, index) => ({
  id: 1000 + index, name: `Guest ${index}`, page_type: 'guest', page_id: 8,
  lect: { email: `guest${index}@example.invalid`, _pointers: { mail_list: '8' } },
}));
const cmsPages = {
  7: { id: 7, name: 'Launch', page_type: 'event', lect: {} },
  8: { id: 8, name: 'Guests', page_type: 'mail_list', page_id: 7, lect: { _pointers: { event: '7', edm: '50' } } },
  50: { id: 50, name: 'Invitation', page_type: 'edm', page_id: 7, lect: {
    subject: { en: 'Invitation' }, heading: { en: 'Join us' }, body: { en: '<p>Hello {{name}}.</p>' }, sender: 'events@example.invalid',
  } },
};

async function dispatch(runtime, pathname, init) {
  return runtime.dispatchFetch(`https://events.test${pathname}`, { redirect: 'manual', ...init, signal: AbortSignal.timeout(5000) });
}

async function receive(runtime, expected) {
  const deadline = Date.now() + 5000;
  do {
    const response = await dispatch(runtime, '/__smoke/received');
    assert.equal(response.status, 200);
    const received = await response.json();
    if (received.length >= expected) return received.sort((a, b) => a - b);
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${expected} Queue deliveries`);
}

test('Events resumes a partially queued blast across a real Workerd restart', { timeout: 45000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'events-edm-workerd-'));
  let runtime;
  try {
    await promisify(execFile)(process.execPath, [
      path.join(path.dirname(wranglerPackage), 'bin/wrangler.js'),
      'deploy', '--dry-run', '--outdir', directory,
    ], { cwd: root, timeout: 15000 });
    await rename(path.join(directory, 'index.js'), path.join(directory, 'index.mjs'));
    await copyFile(path.join(root, 'test/fixtures/edm-queue-worker.mjs'), path.join(directory, 'fixture.mjs'));

    const viewsDirectory = path.join(root, 'views');
    const viewFiles = (await readdir(viewsDirectory, { recursive: true })).filter((name) => name.endsWith('.liquid'));
    const views = Object.fromEntries(await Promise.all(viewFiles.map(async (name) =>
      ['/' + name, await readFile(path.join(viewsDirectory, name), 'utf8')])));
    await writeFile(path.join(directory, 'cms-fixture.mjs'), `
      const guests = ${JSON.stringify(guests)};
      const pages = ${JSON.stringify(cmsPages)};
      export default {
        async fetch(request) {
          const { pathname, searchParams } = new URL(request.url);
          if (pathname === '/__cms/pages' && searchParams.get('page_type') === 'guest') {
            return Response.json({ pages: guests, total: guests.length });
          }
          if (pathname === '/__cms/pages/publish') {
            const { ids } = await request.json();
            return Response.json({ published: ids, errors: [], count: ids.length });
          }
          const page = pages[pathname.split('/').at(-1)];
          return page ? Response.json({ page }) : new Response(null, { status: 404 });
        }
      };
    `);
    await writeFile(path.join(directory, 'views-fixture.mjs'), `
      const views = ${JSON.stringify(views)};
      export default { fetch(request) {
        const view = views[new URL(request.url).pathname];
        return view === undefined ? new Response(null, { status: 404 }) : new Response(view);
      } };
    `);

    const createRuntime = (rejectTail) => new Miniflare({
      durableObjectsPersist: path.join(directory, 'storage'),
      workers: [
        {
          name: 'events', modules: true, modulesRoot: directory, scriptPath: path.join(directory, 'fixture.mjs'),
          compatibilityDate: '2026-07-14', compatibilityFlags: ['nodejs_compat'],
          bindings: { REJECT_TAIL: rejectTail, CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'local-test-secret' },
          durableObjects: { EDM_QUEUE_PROGRESS: { className: 'EdmQueueProgress', useSQLite: true } },
          queueProducers: { MAIL_QUEUE: 'edm-local' },
          queueConsumers: { 'edm-local': { maxBatchSize: 100, maxBatchTimeout: 1 } },
          serviceBindings: { VIEWS: 'views-fixture' },
          outboundService: 'cms-fixture',
        },
        ...['cms-fixture', 'views-fixture'].map((name) => ({
          name, modules: true, modulesRoot: directory, scriptPath: path.join(directory, `${name}.mjs`),
          compatibilityDate: '2026-07-14',
        })),
      ],
    });
    const headers = { 'x-plugin-secret': 'local-test-secret' };
    const send = (instance) => dispatch(instance, '/__plugin/admin/edm/50/send-list?json', {
      method: 'POST', headers, body: new URLSearchParams({ list_id: '8', batch_id: 'local-resume' }),
    });

    runtime = createRuntime(true);
    const interrupted = await send(runtime);
    assert.equal(interrupted.status, 503, await interrupted.clone().text());
    const partial = await interrupted.json();
    assert.equal(partial.status, 'retryable');
    assert.equal(partial.next, 100);
    const first = await receive(runtime, 100);
    assert.deepEqual(first, guests.slice(0, 100).map(({ id }) => id));
    await runtime.dispose();

    runtime = createRuntime(false);
    const checkpoint = await dispatch(runtime, '/__plugin/admin/edm/50/queue-review?list_id=8&batch_id=local-resume&json', { headers });
    assert.deepEqual(await checkpoint.json(), { status: 'ready', next: 100, total: 105 });
    assert.equal((await send(runtime)).status, 302);
    assert.equal((await send(runtime)).status, 302);
    const tail = await receive(runtime, 5);
    assert.deepEqual(tail, guests.slice(100).map(({ id }) => id));
    // An accidental replay can arrive on the next consumer batch timeout.
    await delay(1300);
    assert.deepEqual(await (await dispatch(runtime, '/__smoke/received')).json(), tail);
  } finally {
    try { await runtime?.dispose(); } finally { await rm(directory, { recursive: true, force: true }); }
  }
});
