import { attr, blocks, items, type CmsPage } from './cms';

/** A file named by an EDM's attachments block. Queue messages carry this
 *  reference, not the bytes: a Queue message is limited to 128 KB. */
export interface AttachmentFile {
  filename: string;
  url: string;
}

/** A loaded file, in the shape the Cloudflare Email binding accepts. */
export interface EmailAttachment {
  filename: string;
  type: string;
  disposition: 'attachment';
  content: ArrayBuffer;
}

export type AttachmentCache = Map<string, Promise<EmailAttachment>>;

interface MediaEnv {
  CMS_URL?: string;
  PUBLIC_BASE_URL?: string;
}

const byWeight = (a: Record<string, unknown>, b: Record<string, unknown>): number =>
  (Number(a._weight) || 0) - (Number(b._weight) || 0);

/** Files from every attachments block, in display order. Rows without a file are skipped. */
export function edmAttachments(edm: CmsPage): AttachmentFile[] {
  return blocks(edm.lect)
    .filter((block) => attr(block, '_type') === 'edm-attachments')
    .sort(byWeight)
    .flatMap((block) => items(block, 'attachment').sort(byWeight))
    .flatMap((row) => {
      const url = attr(row, 'file').trim();
      if (!url) return [];
      const extension = /\.[a-z0-9]+$/i;
      const path = url.split(/[?#]/)[0];
      const name = attr(row, 'name').replace(/[\u0000-\u001f\u007f/\\]+/g, ' ').trim() || `attachment-${attr(row, '_weight') || '0'}`;
      return [{ filename: extension.test(name) ? name : `${name}${extension.exec(path)?.[0] ?? ''}`, url }];
    });
}

/** Loads the files. Throws when one is unavailable, so an email never goes out without it. */
export function loadAttachments(env: MediaEnv, files: AttachmentFile[], cache: AttachmentCache = new Map()): Promise<EmailAttachment[]> {
  return Promise.all(files.map((file) => {
    const key = JSON.stringify([env.CMS_URL, file.url, file.filename]);
    let loading = cache.get(key);
    if (!loading) cache.set(key, loading = loadAttachment(env, file));
    return loading;
  }));
}

/** Pre-send check: an error message when a file cannot be loaded, else ''. */
export async function attachmentProblem(env: MediaEnv, edm: CmsPage, cache?: AttachmentCache): Promise<string> {
  try {
    await loadAttachments(env, edmAttachments(edm), cache);
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : 'Unable to load the EDM attachments.';
  }
}

async function loadAttachment(env: MediaEnv, { filename, url }: AttachmentFile): Promise<EmailAttachment> {
  const target = URL.canParse(url, env.CMS_URL) ? new URL(url, env.CMS_URL) : null;
  // Editors type these URLs and this Worker fetches them, so only the CMS's
  // own media origins are allowed.
  const origins = [env.CMS_URL, env.PUBLIC_BASE_URL].flatMap((base) => (base && URL.canParse(base) ? [new URL(base).origin] : []));
  if (!target || !origins.includes(target.origin)) throw new Error(`Attachment “${filename}” must be a file uploaded to the CMS.`);
  const response = await fetch(target.href);
  if (!response.ok) throw new Error(`Attachment “${filename}” could not be loaded (${response.status}).`);
  return {
    filename,
    type: response.headers.get('content-type')?.split(';')[0].trim() || 'application/octet-stream',
    disposition: 'attachment',
    content: await response.arrayBuffer(),
  };
}
