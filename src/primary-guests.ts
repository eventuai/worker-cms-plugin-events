import { adminView } from './templates/views';
import { CmsClient, CmsApiError, attr, pointer, listByEvent, type CmsPage } from './cms';
import { isArchived } from './archive';
import { archivedEventImmutable } from './permissions';
import { materializedCompanionLinks } from './plus-guests';

function primaryId(page: CmsPage): string { return String(pointer(page.lect, 'primary_guest') || attr(page.lect, 'primary_guest')).trim(); }
function member(page: CmsPage, listId: number): boolean {
  return page.page_type === 'guest' && pointer(page.lect, 'mail_list') === String(listId) && (!page.page_id || page.page_id === listId);
}
export async function primaryGuestWorkflow(request: Request, cms: CmsClient, views: Fetcher, listId: number, guestId: number, jsonOnly = false): Promise<Response> {
  const list = await cms.get(listId); const guest = await cms.get(guestId);
  if (list.page_type !== 'mail_list' || !member(guest, listId)) return new Response('not found', { status: 404 });
  const eventId = Number(pointer(list.lect, 'event'));
  if (!Number.isSafeInteger(eventId) || eventId <= 0) return new Response('Guest list has no event.', { status: 400 });
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  if (isArchived(event.lect)) return archivedEventImmutable();
  const lists = await listByEvent(cms, 'mail_list', eventId);
  const byId = new Map(lists.map(page => [String(page.id), page]));
  const managed = attr(guest.lect, 'companion_managed') === 'rsvp';
  const backHref = `/admin/pages/${guestId}/edit?return_to=${encodeURIComponent(`/admin/plugins/events/rsvp/${listId}`)}`;
  const action = `/admin/plugins/events/rsvp/${listId}/guests/${guestId}/primary-guest`;
  if (request.method === 'POST') {
    if (managed) return new Response('This companion is managed by its RSVP response.', { status: 409 });
    const form = await request.formData(); const targetId = String(form.get('primary_guest_id') || '').trim();
    const current = primaryId(guest);
    // A stale staff form must not silently replace another operator's selection.
    if (String(form.get('expected_primary_guest') || '').trim() !== current) return new Response('Primary guest changed. Reload before trying again.', { status: 409 });
    if (/^[1-9]\d*$/.test(current) && !managed) {
      const previous = await cms.get(Number(current)).catch(error => { if (error instanceof CmsApiError && error.status === 404) return null; throw error; });
      if (previous && materializedCompanionLinks(previous.lect).some(link => link.guestId === guestId)) return new Response('This companion is managed by its RSVP response.', { status: 409 });
    }
    if (targetId) {
      if (!/^[1-9]\d*$/.test(targetId) || !Number.isSafeInteger(Number(targetId)) || Number(targetId) === guestId) return new Response('Select another main guest.', { status: 400 });
      const target = await cms.get(Number(targetId)); const targetListId = pointer(target.lect, 'mail_list');
      if (!byId.has(targetListId) || !member(target, Number(targetListId))) return new Response('Primary guest must belong to this event.', { status: 400 });
      if (primaryId(target) || attr(target.lect, 'companion_managed') === 'rsvp') return new Response('A companion cannot be a primary guest.', { status: 400 });
      // Avoid chains/cycles when assigning a guest who already has dependants.
      const dependants = await cms.listAll('guest', { pointer: { key: 'event', value: eventId } });
      if (dependants.some(page => primaryId(page) === String(guestId)) || materializedCompanionLinks(guest.lect).length) return new Response('Unlink this guest’s companions before assigning a primary guest.', { status: 409 });
      await cms.update(guestId, { lect: { _pointers: { ...(guest.lect._pointers as Record<string, unknown> || {}), primary_guest: targetId }, primary_guest: targetId, primary_guest_name: target.name, parent: target.name } });
    } else {
      await cms.update(guestId, { lect: { _pointers: { ...(guest.lect._pointers as Record<string, unknown> || {}), primary_guest: '' }, primary_guest: '', primary_guest_name: '', parent: '' } });
    }
    return new Response(null, { status: 302, headers: { Location: backHref } });
  }
  const url = new URL(request.url); const q = (url.searchParams.get('q') || '').trim();
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
  const result = q ? await cms.list('guest', { q, pointer: { key: 'event', value: eventId }, limit: 50, offset }) : { pages: [], total: 0 };
  const candidates = result.pages.filter(page => page.id !== guestId && !primaryId(page) && attr(page.lect, 'companion_managed') !== 'rsvp' && byId.has(pointer(page.lect, 'mail_list')) && member(page, Number(pointer(page.lect, 'mail_list'))));
  const current = primaryId(guest);
  const href = (start: number) => `${action}?${new URLSearchParams({ q, offset: String(start) })}`;
  return adminView(views, 'Primary guest', 'primary-guest', { guestName: guest.name, q, action, backHref, managed,
    currentId: current, currentName: attr(guest.lect, 'primary_guest_name') || current,
    candidates: candidates.map(page => ({ id: page.id, name: page.name, listName: byId.get(pointer(page.lect, 'mail_list'))!.name })),
    previousHref: offset ? href(Math.max(0, offset - 50)) : '', nextHref: offset + result.pages.length < result.total ? href(offset + 50) : '',
  }, jsonOnly);
}
