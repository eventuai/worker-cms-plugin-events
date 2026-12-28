import { adminView } from './templates/views';
import { CmsClient, CmsApiError, attr, pointer, listByEvent, type CmsPage } from './cms';
import { isArchived } from './archive';
import { archivedEventImmutable } from './permissions';
import { byRef, nameOf, refersTo } from './page-ref';
import { materializedCompanionLinks } from './plus-guests';

function primaryId(page: CmsPage): string { return String(pointer(page.lect, 'primary_guest') || attr(page.lect, 'primary_guest')).trim(); }
function member(page: CmsPage, list: CmsPage): boolean {
  return page.page_type === 'guest' && refersTo(pointer(page.lect, 'mail_list'), list) && (!page.page_id || page.page_id === list.id);
}
export async function primaryGuestWorkflow(request: Request, cms: CmsClient, views: Fetcher, listId: number, guestId: number, jsonOnly = false): Promise<Response> {
  const list = await cms.get(listId); const guest = await cms.get(guestId);
  if (list.page_type !== 'mail_list' || !member(guest, list)) return new Response('not found', { status: 404 });
  const eventId = await cms.idOf(pointer(list.lect, 'event'));
  if (!eventId) return new Response('Guest list has no event.', { status: 400 });
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  if (isArchived(event.lect)) return archivedEventImmutable();
  const lists = await listByEvent(cms, 'mail_list', eventId);
  const listsByRef = byRef(lists);
  const managed = attr(guest.lect, 'companion_managed') === 'rsvp';
  const backHref = `/admin/pages/${guestId}/edit?return_to=${encodeURIComponent(`/admin/plugins/events/rsvp/${listId}`)}`;
  const action = `/admin/plugins/events/rsvp/${listId}/guests/${guestId}/primary-guest`;
  if (request.method === 'POST') {
    if (managed) return new Response('This companion is managed by its RSVP response.', { status: 409 });
    const form = await request.formData(); const targetRef = String(form.get('primary_guest_id') || '').trim();
    const current = primaryId(guest);
    // A stale staff form must not silently replace another operator's selection.
    if (String(form.get('expected_primary_guest') || '').trim() !== current) return new Response('Primary guest changed. Reload before trying again.', { status: 409 });
    const previousId = await cms.idOf(current);
    if (previousId && !managed) {
      const previous = await cms.get(previousId).catch(error => { if (error instanceof CmsApiError && error.status === 404) return null; throw error; });
      if (previous && materializedCompanionLinks(previous.lect).some(link => refersTo(link.guestId, guest))) return new Response('This companion is managed by its RSVP response.', { status: 409 });
    }
    if (targetRef) {
      const targetId = await cms.idOf(targetRef);
      if (!targetId || !Number.isSafeInteger(targetId) || targetId === guestId) return new Response('Select another main guest.', { status: 400 });
      const target = await cms.get(targetId); const targetList = listsByRef.get(pointer(target.lect, 'mail_list'));
      if (!targetList || !member(target, targetList)) return new Response('Primary guest must belong to this event.', { status: 400 });
      if (primaryId(target) || attr(target.lect, 'companion_managed') === 'rsvp') return new Response('A companion cannot be a primary guest.', { status: 400 });
      // Avoid chains/cycles when assigning a guest who already has dependants.
      const dependants = await cms.listAll('guest', { pointer: { key: 'event', value: eventId } });
      if (dependants.some(page => refersTo(primaryId(page), guest)) || materializedCompanionLinks(guest.lect).length) return new Response('Unlink this guest’s companions before assigning a primary guest.', { status: 409 });
      const targetName = nameOf(target, await cms.takesUuids());
      await cms.update(guestId, { lect: { _pointers: { ...(guest.lect._pointers as Record<string, unknown> || {}), primary_guest: targetName }, primary_guest: targetName, primary_guest_name: target.name, parent: target.name } });
    } else {
      await cms.update(guestId, { lect: { _pointers: { ...(guest.lect._pointers as Record<string, unknown> || {}), primary_guest: '' }, primary_guest: '', primary_guest_name: '', parent: '' } });
    }
    return new Response(null, { status: 302, headers: { Location: backHref } });
  }
  const url = new URL(request.url); const q = (url.searchParams.get('q') || '').trim();
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const result = q ? await cms.list('guest', { q, pointer: { key: 'event', value: eventId }, limit: 50, offset }) : { pages: [], total: 0 };
  const listOf = (page: CmsPage) => listsByRef.get(pointer(page.lect, 'mail_list'));
  const candidates = result.pages.filter(page => page.id !== guestId && !primaryId(page) && attr(page.lect, 'companion_managed') !== 'rsvp' && listOf(page) && member(page, listOf(page)!));
  const current = primaryId(guest);
  const href = (start: number) => `${action}?${new URLSearchParams({ q, offset: String(start) })}`;
  return adminView(views, 'Primary guest', 'primary-guest', { guestName: guest.name, q, action, backHref, managed,
    currentId: current, currentName: attr(guest.lect, 'primary_guest_name') || current,
    candidates: candidates.map(page => ({ id: page.id, name: page.name, listName: listOf(page)!.name })),
    previousHref: offset ? href(Math.max(0, offset - 50)) : '', nextHref: offset + result.pages.length < result.total ? href(offset + 50) : '',
  }, jsonOnly);
}
