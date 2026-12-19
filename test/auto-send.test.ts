import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('submits only the guests left visible by the filter, read when the form is sent', async () => {
  const script = await readFile(fileURLToPath(new URL('../views/assets/auto-send.js', import.meta.url).href), 'utf8');
  const rows = [1, 2, 3].map((id) => ({ hidden: false, getAttribute: () => String(id) }));
  let onFormData: (event: unknown) => void = () => {};
  runInNewContext(script, { document: {
    documentElement: { dataset: {} },
    addEventListener: (type: string, callback: typeof onFormData) => { if (type === 'formdata') onFormData = callback; },
    querySelectorAll: () => rows,
  } });
  const submit = (autoSend: boolean) => {
    const formData = new FormData();
    onFormData({ target: { matches: () => autoSend }, formData });
    return formData.get('guest_ids');
  };

  expect(submit(true)).toBe('1,2,3');
  rows[1].hidden = true;
  expect(submit(true)).toBe('1,3');
  expect(submit(false)).toBeNull();
});
