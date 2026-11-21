import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

async function clipboardHarness(options: { clipboard?: boolean; failure?: boolean } = {}) {
  const script = await readFile(fileURLToPath(new URL('../views/assets/copy-rsvp-link.js', import.meta.url).href), 'utf8');
  const button = { disabled: false };
  const status = { textContent: '' };
  const selected = { value: '', type: '', readOnly: false, className: '', setAttribute: vi.fn(), focus: vi.fn(), select: vi.fn() };
  const form = {
    action: 'https://cms.test/admin/plugins/events/rsvp/8/guests/9/rsvp-link',
    dataset: { copied: 'Copied', copyManually: 'Copy manually', error: 'Could not prepare link' } as Record<string, string>,
    matches: (selector: string) => selector === '[data-copy-rsvp-form]',
    querySelector: (selector: string) => selector.startsWith('button') ? button : selector === '[data-copy-rsvp-status]' ? status : null,
    appendChild: vi.fn(),
  };
  let submit: (event: { target: typeof form; preventDefault: () => void }) => Promise<void> = async () => {};
  const writeText = vi.fn(async () => undefined);
  const fetcher = vi.fn(async () => options.failure ? Response.json({ error: 'Publishing failed' }, { status: 502 }) : Response.json({ url: 'https://rsvp.test/rsvp/7/8/9/sign?edm=50' }));
  const context = {
    document: { documentElement: { dataset: {} }, addEventListener: (_: string, callback: typeof submit) => { submit = callback; }, createElement: () => selected },
    navigator: options.clipboard ? { clipboard: { writeText } } : {},
    fetch: fetcher,
    FormData: class {},
    URL,
  };
  runInNewContext(script, context);
  const preventDefault = vi.fn();
  await submit({ target: form, preventDefault });
  return { form, button, status, selected, writeText, fetcher, preventDefault };
}

it('copies a freshly prepared RSVP URL and restores the button', async () => {
  const result = await clipboardHarness({ clipboard: true });
  expect(result.preventDefault).toHaveBeenCalled();
  expect(result.fetcher).toHaveBeenCalledOnce();
  expect(result.writeText).toHaveBeenCalledWith('https://rsvp.test/rsvp/7/8/9/sign?edm=50');
  expect(result.status.textContent).toBe('Copied');
  expect(result.button.disabled).toBe(false);
});

it('provides a selected manual-copy input when clipboard access is unavailable', async () => {
  const result = await clipboardHarness();
  expect(result.form.appendChild).toHaveBeenCalledWith(result.selected);
  expect(result.selected.value).toBe('https://rsvp.test/rsvp/7/8/9/sign?edm=50');
  expect(result.selected.select).toHaveBeenCalledOnce();
  expect(result.status.textContent).toBe('Copy manually');
  expect(result.fetcher).toHaveBeenCalledOnce();
});

it('shows a publish failure without copying a URL or leaving the control disabled', async () => {
  const result = await clipboardHarness({ clipboard: true, failure: true });
  expect(result.writeText).not.toHaveBeenCalled();
  expect(result.status.textContent).toBe('Publishing failed');
  expect(result.button.disabled).toBe(false);
});
