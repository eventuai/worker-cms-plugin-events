import { EdmQueueProgress } from '../src/edm-queue';

export function queueCheckpoints(env: ConstructorParameters<typeof EdmQueueProgress>[1]) {
  const data = new Map<string, Map<string, unknown>>();
  const instances = new Map<string, EdmQueueProgress>();
  const binding = {
    getByName(name: string) {
      let object = instances.get(name);
      if (!object) {
        const values = data.get(name) ?? new Map<string, unknown>();
        data.set(name, values);
        const state = {
          storage: {
            get: async (key: string) => structuredClone(values.get(key)),
            put: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
          },
        } as DurableObjectState;
        object = new EdmQueueProgress(state, env);
        instances.set(name, object);
      }
      return { fetch: (url: string, init?: RequestInit) => object.fetch(new Request(url, init)) };
    },
  } as unknown as DurableObjectNamespace;
  return { binding, restart: () => instances.clear() };
}
