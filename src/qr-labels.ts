import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { attr, items, type CmsPage } from './cms';

/** Legacy labels override the organization caption, never the QR payload. */
export function qrCaption(lect: Record<string, unknown>, index: number | null, fallback: string): string {
  const label = index === null ? attr(lect, 'qrcode_label') : attr(items(lect, 'plus_one_qrcode')[index] ?? {}, 'label');
  return label.trim() || fallback;
}

/** Content keys change even when two caption edits share the same updated_at second. */
export function qrImageRevision(guest: CmsPage, svg: string): string {
  if (!guest.updated_at && !('qrcode_label' in guest.lect) && !('plus_one_qrcode' in guest.lect)) return '';
  return `?r=${bytesToHex(blake3(new TextEncoder().encode(svg))).slice(0, 24)}`;
}
