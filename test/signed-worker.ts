import worker from '../src/index';
import { signRequest } from '@lionrockjs/worker-cms-plugin';
export * from '../src/index';

// These fixtures supply the host key locally. Never send it to the Worker.
const replay = {
  idFromName: (name: string) => name,
  get: () => ({ fetch: async () => new Response(null, { status: 201 }) }),
};
export default {
  ...worker,
  async fetch(request: Request, env: object, ...rest: unknown[]) {
    const key = request.headers.get('x-plugin-secret');
    // Use independent transport bytes. A chain of Node Request.clone()
    // tees can leave a downstream form reader holding an unusable stream.
    const body = key && request.body ? await request.clone().arrayBuffer() : undefined;
    const transport = (headers: Headers) => new Request(request.url, { headers, method: request.method, body });
    const signed = key
      ? transport((await signRequest(transport(request.headers), key, 'host-to-plugin')).headers)
      : request;
    return Reflect.apply(worker.fetch, worker, [signed, { CMS_REPLAY: replay, ...env }, ...rest]);
  },
} as typeof worker;
