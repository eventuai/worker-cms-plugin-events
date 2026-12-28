import { adminView } from '@lionrockjs/worker-cms-plugin';
import { CmsClient, chargeCreditAction, listByEvent } from './cms';
import { isArchived } from './archive';
import { byRef, isUuid } from './page-ref';
import { archivedEventImmutable } from './permissions';

/** Drain selected lists in bounded passes; revalidate the entire selection before writes. */
export async function bulkDeleteGuestLists(request: Request, cms: CmsClient, views: Fetcher, eventId: number, jsonOnly = false): Promise<Response> {
  const form = await request.formData();
  const raw = form.getAll('ids').map(String);
  if (raw.length > 500 || raw.some(id => !/^[1-9]\d*$/.test(id) && !isUuid(id))) return new Response('Select valid guest lists (at most 500).', { status: 400 });
  const backHref = `/admin/plugins/events/events/${eventId}/lists`;
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  if (isArchived(event.lect)) return archivedEventImmutable();
  if (!raw.length) return new Response(null, { status: 302, headers: { Location: backHref } });
  const lists = byRef(await listByEvent(cms, 'mail_list', eventId));
  const selected = new Set<number>();
  for (const ref of raw) {
    const list = lists.get(ref);
    if (!list) return new Response('Guest list not found for this event.', { status: 404 });
    if (list.name.trim().toLowerCase() === 'adhoc') return new Response('Cannot delete the default Adhoc list.', { status: 403 });
    selected.add(list.id);
  }
  const ids = [...selected];
  let completed = 0; let trashed = 0;
  for (const id of ids.slice(0, 5)) {
    try {
      // Two host slices per list, leaving headroom for credits, reads and list deletion.
      const result = await cms.deleteChildrenPass({ pointerKey: 'mail_list', pointerValue: String(id) }, 'guest', 2);
      trashed += result.trashed;
      if (!result.done) break;
      await chargeCreditAction(cms, 'delete_guest_list', 1, { entityType: 'mail_list', entityId: id });
      await cms.remove(id);
      completed++;
    } catch (error) {
      if (!/too many subrequests/i.test(error instanceof Error ? error.message : String(error))) throw error;
      break;
    }
  }
  const remaining = ids.slice(completed);
  if (!remaining.length) return new Response(null, { status: 302, headers: { Location: backHref } });
  return adminView(views, 'Delete guest lists', 'guest-lists-delete-progress', {
    eventName: event.name, completed, trashed, remaining: remaining.map(id => ({ id })),
    auto: completed > 0 || trashed > 0, backHref,
    action: `/admin/plugins/events/events/${eventId}/delete-guest-lists`,
  }, jsonOnly);
}
