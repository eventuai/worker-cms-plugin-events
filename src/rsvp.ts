import { primaryGuestWorkflow } from './primary-guests';
import { readEmailQuality, qualityDelivery, qualityEmail, qualityStatus, type QualityKeyEnv } from './email-quality-records';
import { ImportValidationError, sheetObjects, objectsCsv, type ImportSheet } from './import-upload';
import { GuestImportSource, type GuestImportEnv, type GuestImportFormSource } from './guest-import-source';
import { guestIdentityMatcher, incomingSourceNo, storedSourceNo, validateSourceNumbers } from './guest-import-identity';
import { qrCaption, qrImageRevision } from './qr-labels';
import { primaryEdmEmail, assistantCcEmails } from './contact-email';
import { guestExportNames } from './guest-name';
import {
  CmsClient,
  CmsApiError,
  CMS_BATCH_WEIGHT_ACTION,
  attr,
  blocks,
  chargeCreditAction,
  checkins,
  guestAttendance,
  compareByWeightThenName,
  guestSlug,
  SHOW_PEOPLE,
  isHiddenPerson,
  isHiddenValue,
  items,
  listByEvent,
  localized,
  pageRef,
  pointer,
  type CmsPage,
  type CmsPageInput,
} from './cms';
import { qrSvg, qrTicketSvg } from './qr';
import { byRef, isUuid, nameOf } from './page-ref';
import { materializedCompanionLinks, plusGuestDetails, type PlusGuestDetail } from './plus-guests';
import {
  HIDDEN_RECIPIENTS,
  edmBatchToken,
  emailQuality,
  guestWasSentEdm,
  guestRsvpUrl,
  linkNames,
  previewEdmForGuest,
  publishRsvpContext,
  sendEdmToGuest,
  type EdmEnv,
} from './edm';
import { attachmentProblem, type AttachmentCache } from './edm-attachments';
import { chineseSearchVariants } from './chinese';
import { archivedEventImmutable, forbidden, type EventAdminAccess } from './permissions';
import { adminView } from './templates/views';
import { redirect } from '@lionrockjs/worker-cms-plugin';

const ADMIN_BASE = '/admin/plugins/events';

/** Guest lists display in admin-controlled order (page weight, then name). */
function sortByWeight(pages: CmsPage[]): CmsPage[] {
  return [...pages].sort(compareByWeightThenName);
}
const GUEST_STATUSES = ['to be invited', 'onhold', 'invited', 'confirmed', 'declined', 'unconfirmed'] as const;

type GuestStatus = typeof GUEST_STATUSES[number];

const COLOR_TAGS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;

/**
 * Guests per CMS `/pages/batch` call. The host creates each page through the
 * full versioned CMS pipeline, so this stays well under the CMS's hard max
 * (200) and falls back further if the host reports transient pressure. Each
 * batch call is one subrequest for this Worker, so bigger batches stretch the
 * per-invocation subrequest cap across more guests.
 */
const IMPORT_CREATE_BATCH = 25;

/**
 * Guests one `PATCH /__cms/pages/batch` call updates during import. A batch is
 * one host write, so a large re-import that only fills blank fields finishes in
 * one or two passes instead of one pass per 40 guests.
 */
const IMPORT_UPDATE_BATCH = 25;

/**
 * Host write calls one import/confirm pass may spend before handing back a
 * self-resubmitting progress page. Cloudflare caps subrequests per Worker
 * invocation (50 free / 1000 paid); blowing the cap kills the request with an
 * unhandled "Too many subrequests" (Cloudflare error 1101), which used to
 * force users to retry large imports by hand. Kept under the free-plan cap,
 * leaving headroom for the context/classify reads around the writes.
 */
const IMPORT_PASS_WRITE_BUDGET = 40;

/**
 * Wall-clock time one import/confirm pass may spend before handing back the
 * progress page. A URL-transport host aborts the plugin request after 15s, and
 * against a slow host (a self-hosted CMS behind a tunnel) 40 sequential writes
 * take far longer than that. Kept well under the limit so the pass still has
 * time to finish its last write and render.
 */
const IMPORT_PASS_TIME_BUDGET_MS = 8_000;

/** Maximum pointer values accepted by the generic CMS page search API. */
const CMS_POINTER_VALUES_LIMIT = 500;

/** Rows Liquid renders before the browser appends the rest from embedded JSON. */
const ALL_GUESTS_INITIAL_RENDER = 100;

/**
 * Fetch guests for many lists through the CMS's generic multi-pointer search,
 * then restore the per-list shape the event views and import planner need.
 * This replaces one paginated request chain per guest list with one chain per
 * 500 list ids, while still allowing the CMS client to paginate large results.
 */
export async function guestsByMailList(cms: CmsClient, lists: CmsPage[], q = ''): Promise<Map<string, CmsPage[]>> {
  const grouped = new Map<string, CmsPage[]>();
  const ids = [...new Set(lists.map((list) => String(list.id)))];
  for (const id of ids) grouped.set(id, []);
  const listsByRef = byRef(lists);

  for (let offset = 0; offset < ids.length; offset += CMS_POINTER_VALUES_LIMIT) {
    const values = ids.slice(offset, offset + CMS_POINTER_VALUES_LIMIT);
    const guests = await cms.listAll('guest', { pointer: { key: 'mail_list', values }, q });
    for (const guest of guests) {
      const list = listsByRef.get(pointer(guest.lect, 'mail_list'));
      if (list) grouped.get(String(list.id))!.push(guest);
    }
  }
  return grouped;
}

/** Guest value fields the import compares and can add/update on an existing guest. */
const IMPORT_FIELDS = [
  'source_no', 'no', 'zh_hant_name', 'zh_hans_name', 'first_name', 'last_name', 'display_name', 'bio', 'email', 'phone', 'organization', 'job_title',
  'plus_guests', 'status', 'prefer_language', 'color_tag', 'cc', 'remarks', 'paired_qrcode',
  'prefix', 'nationality', 'wechat', 'picture', 'not_send', 'max_main_checkin', 'total_guests', 'primary_guest',
  'checkin_remark', 'qrcode_remark', 'qrcode_label',
] as const;

const IMPORT_FIELD_LABELS: Record<string, string> = {
  source_no: 'Source No.', no: 'Guest number', zh_hant_name: 'Traditional Chinese name', zh_hans_name: 'Simplified Chinese name', first_name: 'First name', display_name: 'Display name', bio: 'Bio', last_name: 'Last name', email: 'Email', phone: 'Phone', organization: 'Organisation',
  job_title: 'Job title', plus_guests: 'Plus guests', status: 'Status',
  prefer_language: 'Language', color_tag: 'Color tag', cc: 'CC', remarks: 'Remarks', paired_qrcode: 'Paired badge QR code',
  prefix: 'Prefix', nationality: 'Nationality', wechat: 'WeChat', picture: 'Picture', not_send: 'Pause email sends',
  max_main_checkin: 'Max main check-ins', total_guests: 'Total guests', primary_guest: 'Primary guest',
  checkin_remark: 'Check-in remark', qrcode_remark: 'QR code remark', qrcode_label: 'QR code label',
};

interface GuestListContext {
  list: CmsPage;
  event: CmsPage | null;
  eventId: number | null;
}

function eventIsArchived(event: CmsPage | null | undefined): boolean {
  return attr(event?.lect ?? {}, 'archived').trim().toLowerCase() === 'yes';
}

interface EditViewContext {
  mode: string;
  action: string;
  backHref?: string;
  language?: string;
  pageType: string;
  page: {
    id: number;
    name: string;
    slug?: string;
    weight?: number;
    pageType?: string;
    page_id?: number | null;
    pageId?: number | null;
    lect: string | Record<string, unknown>;
  };
}

interface AdminCustomField {
  key: string;
  legacyKey: string;
  name: string;
  inputName: string;
  id: string;
  label: string;
  type: string;
  templateName: string;
  placeholder: string;
  blankOption: boolean;
  blankLabel: string;
  required: boolean;
  value: string;
  defaultValue: string;
  options: Array<{ value: string; label: string; selected: boolean }>;
  checked: boolean;
  blockTitle: string;
  source: string;
}

interface GuestFormField {
  name: string;
  inputName: string;
  id: string;
  label: string;
  labelKey?: string;
  type: string;
  templateName: string;
  value: string;
  placeholder: string;
  placeholderKey?: string;
  blankOption: boolean;
  blankLabel: string;
  blankLabelKey?: string;
  required: boolean;
  options: Array<{ value: string; label: string; labelKey?: string; selected: boolean }>;
  checked: boolean;
  defaultValue: string;
  span: string;
}

interface ActivityItem {
  kind: string;
  label: string;
  labelKey: string;
  status: string;
  date: string;
  message: string;
  responseEdmId?: string;
  responseName?: string;
  responseFields?: Array<{ label: string; value: string }>;
  hasResponseFields?: boolean;
}

interface ResponseCustomSection {
  edmId: string;
  name: string;
  previewHref: string;
  hasFields: boolean;
  responseRef: string;
  submittedAt: string;
  fields: Array<{ label: string; value: string }>;
  /**
   * The eDM this section's refill checkbox re-opens — the eDM id, or `latest`
   * for a response submitted without one. Refill is per eDM, so only the newest
   * submission of each eDM carries the control (`showRefill`).
   */
  refillScope: string;
  showRefill: boolean;
  refillOpen: boolean;
  /** Repeater row this eDM's checkbox posts, e.g. `.refill[0]@edm`. */
  refillField: string;
  /** What the checkbox stores: the eDM's uuid or id, or a scope without an eDM. */
  refillValue: string;
}

/** Refill scope for a response that carries no eDM id. */
const DEFAULT_REFILL_SCOPE = 'latest';

/** Submissions read back per guest editor render — one row per public submit. */
const RESPONSE_HISTORY_LIMIT = 50;

/** Signing context for per-guest check-in QR codes. */
export interface QrOptions {
  secret?: string;
  publicBase?: string;
  /** Tenant ref appended (`?t=`) to minted check-in URLs so the shared
   *  check-in Worker verifies against the right tenant's key. */
  tenantRef?: string;
}

interface GuestQrTicket {
  context: GuestListContext;
  guest: CmsPage;
  values: Record<string, string>;
  payload: string;
  svg: string;
}

export interface RsvpEnv extends EdmEnv, QualityKeyEnv, GuestImportEnv {
  /** Browser Run binding used only for downloadable QR ticket PNGs. */
  BROWSER?: BrowserRun;
}

/** `?t=<ref>` suffix for minted public URLs (empty when single-tenant legacy). */
function tenantSuffix(qr: QrOptions): string {
  return qr.tenantRef ? `?t=${qr.tenantRef}` : '';
}

export async function handleRsvpAdmin(
  request: Request,
  cms: CmsClient,
  views: Fetcher,
  env: RsvpEnv,
  segments: string[],
  url: URL,
  qr: QrOptions = {},
  jsonOnly = false,
  access?: EventAdminAccess,
): Promise<Response> {
  const canEdit = access?.canEdit ?? true;
  const canDelete = access?.canDelete ?? true;
  const canRevealPii = access?.canRevealPii ?? false;
  const canImportExport = (access?.canImportExport ?? true) && canRevealPii;
  const canCheckIn = access?.canCheckIn ?? true;
  const canManageEmail = access?.canManageEmail ?? true;
  if (!segments.length) return rsvpIndex(cms, views, url, jsonOnly, access);

  if (segments[0] === 'new') {
    if (!canEdit) return forbidden();
    if (request.method === 'POST') return createGuestList(request, cms);
    return guestListForm(cms, views, url, jsonOnly);
  }

  const listId = await cms.idOf(segments[0]);
  if (!listId) return new Response('not found', { status: 404 });

  // Legacy event screens linked guest actions directly to an event id. Keep
  // those links working by routing them through that event's Adhoc list.
  const target = await cms.get(listId);
  if (target.page_type === 'event') {
    if (eventIsArchived(target)) return archivedEventImmutable();
    const adhocList = await ensureAdhocGuestList(cms, target.id, target);
    if (segments[1] === 'guests' && segments[2] === 'new' && request.method === 'POST') {
      if (!canCheckIn) return forbidden();
      return createGuest(request, cms, adhocList.id);
    }
    const rest = segments.slice(1).join('/');
    return redirect(`${ADMIN_BASE}/rsvp/${adhocList.id}${rest ? `/${rest}` : ''}`);
  }

  const archivedWorkflow = request.method === 'POST' || (
    segments[1] === 'contacts'
    || segments[1] === 'dedupe'
    || segments[1] === 'import'
    || (segments[1] === 'guests' && segments[2] === 'new')
  );
  if (archivedWorkflow) {
    const targetEventId = await cms.idOf(pointer(target.lect, 'event'));
    const targetEvent = targetEventId ? await cms.get(targetEventId).catch(() => null) : null;
    if (targetEvent?.page_type === 'event' && eventIsArchived(targetEvent)) return archivedEventImmutable();
  }

  if (segments[1] === 'delete' && request.method === 'POST') {
    if (!canDelete) return forbidden();
    return deleteGuestList(cms, listId);
  }
  if (segments[1] === 'edm') {
    if (!canManageEmail) return forbidden();
    if (request.method === 'POST') return setListEdm(request, cms, listId);
    return redirect(`${ADMIN_BASE}/rsvp/${listId}`);
  }
  if (segments[1] === 'send-edm' && request.method === 'POST') {
    if (!canManageEmail) return forbidden();
    return autoSendEdm(request, cms, views, env, listId);
  }
  if (segments[1] === 'update-from-contacts' && request.method === 'POST') {
    if (!canEdit || !canRevealPii) return forbidden();
    return updateAllGuestsFromContacts(cms, listId);
  }
  if (segments[1] === 'contacts') {
    if (!canEdit) return forbidden();
    if (segments[2] === 'add' && request.method === 'POST') {
      if (!canRevealPii) return forbidden();
      return addContactsToList(request, cms, listId);
    }
    if (segments[2] === 'remove' && request.method === 'POST') return removeContactsFromList(request, cms, listId);
    return listContactsBrowser(cms, views, listId, url, jsonOnly, canRevealPii);
  }
  if (segments[1] === 'export') {
    if (!canImportExport) return forbidden();
    return exportGuests(cms, listId);
  }
  if (segments[1] === 'dedupe') {
    if (!canDelete || !canRevealPii) return forbidden();
    if (request.method === 'POST') return applyGuestDedupe(cms, listId);
    return previewGuestDedupe(cms, views, listId, jsonOnly);
  }
  if (segments[1] === 'import') {
    if (!canImportExport) return forbidden();
    const source = new GuestImportSource(env, request, `rsvp/${listId}`);
    if (segments[2] === 'confirm' && request.method === 'POST') return confirmImportGuests(request, cms, views, listId, source, jsonOnly);
    if (request.method === 'POST') return previewImportGuests(request, cms, views, listId, source, jsonOnly);
    return guestImport(cms, views, listId, jsonOnly);
  }

  if (segments[1] === 'guests' && segments[2] === 'new') {
    if (!canEdit) return forbidden();
    if (request.method === 'POST') return createGuest(request, cms, listId);
    return guestForm(cms, views, listId, undefined, jsonOnly);
  }

  if (segments[1] === 'guests') {
    const guestId = await cms.idOf(segments[2]);
    if (!guestId) return new Response('not found', { status: 404 });
    if (segments[3] === 'primary-guest') {
      if (!canEdit) return forbidden();
      return primaryGuestWorkflow(request, cms, views, listId, guestId, jsonOnly);
    }
    if (segments[3] === 'delete' && request.method === 'POST') {
      if (!canDelete) return forbidden();
      return deleteGuest(cms, listId, guestId);
    }
    if (segments[3] === 'status' && request.method === 'POST') {
      if (!canEdit) return forbidden();
      return updateGuestStatus(request, cms, listId, guestId);
    }
    if (segments[3] === 'color' && request.method === 'POST') {
      if (!canEdit) return forbidden();
      return updateGuestColor(request, cms, listId, guestId);
    }
    if (segments[3] === 'checkin' && request.method === 'POST') {
      if (!canCheckIn) return forbidden();
      return checkInGuest(request, cms, listId, guestId);
    }
    if (segments[3] === 'pair-qrcode' && request.method === 'POST') {
      if (!canCheckIn) return forbidden();
      return pairGuestQrCode(request, cms, listId, guestId);
    }
    if (segments[3] === 'move' && request.method === 'POST') {
      if (!canEdit) return forbidden();
      return moveGuest(request, cms, listId, guestId);
    }
    if (segments[3] === 'update-from-contact' && request.method === 'POST') {
      if (!canEdit || !canRevealPii) return forbidden();
      return updateGuestFromContact(cms, listId, guestId);
    }
    if (segments[3] === 'rsvp-link' && request.method === 'POST') {
      if (!canManageEmail || !canRevealPii) return forbidden();
      return copyGuestRsvpLink(request, cms, views, env, listId, guestId);
    }
    if (segments[3] === 'send' && request.method === 'POST') {
      if (!canManageEmail || !canRevealPii) return forbidden();
      return sendGuestEdm(request, cms, views, env, listId, guestId);
    }
    if (segments[3] === 'preview' && (request.method === 'GET' || request.method === 'POST')) {
      if (!canManageEmail || !canRevealPii) return forbidden();
      return previewGuestEdm(cms, views, env, listId, guestId, request.method === 'POST', pageRef(url.searchParams.get('edm')));
    }
    if (segments[3] === 'qrcode') {
      if (!canCheckIn) return forbidden();
      return guestQr(cms, views, listId, guestId, qr, jsonOnly, access);
    }
    if (segments[3] === 'qrcode-plus' && /^\d+\.png$/.test(segments[4] ?? '')) {
      if (!canCheckIn) return forbidden();
      return plusGuestQrPng(cms, env, listId, guestId, Number.parseInt(segments[4], 10));
    }
    if (segments[3] === 'qrcode.png') {
      if (!canCheckIn) return forbidden();
      return guestQrPng(cms, env, listId, guestId);
    }
    return new Response('not found', { status: 404 });
  }

  if (segments[1] === 'reorder-guests' && request.method === 'POST') {
    if (!canEdit) return forbidden();
    return reorderGuests(request, cms, listId);
  }

  return guestList(cms, env, views, listId, url, jsonOnly, access);
}

/**
 * Plugin-rendered CMS page editor for guest pages. The CMS opens `/__plugin/edit`
 * for page types in manifest.editViews; for guests we render the same event-aware
 * form the RSVP admin route uses, using native CMS field names so the host page
 * save handler can own the write path.
 */
export async function handleGuestEditView(
  request: Request,
  cms: CmsClient,
  views: Fetcher,
  refreshGuest?: (guestId: number) => Promise<CmsPage | undefined>,
): Promise<Response> {
  const ctx = (await request.json().catch(() => null)) as EditViewContext | null;
  if (!ctx || ctx.pageType !== 'guest') return new Response('not found', { status: 404 });

  let currentGuest: CmsPage | undefined;
  let lect = parseLect(ctx.page.lect);
  let listId = await cms.idOf(pointer(lect, 'mail_list')) ?? pageId(ctx.page.page_id) ?? pageId(ctx.page.pageId);
  if (!listId) return new Response('not found', { status: 404 });

  let context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });

  // Archived editors are strictly read-only, including submission ingestion.
  // Active guests pull the latest public RSVP before the form view model is
  // built, then use that fresh row instead of the host's pre-plugin snapshot.
  if (!eventIsArchived(context.event) && refreshGuest) {
    const refreshed = await refreshGuest(ctx.page.id);
    if (refreshed?.page_type === 'guest' && refreshed.id === ctx.page.id) {
      currentGuest = refreshed;
      lect = parseLect(refreshed.lect);
      const refreshedListId = await cms.idOf(pointer(lect, 'mail_list')) ?? pageId(refreshed.page_id) ?? listId;
      if (refreshedListId !== listId) {
        listId = refreshedListId;
        context = await guestListContext(cms, listId);
        if (!context) return new Response('not found', { status: 404 });
      }
    }
  }

  const guest: CmsPage = currentGuest ? {
    ...currentGuest,
    page_id: listId,
    lect: {
      ...lect,
      _pointers: { ...(lect._pointers as Record<string, unknown> ?? {}), mail_list: String(listId) },
    },
  } : {
    id: ctx.page.id,
    uuid: '',
    page_type: 'guest',
    name: ctx.page.name,
    slug: ctx.page.slug ?? '',
    weight: 0,
    start: null,
    end: null,
    timezone: null,
    page_id: listId,
    created_at: '',
    updated_at: '',
    lect: {
      ...lect,
      _pointers: { ...(lect._pointers as Record<string, unknown> ?? {}), mail_list: String(listId) },
    },
  };

  return guestFormView(cms, views, context, listId, guest, {
    title: `Edit ${guestValues(guest).name || 'guest'}`,
    action: ctx.action,
    backHref: ctx.backHref || `${ADMIN_BASE}/rsvp/${listId}`,
    returnTo: ctx.backHref || `${ADMIN_BASE}/rsvp/${listId}`,
    nativePageAction: true,
    slug: guest.slug || ctx.page.slug || '',
    weight: guest.weight ?? ctx.page.weight ?? 0,
    language: ctx.language || 'mis',
  });
}

/** Event dashboard route: lists that event's guest lists instead of a flat guest table. */
export async function eventGuestLists(cms: CmsClient, views: Fetcher, eventId: number, jsonOnly = false, access?: EventAdminAccess): Promise<Response> {
  const canEdit = access?.canEdit ?? true;
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  const archived = eventIsArchived(event);
  const pages = await listByEvent(cms, 'mail_list', eventId);
  if (!archived && !pages.some(isAdhocList)) pages.push(await createAdhocGuestList(cms, eventId));
  return adminView(views, `Guest lists — ${event.name}`, 'guest-lists', {
    title: `Guest lists — ${event.name}`,
    subtitle: archived
      ? 'Guest lists are read-only while this event is archived.'
      : 'Drag a list to reorder it; the order is shared across the event.',
    backHref: `${ADMIN_BASE}/events/${eventId}`,
    archived,
    newHref: canEdit && !archived ? `${ADMIN_BASE}/rsvp/new?event_id=${eventId}` : '',
    reorderAction: canEdit && !archived ? CMS_BATCH_WEIGHT_ACTION : '',
    reorderEventId: eventId,
    bulkDeleteAction: (access?.canDelete ?? true) && !archived ? `${ADMIN_BASE}/events/${eventId}/delete-guest-lists` : '',
    lists: sortByWeight(pages).map((list) => ({ ...guestListRow(list, event, access), id: list.id })),
  }, jsonOnly);
}

export function isAdhocList(list: CmsPage): boolean {
  return list.name.trim().toLowerCase() === 'adhoc';
}

async function createAdhocGuestList(cms: CmsClient, eventId: number): Promise<CmsPage> {
  return cms.create({
    page_type: 'mail_list',
    name: 'Adhoc',
    lect: { _type: 'mail_list', name: { en: 'Adhoc' }, _pointers: { event: await cms.refOf(eventId) } },
  });
}

/** Ensures the event's Adhoc list exists, creating it if needed. */
export async function ensureAdhocGuestList(
  cms: CmsClient,
  eventId: number,
  knownEvent?: CmsPage,
  knownLists?: CmsPage[],
): Promise<CmsPage> {
  const event = knownEvent ?? await cms.get(eventId);
  if (event.page_type !== 'event') throw new Error('Event not found');
  if (eventIsArchived(event)) throw new Error('Archived events are read-only. Restore the event before making changes.');
  // Dashboard callers have already fetched this collection. Reuse it so the
  // missing-Adhoc path does not immediately issue an identical GET /pages.
  const pages = knownLists ?? await listByEvent(cms, 'mail_list', eventId);
  return pages.find(isAdhocList) ?? createAdhocGuestList(cms, eventId);
}

async function rsvpIndex(cms: CmsClient, views: Fetcher, url: URL, jsonOnly = false, access?: EventAdminAccess): Promise<Response> {
  const eventFilter = await cms.idOf(url.searchParams.get('event'));
  if (eventFilter) return eventGuestLists(cms, views, eventFilter, jsonOnly, access);
  const canEdit = access?.canEdit ?? true;

  const [{ pages: events }, { pages: lists }] = await Promise.all([
    cms.list('event', { limit: 500 }),
    cms.list('mail_list', { limit: 500 }),
  ]);
  const eventsByRef = byRef(events);

  return adminView(views, 'RSVP guest lists', 'guest-lists', {
    title: 'RSVP guest lists',
    subtitle: 'Each list has its own guests, import/export tools and RSVP delivery state.',
    newHref: canEdit ? `${ADMIN_BASE}/rsvp/new` : '',
    lists: lists.map((list) => guestListRow(list, eventsByRef.get(pointer(list.lect, 'event')), access)),
  }, jsonOnly);
}

async function guestListForm(cms: CmsClient, views: Fetcher, url: URL, jsonOnly = false): Promise<Response> {
  const { pages: allEvents } = await cms.list('event', { limit: 500 });
  const pages = allEvents.filter((event) => !eventIsArchived(event));
  const selectedEventId = await cms.idOf(url.searchParams.get('event_id'));
  const listedEvent = selectedEventId ? allEvents.find((event) => event.id === selectedEventId) : undefined;
  const fetchedEvent = selectedEventId && !listedEvent
    ? await cms.get(selectedEventId).catch(() => null)
    : null;
  const selectedEvent = listedEvent ?? (fetchedEvent?.page_type === 'event' ? fetchedEvent : null);
  if (eventIsArchived(selectedEvent)) return archivedEventImmutable();
  const title = selectedEvent ? `New guest list — ${selectedEvent.name}` : 'New guest list';
  return adminView(views, title, 'guest-list-form', {
    title,
    action: selectedEventId ? `${ADMIN_BASE}/rsvp/new?event_id=${selectedEventId}` : `${ADMIN_BASE}/rsvp/new`,
    backHref: selectedEventId ? `${ADMIN_BASE}/events/${selectedEventId}` : `${ADMIN_BASE}/rsvp`,
    selectedEventId,
    selectedEventName: selectedEvent?.name ?? '',
    events: selectedEvent ? [] : pages.map((event) => ({ id: event.id, name: event.name, selected: false })),
  }, jsonOnly);
}

async function createGuestList(request: Request, cms: CmsClient): Promise<Response> {
  const form = await request.formData();
  const url = new URL(request.url);
  const eventId = await cms.idOf(form.get('event_id')) ?? await cms.idOf(url.searchParams.get('event_id'));
  const name = formText(form, 'name');
  if (!eventId || !name) {
    return redirect(eventId ? `${ADMIN_BASE}/rsvp/new?event_id=${eventId}` : `${ADMIN_BASE}/rsvp/new`);
  }

  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  if (eventIsArchived(event)) return archivedEventImmutable();

  // Grouped to its event by the `event` pointer (not parent page).
  const list = await cms.create({
    page_type: 'mail_list',
    name,
    lect: {
      _type: 'mail_list',
      name: { en: name },
      _pointers: { event: await cms.refOf(eventId) },
      allow_checkin: 'yes',
    },
  });
  return redirect(`${ADMIN_BASE}/rsvp/${list.id}`);
}

async function guestList(cms: CmsClient, env: QualityKeyEnv, views: Fetcher, listId: number, url: URL, jsonOnly = false, access?: EventAdminAccess): Promise<Response> {
  const canEdit = access?.canEdit ?? true;
  const canDelete = access?.canDelete ?? true;
  const canRevealPii = access?.canRevealPii ?? false;
  const canImportExport = (access?.canImportExport ?? true) && canRevealPii;
  const canManageEmail = access?.canManageEmail ?? true;
  const context = await guestListContext(cms, listId, true);
  if (!context) return new Response('not found', { status: 404 });
  const archived = eventIsArchived(context.event);
  const mutable = !archived;

  const q = url.searchParams.get('q')?.trim() ?? '';
  const selectedStatus = normalizeStatus(url.searchParams.get('status'));
  const selectedColor = normalizeColor(url.searchParams.get('color'));
  const pages = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId }, q: canRevealPii ? q : undefined });
  const visibleGuests = !canRevealPii && q ? pages.filter(guest => matchesGuestName(guest, q)) : pages;
  const filteredGuests = filterGuests(visibleGuests, '', selectedStatus ?? undefined, selectedColor);
  const noFilter = !q && !selectedStatus && !selectedColor;
  const guests = noFilter ? sortByWeight(filteredGuests) : filteredGuests;

  // EDMs of this list's event populate the "select EDM" dropdown; the list's own
  // `*edm` pointer is the current selection. When set, the send/preview controls
  // and the auto-send buttons appear.
  const selectedEdmId = await cms.idOf(pointer(context.list.lect, 'edm'));
  const eventEdms = context.eventId
    ? await listByEvent(cms, 'edm', context.eventId)
    : [];
  const selectedEdm = eventEdms.find((edm) => edm.id === selectedEdmId)
    ?? (selectedEdmId ? await cms.get(selectedEdmId).catch(() => null) : null);
  const hasEdm = !!selectedEdm && selectedEdm.page_type === 'edm';
  const customFields = adminCustomFieldsForGuest(context.event, context.list);
  const selectedCustomFieldParam = url.searchParams.get('cf')?.trim() ?? '';
  const selectedCustomField = customFields.find((field) => field.key === selectedCustomFieldParam || field.legacyKey === selectedCustomFieldParam) ?? null;

  const qualityRecords = canRevealPii ? await readEmailQuality(cms, env, guests.map(guest => attr(guest.lect, 'email'))) : new Map<string, CmsPage>();
  return adminView(views, `${context.list.name} — RSVP`, 'guest-list', {
    eventName: context.event?.name ?? 'Event',
    eventHref: context.event ? `${ADMIN_BASE}/events/${context.event.id}` : `${ADMIN_BASE}/rsvp`,
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    listsHref: context.event ? `${ADMIN_BASE}/events/${context.event.id}` : `${ADMIN_BASE}/rsvp`,
    archived,
    canEdit: canEdit && mutable,
    canDelete: canDelete && mutable,
    canImportExport,
    canManageEmail: canManageEmail && mutable,
    newGuestHref: canEdit && mutable ? `${ADMIN_BASE}/rsvp/${listId}/guests/new` : '',
    editHref: canEdit && mutable ? `/admin/pages/${listId}/edit?return_to=${encodeURIComponent(`${ADMIN_BASE}/rsvp/${listId}`)}` : '',
    importHref: canImportExport && mutable ? `${ADMIN_BASE}/rsvp/${listId}/import` : '',
    exportHref: canImportExport ? `${ADMIN_BASE}/rsvp/${listId}/export` : '',
    dedupeHref: canDelete && mutable && canRevealPii ? `${ADMIN_BASE}/rsvp/${listId}/dedupe` : '',
    contactsHref: canEdit && mutable ? `${ADMIN_BASE}/rsvp/${listId}/contacts` : '',
    isPublished: context.list.isPublished === true,
    publishAction: canEdit && mutable ? `/admin/pages/${listId}/publish` : '',
    unpublishAction: canEdit && mutable ? `/admin/pages/${listId}/unpublish` : '',
    updateFromContactsAction: canEdit && mutable && canRevealPii ? `${ADMIN_BASE}/rsvp/${listId}/update-from-contacts` : '',
    deleteAction: canDelete && mutable && !isAdhocList(context.list) ? `${ADMIN_BASE}/rsvp/${listId}/delete` : '',
    flash: url.searchParams.get('flash') ?? '',
    // EDM controls.
    setEdmAction: canManageEmail && mutable ? `${ADMIN_BASE}/rsvp/${listId}/edm` : '',
    edmOptions: canManageEmail && mutable ? eventEdms.map((edm) => ({ id: edm.id, name: edm.name, selected: edm.id === selectedEdmId })) : [],
    hasEdmOptions: canManageEmail && mutable && eventEdms.length > 0,
    hasEdm: canManageEmail && mutable && hasEdm,
    edmName: hasEdm ? selectedEdm!.name : '',
    edmEditHref: hasEdm ? `/admin/pages/${selectedEdm!.id}/edit?return_to=${encodeURIComponent(`${ADMIN_BASE}/rsvp/${listId}`)}` : '',
    autoSendGoodAction: canManageEmail && mutable ? `${ADMIN_BASE}/rsvp/${listId}/send-edm?quality=good&batch_id=${crypto.randomUUID()}` : '',
    autoSendRiskyAction: canManageEmail && mutable ? `${ADMIN_BASE}/rsvp/${listId}/send-edm?quality=risky&batch_id=${crypto.randomUUID()}` : '',
    reorderAction: canEdit && mutable && noFilter ? CMS_BATCH_WEIGHT_ACTION : '',
    q,
    selectedStatus: selectedStatus ?? '',
    selectedColor,
    colorOptions: colorTagOptions(selectedColor),
    statuses: GUEST_STATUSES,
    customFieldOptions: customFields.map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      selected: selectedCustomField?.key === field.key,
    })),
    hasCustomFields: customFields.length > 0,
    selectedCustomFieldKey: selectedCustomField?.key ?? '',
    total: noFilter ? pages.length : filteredGuests.length,
    guests: guests.map((guest) => guestRow(guest, listId, canManageEmail && mutable && hasEdm ? selectedEdm : null, selectedCustomField, '', q, access, archived, qualityRecords.get(qualityEmail(attr(guest.lect, 'email'))))),
  }, jsonOnly);
}

async function guestForm(cms: CmsClient, views: Fetcher, listId: number, guestId?: number, jsonOnly = false): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  if (!guestId && eventIsArchived(context.event)) return archivedEventImmutable();

  const guest = guestId ? await cms.get(guestId) : undefined;
  if (guest && (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId)))) return new Response('not found', { status: 404 });
  return guestFormView(cms, views, context, listId, guest, { jsonOnly });
}

async function guestFormView(
  cms: CmsClient,
  views: Fetcher,
  context: GuestListContext,
  listId: number,
  guest?: CmsPage,
  options: {
    title?: string;
    action?: string;
    backHref?: string;
    returnTo?: string;
    nativePageAction?: boolean;
    slug?: string;
    weight?: number;
    language?: string;
    jsonOnly?: boolean;
  } = {},
): Promise<Response> {
  const values = guest ? guestValues(guest) : emptyGuestValues();
  const inlineQrTicket = guest ? await buildGuestQrTicket(cms, context, guest, listId) : null;
  const uuids = await cms.takesUuids();
  const readOnly = eventIsArchived(context.event);
  const action = readOnly ? '' : options.action ?? (guest
    ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}`
    : `${ADMIN_BASE}/rsvp/${listId}/guests/new`);

  // Sibling lists of the same event a guest can be moved into (edit only).
  let moveLists: Array<{ id: number; name: string }> = [];
  if (guest && context.eventId && !readOnly) {
    const pages = await listByEvent(cms, 'mail_list', context.eventId);
    moveLists = pages.filter((list) => list.id !== listId).map((list) => ({ id: list.id, name: list.name }));
  }

  const responsePages = guest ? await guestResponsePages(cms, guest) : [];
  const responsePlaceholders = guest ? latestResponsePlaceholders(guest, responsePages) : new Map<string, string>();
  const adminCustomFields = adminCustomFieldsForGuest(context.event, context.list, guest, responsePlaceholders);
  const guestEdmPages = guest ? await guestEdms(cms, guest, responsePages) : new Map<string, CmsPage>();
  const responseHistorySections = guest ? guestResponseSections(guest, responsePages, guestEdmPages, listId) : [];
  const responseCustomSections = withRefillControls(
    latestResponseSectionsByTitle(responseHistorySections),
    guest ? openRefillScopes(guest.lect, guestEdmPages) : new Set<string>(),
    (scope) => { const edm = guestEdmPages.get(scope); return edm ? nameOf(edm, uuids) : scope; },
  );
  const activity = guest ? guestActivity(guest, guestEdmPages, responseHistorySections) : [];
  const plusGuests = guest ? plusGuestDetails(guest.lect).map(detail => ({ ...detail, qrLabel: attr(items(guest.lect, 'plus_one_qrcode')[detail.index] ?? {}, 'label') })) : [];
  const linkedCompanions = guest ? materializedCompanionLinks(guest.lect).map((companion) => ({
    ...companion,
    editHref: guestEditHref(companion.guestId, listId, guestEditHref(guest.id, listId)),
    qrHref: `${ADMIN_BASE}/rsvp/${listId}/guests/${companion.guestId}/qrcode`,
  })) : [];
  const companionPrimary = pageRef(values.primary_guest);
  const companionAnswers = guest && Array.isArray(guest.lect.companion_answers)
    ? guest.lect.companion_answers.filter((answer): answer is Record<string, unknown> => Boolean(answer) && typeof answer === 'object' && !Array.isArray(answer)).map((answer) => ({
      label: String(answer.label ?? ''),
      value: String(answer.value ?? ''),
    })).filter((answer) => answer.label && answer.value)
    : [];

  return adminView(views, guest ? `Edit ${values.name}` : 'New guest', 'guest-form', {
    title: options.title ?? (guest ? 'Edit guest' : 'New guest'),
    titleKey: guest ? 'events.views.guest_form.edit_guest' : 'events.views.guest_form.new_guest',
    readOnly,
    existingGuest: Boolean(guest),
    eventName: context.event?.name ?? 'Event',
    listName: context.list.name,
    listHref: options.backHref ?? `${ADMIN_BASE}/rsvp/${listId}`,
    action,
    returnTo: options.returnTo ?? '',
    nativePageAction: options.nativePageAction ?? false,
    slug: options.slug ?? guest?.slug ?? '',
    weight: options.weight ?? guest?.weight ?? 0,
    pageId: listId,
    pointers: guestHome(uuids, context.list, context.event).pointers,
    language: options.language ?? 'mis',
    guest: values,
    detailFields: guestDetailFields(values, options.language ?? 'mis'),
    contactFields: guestContactFields(values),
    rsvpFields: guestRsvpFields(values),
    plusGuests,
    hasPlusGuests: plusGuests.length > 0,
    linkedCompanions,
    hasLinkedCompanions: linkedCompanions.length > 0,
    companionOf: companionPrimary ? {
      id: companionPrimary,
      name: attr(guest?.lect ?? {}, 'primary_guest_name') || `Guest ${values.primary_guest}`,
      editHref: guest ? guestEditHref(companionPrimary, listId, guestEditHref(guest.id, listId)) : '',
    } : null,
    primaryGuestHref: guest && !readOnly ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/primary-guest` : '',
    companionAnswers,
    hasCompanionAnswers: companionAnswers.length > 0,
    noteFields: guestNoteFields(values),
    ticketFields: guestTicketFields(values),
    adminCustomFields,
    hasAdminCustomFields: adminCustomFields.length > 0,
    responseCustomSections,
    hasResponseCustomSections: responseCustomSections.length > 0,
    activity,
    hasActivity: activity.length > 0,
    deleteAction: guest && !readOnly ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/delete` : '',
    qrHref: guest ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/qrcode` : '',
    guestQrPayload: inlineQrTicket?.payload ?? '',
    guestQrSvg: inlineQrTicket?.svg ?? '',
    guestQrPngSrc: guest
      ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/qrcode.png${qrImageRevision(guest, inlineQrTicket!.svg)}`
      : '',
    updateFromContactAction: guest && !readOnly && guestContactId(guest)
      ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/update-from-contact`
      : '',
    moveAction: guest && !readOnly ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/move` : '',
    moveLists,
  }, options.jsonOnly ?? false);
}

async function createGuest(request: Request, cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const input = guestInput(form, guestHome(await cms.takesUuids(), context.list, context.event));
  if (!input.name) return redirect(`${ADMIN_BASE}/rsvp/${listId}/guests/new`);

  applyAdminCustomResponse(input.lect, form, adminCustomFieldsForGuest(context.event, context.list));
  await cms.create({ page_type: 'guest', page_id: listId, name: input.name, slug: input.slug, lect: input.lect });
  return redirect(safeAdminReturn(formText(form, 'return_to')) || `${ADMIN_BASE}/rsvp/${listId}`);
}

async function deleteGuest(cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  await chargeCreditAction(cms, 'delete_guest', 1, { entityType: 'guest', entityId: guestId });
  await cms.remove(guestId);
  return redirect(`${ADMIN_BASE}/rsvp/${listId}`);
}

async function deleteGuestList(cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  if (isAdhocList(context.list)) return new Response('cannot delete the default Adhoc list', { status: 403 });

  // Count for the audit note without reading any rows (total rides along).
  const { total } = await cms.list('guest', { pointer: { key: 'mail_list', value: listId }, limit: 1 });
  await chargeCreditAction(cms, 'delete_guest_list', 1, {
    entityType: 'mail_list',
    entityId: listId,
    note: `${total} guests`,
  });

  // Trash guests BEFORE the list. The schema has ON DELETE CASCADE on page_id,
  // so removing the list row would instantly wipe all guest rows — nothing left
  // to copy into trash_pages. Trashing guests first removes them from draft_pages
  // cleanly, then trashing the list has no children left to cascade-delete.
  //
  // Server-side children delete (same path the event delete uses): the host
  // trashes bounded slices per call with no per-page unpublish fanout, so a
  // thousands-strong list tears down in a few cheap calls — the old per-100
  // batchRemove made the host unpublish each guest and hung on big lists.
  await cms.deleteChildren({ pointerKey: 'mail_list', pointerValue: String(listId) }, 'guest');
  await cms.remove(listId);

  return redirect(context.event ? `${ADMIN_BASE}/rsvp?event=${context.event.id}` : `${ADMIN_BASE}/rsvp`);
}

// ── EDM linking + sending from the guest list ─────────────────────────────────

function lectPointers(page: CmsPage): Record<string, unknown> {
  const value = page.lect._pointers;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/** Resolves the EDM a guest list is linked to (its `*edm` pointer), if reachable. */
async function resolveListEdm(cms: CmsClient, list: CmsPage): Promise<CmsPage | null> {
  const edmId = await cms.idOf(pointer(list.lect, 'edm'));
  if (!edmId) return null;
  try {
    const edm = await cms.get(edmId);
    return edm.page_type === 'edm' ? edm : null;
  } catch (error) {
    if (error instanceof CmsApiError && error.status === 404) return null;
    throw error;
  }
}

/** Records a dated EDM activity, which also makes the button show "Re-send". */
async function recordSentEdm(cms: CmsClient, guest: CmsPage, edm: CmsPage): Promise<void> {
  const sent = Array.isArray(guest.lect.sent_edm) ? [...guest.lect.sent_edm] : [];
  const subject = localized(edm.lect, 'subject') || edm.name;
  sent.push({
    edm: nameOf(edm, await cms.takesUuids()),
    date: new Date().toISOString(),
    message: `email sent (${subject})`,
  });
  const currentStatus = normalizeStatus(attr(guest.lect, 'status'));
  const status = !currentStatus || currentStatus === 'to be invited'
    ? 'invited'
    : attr(guest.lect, 'status');
  await cms.update(guest.id, { lect: { ...guest.lect, status, sent_edm: sent } });
}

function listFlash(listId: number, message: string, returnTo = ''): Response {
  const target = safeAdminReturn(returnTo) || `${ADMIN_BASE}/rsvp/${listId}`;
  const separator = target.includes('?') ? '&' : '?';
  return redirect(`${target}${separator}flash=${encodeURIComponent(message)}`);
}

/** Links (or clears) the guest list's EDM from the dropdown. */
async function setListEdm(request: Request, cms: CmsClient, listId: number): Promise<Response> {
  const list = await cms.get(listId);
  if (list.page_type !== 'mail_list') return new Response('not found', { status: 404 });
  const form = await request.formData();
  const edmId = await cms.idOf(form.get('edm_id'));
  // An unknown eDM must not clear the one that is set.
  if (!edmId && isUuid(form.get('edm_id'))) return new Response('not found', { status: 404 });
  const pointers = lectPointers(list);
  if (edmId) pointers.edm = await cms.refOf(edmId);
  else pointers.edm = '';
  await chargeCreditAction(cms, 'assign_edm_to_guest_list', 1, {
    entityType: 'mail_list',
    entityId: listId,
    note: edmId ? `Assign EDM ${edmId}` : 'Clear EDM assignment',
  });
  await cms.update(listId, { lect: { ...list.lect, _pointers: pointers } });
  return redirect(`${ADMIN_BASE}/rsvp/${listId}`);
}

/** Sends one guest the list's EDM (per-guest "Send" / "Re-send" button). */
async function sendGuestEdm(request: Request, cms: CmsClient, views: Fetcher, env: EdmEnv, listId: number, guestId: number): Promise<Response> {
  const form = await request.formData().catch(() => new FormData());
  const returnTo = formText(form, 'return_to');
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const edm = await resolveListEdm(cms, context.list);
  if (!edm) return listFlash(listId, 'Select an EDM for this list first', returnTo);
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  if (isHiddenPerson(guest)) return listFlash(listId, HIDDEN_RECIPIENTS, returnTo);
  try {
    await publishRsvpContext(cms, context.eventId, context.list, edm, [guest]);
  } catch (error) {
    return listFlash(listId, error instanceof Error ? `Unable to publish RSVP: ${error.message}` : 'Unable to publish RSVP', returnTo);
  }
  const problem = await attachmentProblem(env, edm);
  if (problem) return listFlash(listId, problem, returnTo);
  await chargeCreditAction(cms, 'send_edm', 1, {
    entityType: 'guest',
    entityId: guestId,
    note: `Send EDM ${edm.id}`,
  });
  try {
    await sendEdmToGuest(cms, views, env, edm, context.eventId, listId, guest);
    await recordSentEdm(cms, guest, edm);
  } catch (error) {
    return listFlash(listId, error instanceof Error ? error.message : 'Unable to send email', returnTo);
  }
  return listFlash(listId, `Email sent to ${attr(guest.lect, 'email')}`, returnTo);
}

/** Explicit POST because ensuring the public form is usable publishes its context. No email is queued. */
async function copyGuestRsvpLink(request: Request, cms: CmsClient, views: Fetcher, env: EdmEnv, listId: number, guestId: number): Promise<Response> {
  const json = wantsJsonResponse(request);
  try {
    const context = await guestListContext(cms, listId);
    if (!context?.eventId) throw new Error('Guest list is not linked to a valid event');
    if (eventIsArchived(context.event)) return archivedEventImmutable();
    const edm = await resolveListEdm(cms, context.list);
    if (!edm) throw new Error('Select an EDM for this guest list first');
    const guest = await cms.get(guestId);
    const link = await guestRsvpUrl(env, await linkNames(cms, context.eventId, listId, edm), guest);
    if (!link) throw new Error('Configure the public RSVP origin and signing key first');
    await publishRsvpContext(cms, context.eventId, context.list, edm, [guest]);
    const response = json
      ? Response.json({ url: link })
      : await adminView(views, 'RSVP link', 'guest-rsvp-link', { url: link, guestName: guest.name, backHref: `${ADMIN_BASE}/rsvp/${listId}` });
    response.headers.set('cache-control', 'no-store');
    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to prepare the RSVP link';
    const response = json
      ? Response.json({ error: message }, { status: error instanceof CmsApiError ? 502 : 400 })
      : await adminView(views, 'RSVP link unavailable', 'error', { heading: 'RSVP link unavailable', message });
    response.headers.set('cache-control', 'no-store');
    return response;
  }
}

/** Batch-sends the list's EDM to every guest of a given email quality that hasn't
 *  been sent yet and isn't paused. Backs the "Auto Send (Good/Risky)" buttons. */
async function autoSendEdm(request: Request, cms: CmsClient, views: Fetcher, env: RsvpEnv, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const edm = await resolveListEdm(cms, context.list);
  if (!edm) return listFlash(listId, 'Select an EDM for this list first');

  const params = new URL(request.url).searchParams;
  const quality = params.get('quality') === 'risky' ? 'risky' : 'good';
  const batchId = edmBatchToken(params.get('batch_id'));
  if (!batchId) return new Response('Invalid EDM batch ID', { status: 400 });

  // The list filters in the browser without changing the URL, so auto-send.js
  // submits the guests on screen. Without that list, refuse: sending to
  // everyone could reach guests the filter had excluded.
  const form = await request.formData().catch(() => new FormData());
  if (!form.has('guest_ids')) {
    return listFlash(listId, 'Nothing was sent: the page did not say which guests are shown. Reload the page and try again. If this continues, approve the Events plugin’s updated scripts in the CMS.');
  }
  const shown = new Set(formText(form, 'guest_ids').split(',').map((value) => value.trim()));
  const attachments: AttachmentCache = new Map();
  const problem = await attachmentProblem(env, edm, attachments);
  if (problem) return listFlash(listId, problem);

  const guests = (await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } })).filter((guest) => shown.has(String(guest.id)) || shown.has(guest.uuid));
  if (!guests.length) return listFlash(listId, 'Nothing was sent: no guests are shown.');
  if (guests.some(isHiddenPerson)) return listFlash(listId, HIDDEN_RECIPIENTS);
  const qualityRecords = await readEmailQuality(cms, env, guests.map(guest => attr(guest.lect, 'email')));
  const candidates = guests.filter((guest) => {
    const paused = truthyAttr(guest.lect, 'not_send');
    const matches = qualityDelivery(qualityRecords.get(qualityEmail(attr(guest.lect, 'email'))), emailQuality(attr(guest.lect, 'email'))) === quality;
    return !paused && matches && !guestWasSentEdm(guest, edm);
  });

  await publishRsvpContext(cms, context.eventId, context.list, edm, candidates);

  await chargeCreditAction(cms, 'send_edm', candidates.length, {
    entityType: 'mail_list',
    entityId: listId,
    note: `Auto-send ${quality} EDM ${edm.id}`,
    chargeId: `edm-auto:${edm.id}:${listId}:${quality}:${batchId}`,
  });

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const guest of guests) {
    const paused = truthyAttr(guest.lect, 'not_send');
    const matches = qualityDelivery(qualityRecords.get(qualityEmail(attr(guest.lect, 'email'))), emailQuality(attr(guest.lect, 'email'))) === quality;
    // Auto-send never re-sends — the per-guest button does that explicitly.
    if (paused || !matches || guestWasSentEdm(guest, edm)) {
      skipped++;
      continue;
    }
    try {
      await sendEdmToGuest(cms, views, env, edm, context.eventId, listId, guest, attachments);
      await recordSentEdm(cms, guest, edm);
      sent++;
    } catch {
      failed++;
    }
  }
  const detail = [`${sent} sent`, skipped ? `${skipped} skipped` : '', failed ? `${failed} failed` : '']
    .filter(Boolean)
    .join(', ');
  return listFlash(listId, `Auto-send (${quality}): ${detail}`);
}

/** Renders the list's EDM as it would reach this guest (preview, new tab). */
async function previewGuestEdm(
  cms: CmsClient,
  views: Fetcher,
  env: EdmEnv,
  listId: number,
  guestId: number,
  publish: boolean,
  edmRef?: number | string | null,
): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  // Response-history links pin the EDM that produced that RSVP. The ordinary
  // guest-list Preview action continues to use the list's selected EDM.
  const edm = edmRef ? await cms.get(edmRef) : await resolveListEdm(cms, context.list);
  if (!edm || edm.page_type !== 'edm') return new Response('No EDM is linked to this guest list.', { status: 404 });
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  // The button's initial POST publishes the public RSVP context. A browser
  // reload may arrive as GET, which must remain read-only while rendering the
  // same guest-specific preview.
  if (publish) await publishRsvpContext(cms, context.eventId, context.list, edm, [guest]);
  const html = await previewEdmForGuest(cms, views, env, edm, context.eventId, listId, guest);
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'x-cms-frame': '1' },
  });
}

async function updateGuestStatus(request: Request, cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const returnTo = safeAdminReturn(formText(form, 'return_to')) || `${ADMIN_BASE}/rsvp/${listId}`;
  const status = normalizeStatus(formText(form, 'status'));
  if (!status) return redirect(returnTo);

  await chargeCreditAction(cms, 'update_guest_status', 1, {
    entityType: 'guest',
    entityId: guestId,
    note: status,
  });
  await cms.update(guestId, {
    lect: {
      status,
      response: [...items(guest.lect, 'response'), {
        status,
        date: new Date().toISOString(),
        message: 'status updated by event admin',
      }],
    },
  });
  return redirect(returnTo);
}

async function updateGuestColor(request: Request, cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const returnTo = safeAdminReturn(formText(form, 'return_to')) || `${ADMIN_BASE}/rsvp/${listId}`;
  const color = normalizeAssignableColor(formText(form, 'color'));

  if (color === null) {
    return wantsJsonResponse(request)
      ? Response.json({ status: 'error', action: 'assign_color', error: 'invalid color' }, { status: 400 })
      : redirect(returnTo);
  }

  await chargeCreditAction(cms, 'assign_guest_color', 1, {
    entityType: 'guest',
    entityId: guestId,
    note: color || 'clear',
  });
  await cms.update(guestId, { lect: { color_tag: color } });
  if (wantsJsonResponse(request)) {
    return Response.json({ status: 'success', action: 'assign_color', payload: { id: guestId, color } });
  }
  return redirect(returnTo);
}

async function checkInGuest(request: Request, cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const returnTo = safeAdminReturn(formText(form, 'return_to')) || `${ADMIN_BASE}/rsvp/${listId}`;
  if (guestAttendance(guest.lect).mainCheckedIn) return redirect(returnTo);
  await chargeCreditAction(cms, 'check_in_guest', 1, { entityType: 'guest', entityId: guestId });
  await ensureGuestCheckedIn(cms, guest, 'checked in by event admin');
  return redirect(returnTo);
}

async function ensureGuestCheckedIn(cms: CmsClient, guest: CmsPage, message: string): Promise<void> {
  if (guestAttendance(guest.lect).mainCheckedIn) return;
  await cms.update(guest.id, {
    lect: {
      checkin: [...checkins(guest.lect), { status: 'checked-in', date: new Date().toISOString(), message }],
    },
  });
}

async function pairGuestQrCode(request: Request, cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const returnTo = safeAdminReturn(formText(form, 'return_to')) || `${ADMIN_BASE}/rsvp/${listId}/guests/${guestId}/qrcode`;
  const pairedQrCode = firstFormText(form, ['paired_qrcode', 'paired_qr_code', 'badge_qrcode', 'badge_qr_code', 'qrcode', 'code']);
  if (!pairedQrCode) return redirect(returnTo);

  await chargeCreditAction(cms, 'pair_guest_qrcode', 1, {
    entityType: 'guest',
    entityId: guestId,
    note: pairedQrCode,
  });
  const lect: Record<string, unknown> = { paired_qrcode: pairedQrCode };
  if (!guestAttendance(guest.lect).mainCheckedIn) {
    lect.checkin = [...checkins(guest.lect), { status: 'checked-in', date: new Date().toISOString(), message: 'checked in by badge QR pairing' }];
  }
  await cms.update(guestId, { lect });
  return redirect(returnTo);
}

/**
 * Moves a guest to another list of the same event. In the page model a guest
 * belongs to its list via `page_id` (+ the `mail_list` pointer), so a move is
 * just re-parenting — unlike the legacy per-list SQLite copy/delete.
 */
async function moveGuest(request: Request, cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  const guest = await cms.get(guestId);
  if (!context || guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });

  const form = await request.formData();
  const targetId = await cms.idOf(form.get('target_mail_list'));
  if (!targetId || targetId === listId) return redirect(guestEditHref(guestId, listId));

  const target = await cms.get(targetId);
  // Only allow moves within the same event, so a guest never leaves its event.
  // The list's event is its `event` pointer (not parent page).
  if (target.page_type !== 'mail_list' || (context.eventId && !(await cms.pointsTo(target, 'event', context.eventId)))) {
    return new Response('not found', { status: 404 });
  }

  await chargeCreditAction(cms, 'move_guest', 1, {
    entityType: 'guest',
    entityId: guestId,
    note: `Move to list ${targetId}`,
  });
  await cms.update(guestId, {
    page_id: targetId,
    lect: { _pointers: { ...(guest.lect._pointers as Record<string, unknown> ?? {}), mail_list: await cms.refOf(targetId) } },
  });
  return redirect(`${ADMIN_BASE}/rsvp/${targetId}`);
}

// ── Refresh a guest from its linked contact ───────────────────────────────────

interface ContactFields {
  name: string;
  email: string;
  first_name: string;
  last_name: string;
  display_name: string;
  bio: string;
  phone: string;
  cc: string;
  organization: string;
  job_title: string;
  prefix: string;
  nationality: string;
  prefer_language: string;
}

/** First non-empty `key` across an item list (e.g. the primary email of `position[]`). */
function firstItemValue(list: Array<Record<string, unknown>>, key: string): string {
  for (const item of list) {
    const v = attr(item, key);
    if (v) return v;
  }
  return '';
}

/**
 * Maps a contact page's lect onto the guest fields the events suite stores,
 * using the contact eDM preference, with personal → work → general → assistant fallback.
 */
export function contactToGuestFields(contact: Pick<CmsPage, 'lect'>): ContactFields {
  const lect = contact.lect;
  const position = items(lect, 'position');
  const work = position[0] ?? {};

  const name = [localized(lect, 'first_name'), localized(lect, 'middle_name'), localized(lect, 'last_name')]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ');

  const email = primaryEdmEmail(lect);
  const phone = firstItemValue(items(lect, 'phone'), 'phone') || attr(work, 'direct_phone') || attr(work, 'general_phone');
  const cc = assistantCcEmails(lect, email).join(',');
  const nicknames = [...items(lect, 'nickname')].sort((a, b) => (Number(a._weight) || 0) - (Number(b._weight) || 0));
  const displayName = nicknames.map(row => attr(row, 'name').trim()).find(value => value && value !== 'undefined') || '';
  const bio = localized(lect, 'bio').trim();

  return {
    name,
    first_name: [localized(lect, 'first_name'), localized(lect, 'middle_name')].filter(Boolean).join(' '),
    last_name: localized(lect, 'last_name'),
    display_name: displayName,
    bio: bio === 'undefined' ? '' : bio,
    email,
    phone,
    cc,
    organization: localized(work, 'organization_name'),
    job_title: localized(work, 'title'),
    prefix: attr(lect, 'prefix'),
    nationality: attr(lect, 'nationality'),
    prefer_language: attr(lect, 'prefer_language'),
  };
}

/**
 * Re-pulls a single guest's details from its linked contact page and logs the
 * refresh to the RSVP response history. No-op (returns false) when the guest has
 * no contact link or the contact can't be read.
 */
async function applyContactToGuest(cms: CmsClient, guest: CmsPage): Promise<boolean> {
  const contactRef = pageRef(guestContactId(guest));
  if (!contactRef) return false;

  let contact: CmsPage;
  try {
    contact = await cms.get(contactRef);
  } catch (error) {
    if (error instanceof CmsApiError && (error.status === 404 || error.status === 403)) return false;
    throw error;
  }
  if (contact.page_type !== 'contact' || isHiddenPerson(contact)) return false;

  const fields = contactToGuestFields(contact);
  const name = fields.name || guest.name;
  const log = {
    status: attr(guest.lect, 'status') || 'to be invited',
    date: new Date().toISOString(),
    message: `Updated from contact database (Contact ID: ${contact.id})`,
  };

  await cms.update(guest.id, {
    name,
    lect: {
      name: { en: name },
      first_name: { en: fields.first_name },
      last_name: { en: fields.last_name },
      ...(fields.display_name ? { display_name: fields.display_name } : {}),
      ...(fields.bio ? { bio: fields.bio } : {}),
      email: fields.email,
      phone: fields.phone,
      cc: fields.cc,
      organization: fields.organization,
      job_title: fields.job_title,
      prefix: fields.prefix,
      nationality: fields.nationality,
      prefer_language: fields.prefer_language,
      response: [...items(guest.lect, 'response'), log],
    },
  });
  return true;
}

// ── Add / remove guests from the contact database (legacy add/remove-contacts) ─

/**
 * Contact browser for a guest list: search the contact pages (readTypes grants
 * the events plugin read access to `contact`), showing which contacts are
 * already on the list — matched by the guest's `contact` pointer, falling back
 * to email — with add/remove bulk actions.
 */
async function listContactsBrowser(
  cms: CmsClient,
  views: Fetcher,
  listId: number,
  url: URL,
  jsonOnly: boolean,
  canRevealPii: boolean,
): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const q = (url.searchParams.get('q') ?? '').trim();
  const [{ pages: contacts }, membership] = await Promise.all([
    // Contact emails are encrypted; only the CMS's advanced search can match them.
    q && canRevealPii
      ? cms.searchPages({ page_type: 'contact', criteria: [{ term: q }], limit: 100 })
      : cms.list('contact', { q: q || undefined, limit: 100 }),
    listMembership(cms, listId),
  ]);

  return adminView(views, `Contacts — ${context.list.name}`, 'guest-list-contacts', {
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    eventName: context.event?.name ?? '',
    q,
    flash: url.searchParams.get('flash') ?? '',
    searchAction: `${ADMIN_BASE}/rsvp/${listId}/contacts`,
    addAction: canRevealPii ? `${ADMIN_BASE}/rsvp/${listId}/contacts/add` : '',
    removeAction: `${ADMIN_BASE}/rsvp/${listId}/contacts/remove`,
    rows: contacts.map((contact) => {
      const fields = contactToGuestFields(contact);
      const inList = membership.contactIds.has(String(contact.id)) || membership.contactIds.has(contact.uuid)
        || (canRevealPii && fields.email !== '' && membership.emails.has(fields.email.toLowerCase()));
      return {
        id: contact.id,
        name: fields.name || contact.name,
        email: canRevealPii ? fields.email : '',
        organization: fields.organization,
        title: fields.job_title,
        inList,
      };
    }),
    hasRows: contacts.length > 0,
  }, jsonOnly);
}

/** Contacts already represented on a list: linked contact ids + guest emails. */
async function listMembership(cms: CmsClient, listId: number): Promise<{ contactIds: Set<string>; emails: Set<string>; hidden: boolean }> {
  const guests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  const contactIds = new Set<string>();
  const emails = new Set<string>();
  for (const guest of guests) {
    const contactId = guestContactId(guest);
    if (contactId) contactIds.add(contactId);
    const email = attr(guest.lect, 'email').trim().toLowerCase();
    if (email) emails.add(email);
  }
  return { contactIds, emails, hidden: guests.some(isHiddenPerson) };
}

/** POST: create a guest (canonical lect shape, linked via the `contact` pointer)
 *  for each selected contact not already on the list. */
async function addContactsToList(request: Request, cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const q = formText(form, 'q');
  const ids = form.getAll('contact_ids').map((value) => pageRef(value)).filter((ref) => ref !== null).slice(0, 200);
  const membership = await listMembership(cms, listId);
  const home = guestHome(await cms.takesUuids(), context.list, context.event);

  const creates: CmsPageInput[] = [];
  let skipped = 0;
  for (const contactId of ids) {
    if (membership.contactIds.has(String(contactId))) {
      skipped += 1;
      continue;
    }
    let contact: CmsPage;
    try {
      contact = await cms.get(contactId);
    } catch (error) {
      if (error instanceof CmsApiError && (error.status === 404 || error.status === 403)) continue;
      throw error;
    }
    if (contact.page_type !== 'contact') continue;
    // The guest may name this contact by its other name.
    if (membership.contactIds.has(String(contact.id)) || membership.contactIds.has(contact.uuid)) {
      skipped += 1;
      continue;
    }
    if (isHiddenPerson(contact) || membership.hidden) {
      return redirect(`${ADMIN_BASE}/rsvp/${listId}/contacts?q=${encodeURIComponent(q)}&flash=${encodeURIComponent(`No guests were added: the CMS hides names and emails of contacts or guests from the Events plugin. ${SHOW_PEOPLE}`)}`);
    }
    const contactFields = contactToGuestFields(contact);
    if (contactFields.email && membership.emails.has(contactFields.email.toLowerCase())) {
      skipped += 1;
      continue;
    }
    const fields = new Map<string, string>([
      ['contact', nameOf(contact, home.uuids)],
      ['first_name', contactFields.first_name],
      ['last_name', contactFields.last_name],
      ['display_name', contactFields.display_name],
      ['bio', contactFields.bio],
      ['email', contactFields.email],
      ['phone', contactFields.phone],
      ['cc', contactFields.cc],
      ['organization', contactFields.organization],
      ['job_title', contactFields.job_title],
      ['prefix', contactFields.prefix],
      ['nationality', contactFields.nationality],
      ['prefer_language', contactFields.prefer_language],
      ['status', 'to be invited'],
      ['plus_guests', '0'],
    ]);
    creates.push(guestPageInput(contactFields.name || contact.name, fields, home));
  }

  // Same chunking as the CSV import: keep each CMS batch light on subrequests.
  for (const chunk of chunks(creates, IMPORT_CREATE_BATCH)) await cms.batchCreate(chunk);

  const detail = `Added ${creates.length} guest(s)${skipped ? `, ${skipped} already on the list` : ''}`;
  return redirect(`${ADMIN_BASE}/rsvp/${listId}/contacts?q=${encodeURIComponent(q)}&flash=${encodeURIComponent(detail)}`);
}

/** POST: remove the guests linked (by `contact` pointer) to the selected contacts. */
async function removeContactsFromList(request: Request, cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const q = formText(form, 'q');
  const ids = new Set(form.getAll('contact_ids').map((value) => String(value)));
  const guests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  // A guest may name the contact by uuid, so the selected contacts are read for both names.
  const selected = guests.some((guest) => isUuid(guestContactId(guest)))
    ? await contactsByRef(cms, [...ids], 'id,uuid,page_type')
    : new Map<string, CmsPage>();
  const removable = guests.filter((guest) => {
    const contactId = guestContactId(guest);
    return contactId && (ids.has(contactId) || selected.has(contactId));
  });

  await chargeCreditAction(cms, 'remove_contact_guests', removable.length, {
    entityType: 'mail_list',
    entityId: listId,
  });
  let removed = 0;
  for (const guest of removable) {
    await cms.remove(guest.id);
    removed += 1;
  }
  const detail = `Removed ${removed} guest(s)`;
  return redirect(`${ADMIN_BASE}/rsvp/${listId}/contacts?q=${encodeURIComponent(q)}&flash=${encodeURIComponent(detail)}`);
}

/** POST handler: refresh one guest from its linked contact. */
async function updateGuestFromContact(cms: CmsClient, listId: number, guestId: number): Promise<Response> {
  const guest = await cms.get(guestId);
  if (guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return new Response('not found', { status: 404 });
  await chargeCreditAction(cms, 'sync_guest_from_contact', 1, { entityType: 'guest', entityId: guestId });
  await applyContactToGuest(cms, guest);
  return redirect(guestEditHref(guestId, listId));
}

/** POST handler: refresh every linked guest in a list from its contact. */
async function updateAllGuestsFromContacts(cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const pages = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  const linkedGuests = pages.filter((guest) => guestContactId(guest));
  await chargeCreditAction(cms, 'sync_guest_from_contact', linkedGuests.length, {
    entityType: 'mail_list',
    entityId: listId,
    note: 'Bulk contact refresh',
  });
  for (const guest of linkedGuests) await applyContactToGuest(cms, guest);
  return redirect(`${ADMIN_BASE}/rsvp/${listId}`);
}

/**
 * Renders a guest's check-in QR, see `CmsClient.checkinCode`.
 */
async function guestQr(cms: CmsClient, views: Fetcher, listId: number, guestId: number, _qr: QrOptions, jsonOnly = false, access?: EventAdminAccess): Promise<Response> {
  const ticket = await guestQrTicket(cms, listId, guestId);
  if (!ticket) return new Response('not found', { status: 404 });
  const { context, guest, payload, values } = ticket;
  const readOnly = eventIsArchived(context.event);
  const plusGuestQrs = await plusGuestQrCodes(cms, listId, guestId, ticket);
  const linkedCompanionQrs = materializedCompanionLinks(guest.lect).map((companion) => ({
    ...companion,
    qrHref: `${ADMIN_BASE}/rsvp/${listId}/guests/${companion.guestId}/qrcode`,
  }));
  const attendance = guestAttendance(guest.lect);

  return adminView(views, `QR — ${values.name}`, 'guest-qr', {
    guestName: values.name,
    organization: values.organization,
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    editHref: access?.canEdit === false || readOnly ? '' : guestEditHref(guestId, listId),
    checkedIn: attendance.mainCheckedIn,
    attendanceLabel: `${attendance.totalCheckedIn} of ${plusGuestQrs.length + 1} checked in`,
    pairedQrCode: values.paired_qrcode,
    pairAction: access?.canCheckIn === false || readOnly ? '' : `${ADMIN_BASE}/rsvp/${listId}/guests/${guestId}/pair-qrcode`,
    payload,
    // Compatibility for CMS isolates that still hold the previous immutable
    // Liquid view during the deploy-revision cache rollover.
    qrSvg: ticket.svg,
    qrPngSrc: `${ADMIN_BASE}/rsvp/${listId}/guests/${guestId}/qrcode.png${qrImageRevision(guest, ticket.svg)}`,
    plusGuestQrs,
    hasPlusGuestQrs: plusGuestQrs.length > 0,
    linkedCompanionQrs,
    hasLinkedCompanionQrs: linkedCompanionQrs.length > 0,
  }, jsonOnly);
}

async function guestQrPng(cms: CmsClient, env: RsvpEnv, listId: number, guestId: number): Promise<Response> {
  const ticket = await guestQrTicket(cms, listId, guestId);
  if (!ticket) return new Response('not found', { status: 404 });
  return qrTicketPng(env.BROWSER, ticket.svg, `guest-${guestId}-qrcode.png`);
}

async function plusGuestQrPng(cms: CmsClient, env: RsvpEnv, listId: number, guestId: number, index: number): Promise<Response> {
  const ticket = await guestQrTicket(cms, listId, guestId);
  if (!ticket) return new Response('not found', { status: 404 });
  const detail = plusGuestDetails(ticket.guest.lect)[index];
  if (!detail) return new Response('not found', { status: 404 });
  const payload = await cms.checkinCode(listId, ticket.guest, index);
  const svg = plusGuestTicketSvg(ticket, detail, payload);
  return qrTicketPng(env.BROWSER, svg, `guest-${guestId}-plus-${index + 1}-qrcode.png`);
}

async function qrTicketPng(browser: BrowserRun | undefined, svg: string, filename: string): Promise<Response> {
  if (!browser) return new Response('QR PNG rendering is unavailable', { status: 503 });
  const rendered = await browser.quickAction('screenshot', {
    html: `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}#ticket{display:inline-block;line-height:0}svg{display:block}</style></head><body><div id="ticket">${svg}</div></body></html>`,
    selector: '#ticket',
    viewport: { width: 320, height: 800, deviceScaleFactor: 1 },
    screenshotOptions: { type: 'png', omitBackground: false, captureBeyondViewport: true },
    setJavaScriptEnabled: false,
    cacheTTL: 86400,
  });
  if (!rendered.ok) return rendered;

  const headers = new Headers(rendered.headers);
  headers.set('content-type', 'image/png');
  headers.set('cache-control', 'private, max-age=86400');
  headers.set('content-disposition', `inline; filename="${filename}"`);
  return new Response(rendered.body, { status: rendered.status, headers });
}

function plusGuestTicketSvg(
  ticket: GuestQrTicket,
  detail: PlusGuestDetail,
  payload: string,
): string {
  return qrTicketSvg(payload, {
    keyword: ticket.context.event?.name ?? ticket.context.list.name,
    name: detail.name || `${ticket.values.name} — Plus guest ${detail.number}`,
    organization: qrCaption(ticket.guest.lect, detail.index, detail.organization || (!detail.name ? `#${detail.number}` : '')),
    jobTitle: '',
    remark: `Guest of ${ticket.values.name}`,
  });
}

async function guestQrTicket(cms: CmsClient, listId: number, guestId: number): Promise<GuestQrTicket | null> {
  const context = await guestListContext(cms, listId);
  const guest = await cms.get(guestId);
  if (!context || guest.page_type !== 'guest' || !(await cms.pointsTo(guest, 'mail_list', listId))) return null;
  return buildGuestQrTicket(cms, context, guest, listId);
}

async function buildGuestQrTicket(cms: CmsClient, context: GuestListContext, guest: CmsPage, listId: number): Promise<GuestQrTicket> {
  const values = guestValues(guest);
  const payload = await cms.checkinCode(listId, guest);
  return {
    context,
    guest,
    values,
    payload,
    svg: qrTicketSvg(payload, {
      keyword: context.event?.name ?? context.list.name,
      name: values.name,
      organization: qrCaption(guest.lect, null, values.organization),
      jobTitle: values.job_title,
      remark: values.qrcode_remark,
    }),
  };
}

async function plusGuestQrCodes(
  cms: CmsClient,
  listId: number,
  guestId: number,
  ticket: GuestQrTicket,
): Promise<Array<{ label: string; organization: string; payload: string; qrSvg: string; pngSrc: string; filename: string }>> {
  const rows: Array<{ label: string; organization: string; payload: string; qrSvg: string; pngSrc: string; filename: string }> = [];
  const { guest, values } = ticket;
  for (const detail of plusGuestDetails(guest.lect)) {
    const payload = await cms.checkinCode(listId, guest, detail.index);
    const filename = `guest-${guestId}-plus-${detail.number}-qrcode.png`;
    const svg = plusGuestTicketSvg(ticket, detail, payload);
    rows.push({
      label: detail.name || `${values.name} — Plus guest ${detail.number}`,
      organization: qrCaption(guest.lect, detail.index, detail.organization),
      payload,
      qrSvg: svg,
      pngSrc: `${ADMIN_BASE}/rsvp/${listId}/guests/${guestId}/qrcode-plus/${detail.index}.png${qrImageRevision(guest, svg)}`,
      filename,
    });
  }
  return rows;
}

/**
 * Reorders an event's guest lists by writing each list's `weight`. Accepts the
 * legacy JSON shape `{ reorder: [{ id, weight }] }` so the drag-and-drop UI can
 * persist a new order in one call.
 */
export async function reorderGuestLists(request: Request, cms: CmsClient, eventId: number): Promise<Response> {
  const body = await request.json().catch(() => null) as { reorder?: Array<{ id?: unknown; weight?: unknown }> } | null;
  if (!body || !Array.isArray(body.reorder)) return Response.json({ success: false, error: 'invalid_request' }, { status: 400 });

  await chargeCreditAction(cms, 'reorder_event_guest_lists', 1, { entityType: 'event', entityId: eventId });
  for (const item of body.reorder) {
    const id = await cms.idOf(item.id);
    const weight = Number(item.weight);
    if (!id || !Number.isFinite(weight)) continue;
    const list = await cms.get(id);
    if (list.page_type === 'mail_list' && await cms.pointsTo(list, 'event', eventId)) await cms.update(id, { weight });
  }
  return Response.json({ success: true });
}

/** Reorders a guest list's guests by writing each guest's `weight`. */
async function reorderGuests(request: Request, cms: CmsClient, listId: number): Promise<Response> {
  const body = await request.json().catch(() => null) as { reorder?: Array<{ id?: unknown; weight?: unknown }> } | null;
  if (!body || !Array.isArray(body.reorder)) return Response.json({ success: false, error: 'invalid_request' }, { status: 400 });

  await chargeCreditAction(cms, 'reorder_guest_list_guests', 1, { entityType: 'mail_list', entityId: listId });
  for (const item of body.reorder) {
    const id = await cms.idOf(item.id);
    const weight = Number(item.weight);
    if (!id || !Number.isFinite(weight)) continue;
    const guest = await cms.get(id);
    if (guest.page_type === 'guest' && await cms.pointsTo(guest, 'mail_list', listId)) await cms.update(id, { weight });
  }
  return Response.json({ success: true });
}

/**
 * Reorders an event's sessions. The body `{ order: [oldIndex, …] }` lists the
 * existing rows in their new sequence. Rather than physically reordering the
 * array — which the CMS would merge index-by-index and cross-contaminate the
 * sessions' nested fields — we write a scalar `_weight` onto each row in place
 * (mirroring the legacy approach) and sort by it when rendering.
 */
export async function reorderSessions(request: Request, cms: CmsClient, eventId: number): Promise<Response> {
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return Response.json({ success: false, error: 'not_found' }, { status: 404 });

  const body = await request.json().catch(() => null) as { order?: unknown } | null;
  const sessions = items(event.lect, 'session');
  if (!body || !Array.isArray(body.order) || body.order.length !== sessions.length) {
    return Response.json({ success: false, error: 'invalid_request' }, { status: 400 });
  }

  // Map each original index → its new position; reject anything but a full permutation.
  const weightByIndex = new Array<number>(sessions.length).fill(-1);
  body.order.forEach((raw, position) => {
    const index = Number(raw);
    if (Number.isInteger(index) && index >= 0 && index < sessions.length) weightByIndex[index] = position;
  });
  if (weightByIndex.some((w) => w < 0)) {
    return Response.json({ success: false, error: 'invalid_request' }, { status: 400 });
  }

  // Patch only `_weight` per existing row, so index-wise merge leaves the rest intact.
  const patch = weightByIndex.map((weight) => ({ _weight: weight }));
  await chargeCreditAction(cms, 'reorder_event_sessions', 1, { entityType: 'event', entityId: eventId });
  await cms.update(eventId, { lect: { session: patch } });
  return Response.json({ success: true });
}

function sessionWeight(session: Record<string, unknown>, index: number): number {
  const w = Number(session._weight);
  return Number.isFinite(w) ? w : index;
}

/** Lists an event's sessions in admin-defined order, with drag-to-reorder. */
export async function eventSessions(cms: CmsClient, views: Fetcher, eventId: number, jsonOnly = false): Promise<Response> {
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  const sessions = items(event.lect, 'session')
    .map((session, index) => ({ session, index }))
    .sort((a, b) => sessionWeight(a.session, a.index) - sessionWeight(b.session, b.index));
  return adminView(views, `Sessions — ${event.name}`, 'sessions', {
    eventName: event.name,
    backHref: `${ADMIN_BASE}/events/${eventId}`,
    editHref: `/admin/pages/${eventId}/edit?return_to=${encodeURIComponent(`${ADMIN_BASE}/events/${eventId}/sessions`)}`,
    reorderAction: `${ADMIN_BASE}/events/${eventId}/reorder-sessions`,
    // `index` stays the original array index so the reorder POST maps back correctly.
    sessions: sessions.map(({ session, index }, position) => ({
      index,
      name: localized(session, 'name') || `Session ${position + 1}`,
      start: attr(session, 'start'),
      location: localized(session, 'location'),
      capacity: attr(session, 'capacity'),
    })),
  }, jsonOnly);
}

/**
 * Flat view of every guest across all of an event's lists, with a status
 * filter — the cross-list roll-call the legacy `all_guests` screen provided.
 */
export async function flatAllGuests(cms: CmsClient, views: Fetcher, eventId: number, url: URL, jsonOnly = false, access?: EventAdminAccess): Promise<Response> {
  const canRevealPii = access?.canRevealPii ?? false;
  const canImportExport = (access?.canImportExport ?? true) && canRevealPii;
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  const archived = eventIsArchived(event);

  const selectedStatus = normalizeStatus(url.searchParams.get('status'));
  const q = url.searchParams.get('q')?.trim() ?? '';
  const heading = q ? `Search result for ${q}` : 'All guests';
  const selectedColor = normalizeColor(url.searchParams.get('color'));
  const lists = await listByEvent(cms, 'mail_list', eventId);
  const ordered = sortByWeight(lists);

  const colorOptions = colorTagOptions(selectedColor);
  const customFields = uniqueAdminCustomFields(ordered.flatMap((list) => adminCustomFieldsForGuest(event, list)));
  const selectedCustomFieldParam = url.searchParams.get('cf')?.trim() ?? '';
  const selectedCustomField = customFields.find((field) => field.key === selectedCustomFieldParam || field.legacyKey === selectedCustomFieldParam) ?? null;
  const returnTo = `${ADMIN_BASE}/events/${eventId}/all-guests${url.search}`;

  const rows: Array<Record<string, unknown>> = [];
  let totalCount = 0;
  const groupedGuests = await guestsByMailList(cms, ordered, canRevealPii ? q : '');
  for (const list of ordered) {
    const guests = groupedGuests.get(String(list.id)) ?? [];
    totalCount += guests.length;
    for (const guest of guests) {
      if (!canRevealPii && q && !matchesGuestName(guest, q)) continue;
      if (!guestMatchesFilters(guest, '', selectedStatus ?? undefined, selectedColor)) continue;
      rows.push(allGuestsRow(guest, list, selectedCustomField, returnTo, q, access, archived));
    }
  }

  const initialGuests = jsonOnly ? rows : rows.slice(0, ALL_GUESTS_INITIAL_RENDER);
  const deferredGuests = jsonOnly ? [] : rows.slice(ALL_GUESTS_INITIAL_RENDER);

  return adminView(views, `${heading} — ${event.name}`, 'all-guests', {
    eventName: event.name,
    heading,
    archived,
    backHref: `${ADMIN_BASE}/events/${eventId}`,
    canImportExport,
    exportHref: canImportExport ? `${ADMIN_BASE}/events/${eventId}/export` : '',
    listHref: `${ADMIN_BASE}/events/${eventId}/all-guests`,
    flash: url.searchParams.get('flash') ?? '',
    statuses: GUEST_STATUSES,
    selectedStatus: selectedStatus ?? '',
    q,
    selectedColor,
    colorOptions,
    hasEdm: false,
    customFieldOptions: customFields.map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      selected: selectedCustomField?.key === field.key,
    })),
    hasCustomFields: customFields.length > 0,
    selectedCustomFieldKey: selectedCustomField?.key ?? '',
    totalCount,
    filteredCount: rows.length,
    initialCount: initialGuests.length,
    guests: initialGuests,
    asyncGuests: deferredGuests.length > 0,
    deferredGuestCount: deferredGuests.length,
    deferredGuestsJson: scriptSafeJson(deferredGuests),
  }, jsonOnly);
}

function allGuestsRow(
  guest: CmsPage,
  list: CmsPage,
  selectedCustomField: AdminCustomField | null,
  returnTo: string,
  q: string,
  access: EventAdminAccess | undefined,
  archived: boolean,
): Record<string, unknown> {
  return {
    // Email sending and check-in actions live on the per-list guest screen.
    ...guestRow(guest, list.id, null, selectedCustomField, returnTo, q, access, archived),
    listName: list.name,
    editHref: access?.canEdit === false || archived ? '' : guestEditHref(guest.id, list.id, returnTo),
    checkinAction: '',
  };
}

/** JSON embedded in HTML must stay inert instead of creating markup. */
function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Import form for adding guests across multiple lists in one upload. */
export async function eventGuestImport(cms: CmsClient, views: Fetcher, eventId: number, jsonOnly = false): Promise<Response> {
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  return adminView(views, `Import guests — ${event.name}`, 'event-import', {
    eventName: event.name,
    backHref: `${ADMIN_BASE}/events/${eventId}`,
    action: `${ADMIN_BASE}/events/${eventId}/import`,
  }, jsonOnly);
}

/**
 * Imports guests from CSV or a normalized multi-sheet workbook. A list column
 * routes individual rows; workbook sheets otherwise use their own list names.
 * Missing lists are created under the event before their guests are added.
 */
export async function previewEventGuestImport(request: Request, cms: CmsClient, views: Fetcher, eventId: number, source: GuestImportSource, jsonOnly = false): Promise<Response> {
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });

  const form = await request.formData();
  const file = form.get('file') as unknown;
  if (!file || typeof (file as { text?: unknown }).text !== 'function') {
    return redirect(`${ADMIN_BASE}/events/${eventId}/import`);
  }

  const csv = guestUploadCsv(await source.readWorkbook(file as File), true);
  const groups = parseEventImportGroups(csv);
  {
    const hydrated = await resolveImportContacts(cms, groups.flatMap(group => group.guests), false);
    let offset = 0;
    for (const group of groups) { const size = group.guests.length; group.guests = hydrated.slice(offset, offset + size); offset += size; }
  }
  if (!groups.length) {
    return adminView(views, `Import guests — ${event.name}`, 'event-import', {
      eventName: event.name,
      backHref: `${ADMIN_BASE}/events/${eventId}`,
      action: `${ADMIN_BASE}/events/${eventId}/import`,
      error: 'No guests with a name were found in that file.',
    }, jsonOnly);
  }

  const preview = await eventImportPreview(cms, eventId, groups);

  return adminView(views, `Preview import — ${event.name}`, 'event-import-preview', {
    eventName: event.name,
    backHref: `${ADMIN_BASE}/events/${eventId}`,
    importHref: `${ADMIN_BASE}/events/${eventId}/import`,
    confirmAction: `${ADMIN_BASE}/events/${eventId}/import/confirm`,
    total: preview.total,
    newCount: preview.newCount,
    updateCount: preview.updateCount,
    unchangedCount: preview.unchangedCount,
    newListCount: preview.newListCount,
    groups: preview.groups,
    ...await source.stage(csv),
  }, jsonOnly);
}

export async function confirmEventGuestImport(request: Request, cms: CmsClient, views: Fetcher, eventId: number, source: GuestImportSource, jsonOnly = false): Promise<Response> {
  const startedAt = Date.now();
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });

  const form = await request.formData();
  const mode = formText(form, 'mode') || 'new_and_update';
  const { csv, fields } = await source.load(form);
  const assignNewIds = formText(form, 'assign_new_ids') === '1';
  const groups = parseEventImportGroups(csv);
  {
    const hydrated = await resolveImportContacts(cms, groups.flatMap(group => group.guests), false);
    let offset = 0;
    for (const group of groups) { const size = group.guests.length; group.guests = hydrated.slice(offset, offset + size); offset += size; }
  }
  if (!groups.length) return redirect(`${ADMIN_BASE}/events/${eventId}/import`);

  // Existing lists, keyed by lower-cased name, so repeated rows reuse one list.
  const existing = await listByEvent(cms, 'mail_list', eventId);
  const listByName = importListsByName(existing);

  const heading = event.name;
  const confirmAction = `${ADMIN_BASE}/events/${eventId}/import/confirm`;
  const backHref = `${ADMIN_BASE}/events/${eventId}/all-guests`;

  const pass = new ImportPass(startedAt);
  let existingGuestsByList: Map<string, CmsPage[]>;
  let contactNames: Map<string, CmsPage>;
  let uuids: boolean;
  try {
    uuids = await cms.takesUuids();
    const matchedLists = groups
      .map((group) => listByName.get(eventImportListKey(group.listName)))
      .filter((list): list is CmsPage => Boolean(list));
    existingGuestsByList = await guestsByMailList(cms, matchedLists);
    contactNames = await importContactNames(cms, groups.flatMap((group) => group.guests), [...existingGuestsByList.values()].flat(), uuids);
  } catch (error) {
    if (!isSubrequestLimitError(error)) throw error;
    pass.capped = true;
    return importProgressView(views, jsonOnly, {
      heading,
      confirmAction,
      backHref,
      source: fields,
      mode,
      assignNewIds,
      pass,
      remainingLabel: `${groups.length} list(s) left`,
    });
  }
  for (const group of groups) {
    const list = listByName.get(eventImportListKey(group.listName));
    classifyImport(group.guests, list ? existingGuestsByList.get(String(list.id)) ?? [] : [], guestHome(uuids, list, event), contactNames);
  }
  let remaining = 0; // rows with pending writes in groups this pass classified
  let pendingGroups = 0; // groups this pass never got to
  for (const group of groups) {
    if (pass.done) {
      pendingGroups += 1;
      continue;
    }

    let list: CmsPage | undefined;
    let existingGuests: CmsPage[] = [];
    try {
      list = listByName.get(eventImportListKey(group.listName));
      if (!list) {
        if (mode === 'update_only') continue;
        const listName = group.listName;
        pass.spent += 1;
        list = await cms.create({
          page_type: 'mail_list',
          name: listName,
          lect: { _type: 'mail_list', name: { en: listName }, _pointers: { event: nameOf(event, uuids) } },
        });
        pass.listsCreated += 1;
        listByName.set(eventImportListKey(group.listName), list);
      } else existingGuests = existingGuestsByList.get(String(list.id)) ?? [];
    } catch (error) {
      if (!isSubrequestLimitError(error)) throw error;
      pass.capped = true;
      pendingGroups += 1;
      continue;
    }

    const plan = classifyImport(group.guests, existingGuests, guestHome(uuids, list, event), contactNames);
    const creates = mode !== 'update_only' ? plan.create : [];
    const updates = mode !== 'new_only' ? plan.update : [];
    let applied;
    try {
      applied = await applyImportPlan(cms, pass, creates, updates, assignNewIds);
    } catch (error) {
      if (!(error instanceof ImportIdConflictError)) throw error;
      return importIdConflictView(views, jsonOnly, error, { heading, confirmAction, backHref, source: fields, mode });
    }
    remaining += creates.length - applied.created + (updates.length - applied.updated);
  }

  if (!remaining && !pendingGroups) return redirect(backHref);

  const remainingParts = [];
  if (remaining) remainingParts.push(`${remaining} record(s)`);
  if (pendingGroups) remainingParts.push(`${pendingGroups} list(s)`);
  return importProgressView(views, jsonOnly, {
    heading,
    confirmAction,
    backHref,
    source: fields,
    mode,
    assignNewIds,
    pass,
    remainingLabel: `${remainingParts.join(' and ')} left`,
  });
}

interface EventImportGroup {
  listName: string;
  guests: IncomingGuest[];
}

interface EventImportPreview {
  total: number;
  newCount: number;
  updateCount: number;
  unchangedCount: number;
  newListCount: number;
  groups: Array<{
    listName: string;
    listState: 'new' | 'existing';
    total: number;
    newCount: number;
    updateCount: number;
    unchangedCount: number;
    guests: ImportRow[];
  }>;
}

function eventImportListKey(listName: string): string {
  return listName.trim().toLowerCase();
}

function parseEventImportGroups(text: string): EventImportGroup[] {
  const [headers = [], ...rows] = parseCsv(text);
  const columns = csvColumns(headers);
  const groups = new Map<string, EventImportGroup>();
  for (const row of rows) {
    const value = (...names: string[]) => csvCell(columns, row, ...names);
    const guest = importGuestFromValue(value);
    if (!guest) continue;
    guest.custom = customGuestAttrs(columns, row);
    const hasListColumn = ['list', 'mail_list', 'guest_list', 'guest_list_name'].some(key => columns.has(key));
    const listName = value('list', 'mail_list', 'guest_list', 'guest_list_name') || (hasListColumn ? '' : 'Imported');
    if (!listName) throw new ImportValidationError('A guest row is missing its guest list name.');
    const key = eventImportListKey(listName);
    const group = groups.get(key) ?? { listName, guests: [] };
    group.guests.push(guest);
    groups.set(key, group);
  }
  const result = [...groups.values()];
  for (const group of result) validateSourceNumbers(group.guests);
  return result;
}

async function eventImportPreview(cms: CmsClient, eventId: number, groups: EventImportGroup[]): Promise<EventImportPreview> {
  const existing = await listByEvent(cms, 'mail_list', eventId);
  const listByName = importListsByName(existing);
  const matchedLists = groups
    .map((group) => listByName.get(eventImportListKey(group.listName)))
    .filter((list): list is CmsPage => Boolean(list));
  const existingGuestsByList = await guestsByMailList(cms, matchedLists);
  const contactNames = await importContactNames(cms, groups.flatMap((group) => group.guests), [...existingGuestsByList.values()].flat());
  const preview: EventImportPreview = { total: 0, newCount: 0, updateCount: 0, unchangedCount: 0, newListCount: 0, groups: [] };

  for (const group of groups) {
    const list = listByName.get(eventImportListKey(group.listName));
    const existingGuests = list ? existingGuestsByList.get(String(list.id)) ?? [] : [];
    const { rows } = classifyImport(group.guests, existingGuests, guestHome(false, list, null), contactNames);
    if (!list) preview.newListCount += 1;

    const newCount = rows.filter((row) => row.state === 'new').length;
    const updateCount = rows.filter((row) => row.state === 'update').length;
    const unchangedCount = rows.filter((row) => row.state === 'unchanged').length;
    preview.total += rows.length;
    preview.newCount += newCount;
    preview.updateCount += updateCount;
    preview.unchangedCount += unchangedCount;
    preview.groups.push({
      listName: group.listName,
      listState: list ? 'existing' : 'new',
      total: rows.length,
      newCount,
      updateCount,
      unchangedCount,
      guests: rows.filter((row) => row.state !== 'unchanged'),
    });
  }

  return preview;
}

async function guestImport(cms: CmsClient, views: Fetcher, listId: number, jsonOnly = false): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  return adminView(views, `Import guests — ${context.list.name}`, 'guest-import', {
    eventName: context.event?.name ?? 'Event',
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    action: `${ADMIN_BASE}/rsvp/${listId}/import`,
  }, jsonOnly);
}

/** A guest parsed from the uploaded CSV, before matching against the list. */
interface IncomingGuest {
  id: number | null; // preserved from csv `id` column when present
  name: string;
  explicitName: string;
  values: Record<string, string>;
  createDefaults?: ContactFields;
  custom: Record<string, string>; // rsvp-custom-* / rsvp_custom_* attrs stored flat in lect
  checkin?: Array<Record<string, string>>;
  plusOneLabels?: string[]; // plus_one_qrcode_label, plus_one_2_qrcode_label, … ('' = keep stored)
}

/**
 * Parses an uploaded CSV into incoming guests (no writes). Header lookup is
 * case-insensitive and space/underscore-insensitive, with the same column
 * aliases the legacy export uses. An existing guest can be updated by ID.
 */
function parseImportRows(text: string): IncomingGuest[] {
  const [headers = [], ...rows] = parseCsv(text);
  const columns = csvColumns(headers);
  const out: IncomingGuest[] = [];
  for (const row of rows) {
    const value = (...names: string[]) => csvCell(columns, row, ...names);
    const guest = importGuestFromValue(value);
    if (!guest) continue;
    guest.custom = customGuestAttrs(columns, row);
    out.push(guest);
  }
  return out;
}

function headerKey(header: string): string {
  return header.replace(/^\uFEFF/, '').trim().toLowerCase().replaceAll(' ', '_');
}

function csvColumns(headers: string[]): Map<string, number> {
  return new Map(headers.map((header, index) => [headerKey(header), index]));
}

function csvCell(columns: Map<string, number>, row: string[], ...names: string[]): string {
  for (const name of names) {
    const index = columns.get(headerKey(name));
    if (index !== undefined && row[index]?.trim()) return row[index].trim();
  }
  return '';
}

/** True for any rsvp-custom-* / rsvp_custom_* column that carries event-specific form data. */
function isCustomKey(key: string): boolean {
  return key.startsWith('rsvp-custom-') || key.startsWith('rsvp_custom_');
}

function importCustomLabel(key: string): string {
  return key.replace(/^(rsvp-custom-|rsvp_custom_)/, '').replace(/[-_]/g, ' ');
}

/** Collects all rsvp-custom-* columns for one CSV row into a flat key→value map. */
function customGuestAttrs(columns: Map<string, number>, row: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, index] of columns) {
    if (!isCustomKey(key)) continue;
    const val = stripExcelFormula((row[index] ?? '').trim()).replace(/\s+/g, ' ');
    if (val) out[key] = val;
  }
  return out;
}

function importGuestFromValue(value: (...names: string[]) => string): IncomingGuest | null {
  // Strip Excel ="..." formula prefix that Excel adds to text cells to prevent
  // them being interpreted as numbers. parseCsv leaves the leading = behind.
  const v = (...names: string[]) => stripExcelFormula(value(...names));
  const explicitName = v('page_name', 'name', 'full_name');
  const name = explicitName
    || [v('first_name', 'rsvp_custom_first_name'), v('last_name', 'rsvp_custom_last_name')].filter(Boolean).join(' ')
    || v('zh_hant_name', 'zh_hans_name');
  const rawId = parseImportId(value('id')); // parseImportId handles = prefix itself
  if (!name && !rawId && !v('contact_id', 'contact')) return null;
  const rawColor = v('color_tag', 'color');
  const color = normalizeAssignableColor(rawColor);
  if (color === null) throw new ImportValidationError(`Unknown color tag “${rawColor}”.`);
  const rawNotSend = v('not_send');
  const notSend = importSwitch(rawNotSend);
  if (notSend === null) throw new ImportValidationError(`Unknown not_send value “${rawNotSend}” (use yes or no).`);
  // Raw values only — an absent/blank column must stay blank so it never counts
  // as a change against an existing guest. Defaults are applied on create.
  const values: Record<string, string> = {
    zh_hant_name: v('zh_hant_name'),
    zh_hans_name: v('zh_hans_name'),
    source_no: v('source_no', 'rsvp_custom_source_no', 'rsvp-custom-source-no'),
    no: v('no'),
    contact: v('contact_id', 'contact'),
    first_name: v('first_name', 'rsvp_custom_first_name'),
    display_name: v('display_name'),
    bio: v('bio'),
    last_name: v('last_name', 'rsvp_custom_last_name'),
    email: v('email', 'primary_email'),
    phone: v('phone', 'mobile'),
    organization: v('organization', 'company', 'rsvp_custom_referral_organization'),
    job_title: v('job_title', 'title'),
    plus_guests: v('plus_guests'),
    status: normalizeStatus(v('status', 'rsvp_status')) ?? '',
    prefer_language: v('prefer_language', 'language'),
    color_tag: color,
    cc: v('cc', 'cc_email'),
    remarks: v('remarks', 'notes'),
    paired_qrcode: v('paired_qrcode', 'paired_qr_code', 'badge_qrcode', 'badge_qr_code', 'rfid_badge_qrcode'),
    prefix: v('prefix'),
    nationality: v('nationality'),
    wechat: v('wechat'),
    picture: v('picture'),
    not_send: notSend,
    max_main_checkin: v('max_main_checkin'),
    total_guests: v('total_guests'),
    primary_guest: v('primary_guest'),
    checkin_remark: v('checkin_remark'),
    qrcode_remark: v('qrcode_remark'),
    qrcode_label: v('qrcode_label'),
  };
  const plusOneLabels = PLUS_ONE_LABEL_COLUMNS.map((column) => v(column));
  while (plusOneLabels.length && !plusOneLabels[plusOneLabels.length - 1]) plusOneLabels.pop();
  const checkin = importedCheckin(
    v('checkin_status', 'rsvp_custom_checkin_status'),
    v('checkin_date', 'rsvp_custom_checkin_date'),
    v('checkin_message', 'rsvp_custom_checkin_message'),
  );
  return { id: rawId, name, explicitName, values, custom: {}, checkin: checkin ?? undefined, plusOneLabels: plusOneLabels.length ? plusOneLabels : undefined };
}

/** Legacy per-companion badge label columns, in plus-guest order. */
const PLUS_ONE_LABEL_COLUMNS = ['plus_one_qrcode_label', 'plus_one_2_qrcode_label', 'plus_one_3_qrcode_label', 'plus_one_4_qrcode_label'];

/** Export header for the plus-guest badge label at `index` (legacy names; see PLUS_ONE_LABEL_COLUMNS). */
function plusOneLabelHeader(index: number): string {
  return index === 0 ? 'plus_one_qrcode_label' : `plus_one_${index + 1}_qrcode_label`;
}

function plusOneLabels(lect: Record<string, unknown>): string[] {
  return items(lect, 'plus_one_qrcode').map((item) => attr(item, 'label'));
}

/** Import cell → stored switch value ('yes'/'no'), '' when blank, null when unrecognised. */
function importSwitch(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return '';
  if (['true', 'yes', '1', 'on'].includes(normalized)) return 'yes';
  if (['false', 'no', '0', 'off'].includes(normalized)) return 'no';
  return null;
}

/** Fallback identity key after explicit Source No./number/ID/contact matching. */
export function guestMatchKey(name: string, email: string): string {
  const normalizedEmail = email.trim().toLowerCase();
  // Collapse internal whitespace (including newlines from multi-line CSV cells) so
  // the key is stable regardless of how the CMS normalises the stored page name.
  const normalizedName = name.trim().replace(/\s+/g, ' ').toLowerCase();
  return normalizedEmail ? `email:${normalizedEmail}` : `name:${normalizedName}`;
}

function incomingToCreateInput(guest: IncomingGuest, home: GuestHome, contact: string): CmsPageInput {
  const fields = new Map(Object.entries(guest.createDefaults ?? {}));
  for (const [key, value] of Object.entries(guest.values)) if (value) fields.set(key, value);
  if (contact) fields.set('contact', contact);
  if (!fields.get('plus_guests')) fields.set('plus_guests', '0');
  if (!fields.get('status')) fields.set('status', 'to be invited');
  const input = guestPageInput(guest.name, fields, home);
  if (guest.id) input.id = guest.id;
  if (guest.checkin) input.lect = { ...input.lect, checkin: guest.checkin };
  if (guest.plusOneLabels) input.lect = { ...input.lect, plus_one_qrcode: guest.plusOneLabels.map((label) => ({ label })) };
  if (Object.keys(guest.custom).length) input.lect = { ...input.lect, ...guest.custom };
  return input;
}

/** Lect fragment to PUT for one changed field (host partial-merges it). */
function updateLectFragment(field: string, value: string): Record<string, unknown> {
  return field === 'last_name' || field === 'first_name' ? { [field]: { en: value } } : { [field]: value };
}

interface ImportRow {
  name: string;
  email: string;
  state: 'new' | 'update' | 'unchanged';
  changes: Array<{ label: string; from: string; to: string; add: boolean; date?: boolean }>;
}

function importCheckinChanges(checkin: Array<Record<string, string>>): ImportRow['changes'] {
  const { status, date, message } = checkin[0];
  const changes: ImportRow['changes'] = [{ label: 'Check-in', from: '', to: status, add: true }];
  if (date) changes.push({ label: 'Check-in date', from: '', to: date, add: true, date: true });
  if (message) changes.push({ label: 'Check-in message', from: '', to: message, add: true });
  return changes;
}

interface ImportPlan {
  create: CmsPageInput[];
  update: Array<{ id: number; name?: string; lect: Record<string, unknown> }>;
  rows: ImportRow[];
}

/** Fields the import would add/change on `existing` to match `guest`, plus the PUT lect. */
function diffGuest(guest: IncomingGuest, existing: CmsPage): { lect: Record<string, unknown>; changes: ImportRow['changes'] } {
  const current = guestValues(existing);
  const lect: Record<string, unknown> = {};
  const changes: ImportRow['changes'] = [];
  for (const field of IMPORT_FIELDS) {
    const raw = guest.values[field] ?? '';
    if (!raw) continue; // never blank out an existing value
    // Normalize scalar whitespace, but keep bio paragraphs intact across re-imports.
    // Bios retain their authored paragraphs.
    const normalize = (value: string): string => field === 'bio' ? value.trim() : value.trim().replace(/\s+/g, ' ');
    const next = normalize(raw);
    const prev = normalize(current[field] ?? '');
    if (next === prev) continue;
    Object.assign(lect, updateLectFragment(field, next));
    changes.push({ label: IMPORT_FIELD_LABELS[field], from: prev, to: next, add: prev === '' });
  }
  for (const [key, next] of Object.entries(guest.custom)) {
    if (!next) continue;
    const prev = attr(existing.lect, key).trim().replace(/\s+/g, ' ');
    if (next === prev) continue;
    lect[key] = next;
    changes.push({ label: importCustomLabel(key), from: prev, to: next, add: prev === '' });
  }
  if (guest.checkin && checkins(existing.lect).length === 0) {
    lect.checkin = guest.checkin;
    changes.push(...importCheckinChanges(guest.checkin));
  }
  if (guest.plusOneLabels) {
    // Blank cells keep the stored label; the whole array is PUT because the
    // host merges lect at the top level only. Other per-companion keys survive.
    const stored = items(existing.lect, 'plus_one_qrcode');
    const length = Math.max(stored.length, guest.plusOneLabels.length);
    const next: Array<Record<string, unknown>> = [];
    let changed = false;
    for (let index = 0; index < length; index += 1) {
      const prev = attr(stored[index] ?? {}, 'label').trim();
      const label = (guest.plusOneLabels[index] ?? '').trim().replace(/\s+/g, ' ') || prev;
      next.push({ ...(stored[index] ?? {}), label });
      if (label !== prev) {
        changed = true;
        changes.push({ label: `Plus guest ${index + 1} QR code label`, from: prev, to: label, add: prev === '' });
      }
    }
    if (changed) lect.plus_one_qrcode = next;
  }
  return { lect, changes };
}

/**
 * Matches list-scoped explicit identities first, then compatible email/name candidates and builds the create/update plan plus per-row diffs. Shared by the
 * preview (display) and the confirm (apply) so both see the same classification.
 *
 * Each existing guest is matched at most once, and within a group sharing a key
 * an exact (zero-diff) guest is preferred — so re-importing the same file is
 * idempotent even when the source has duplicate emails (which create one guest
 * per row on the first import).
 */
function classifyImport(incoming: IncomingGuest[], existingGuests: CmsPage[], home: GuestHome, contacts?: Map<string, CmsPage>): ImportPlan {
  const existingByKey = new Map<string, CmsPage[]>();
  for (const guest of existingGuests) {
    const values = guestValues(guest);
    const key = guestMatchKey(values.name, values.email);
    const bucket = existingByKey.get(key);
    if (bucket) bucket.push(guest);
    else existingByKey.set(key, [guest]);
  }

  const create: CmsPageInput[] = [];
  const update: ImportPlan['update'] = [];
  validateSourceNumbers(incoming);
  const explicitMatch = guestIdentityMatcher(existingGuests, contacts);
  const hidden = existingGuests.some(isHiddenPerson);
  const used = new Set<number>();
  const rows = incoming.map((guest): ImportRow => {
    const explicit = explicitMatch(guest);
    if (explicit && used.has(explicit.id)) throw new ImportValidationError(`Guest ${explicit.id} is identified by multiple import rows.`);
    const source = incomingSourceNo(guest);
    const linked = contacts?.get(guest.values.contact);
    const contact = linked && home.uuids ? nameOf(linked, true) : guest.values.contact;
    const email = guest.values.email || guest.createDefaults?.email || '';
    // A file exported while people were hidden holds `***`, which would match any hidden guest.
    if (!explicit && (isHiddenValue(guest.name) || isHiddenValue(email))) {
      throw new ImportValidationError('A row has *** instead of a name or email, and no guest on this list has its guest ID or Source No. Add the real name and email, then import again.');
    }
    const candidates = explicit ? [explicit] : (existingByKey.get(guestMatchKey(guest.name, email)) ?? []).filter(candidate => !used.has(candidate.id) && (!source || !storedSourceNo(candidate.lect) || source === storedSourceNo(candidate.lect)));
    if (!candidates || !candidates.length) {
      if (!guest.name) throw new ImportValidationError(`Guest ID ${guest.id} was not found in this guest list.`);
      // A row with none of these can only match by name or email. If those are hidden,
      // it would be added again on every pass.
      if (hidden && !guest.id && !source && !guest.values.no && !guest.values.contact) {
        throw new ImportValidationError('The CMS hides guest names and emails from the Events plugin, so rows cannot be matched to the guests already on this list. Give every row a guest ID or a Source No., then import again.');
      }
      const input = incomingToCreateInput(guest, home, contact);
      create.push(input);
      const changes: ImportRow['changes'] = [];
      const add = (label: string, value: string) => {
        if (value) changes.push({ label, from: '', to: value, add: true });
      };
      if (input.id) add('Guest ID', String(input.id));
      add('Contact', guest.values.contact);
      for (const field of IMPORT_FIELDS) {
        if (field === 'email') continue; // Email has its own column.
        const value = field === 'first_name' || field === 'last_name' ? localized(input.lect!, field) : attr(input.lect!, field);
        add(IMPORT_FIELD_LABELS[field], value);
      }
      guest.plusOneLabels?.forEach((label, index) => add(`Plus guest ${index + 1} QR code label`, label));
      for (const [key, value] of Object.entries(guest.custom)) add(importCustomLabel(key), value);
      if (guest.checkin) changes.push(...importCheckinChanges(guest.checkin));
      return { name: guest.name, email, state: 'new', changes };
    }

    // Prefer an existing guest that needs no change; else update the first.
    let index = candidates.findIndex(candidate => candidate.name.trim() === guest.name.trim() && diffGuest(guest, candidate).changes.length === 0);
    if (index === -1) index = candidates.findIndex((candidate) => diffGuest(guest, candidate).changes.length === 0);
    if (index === -1) index = 0;
    const [match] = candidates.splice(index, 1);
    used.add(match.id);
    const { lect, changes } = diffGuest(guest, match);
    const renamed = guest.explicitName && guest.explicitName.trim() !== match.name.trim();
    if (renamed) {
      lect.name = { en: guest.explicitName };
      changes.push({ label: 'Page name', from: match.name, to: guest.explicitName, add: false });
    }
    if (guest.values.contact && !guestContactId(match)) {
      lect.contact_id = contact;
      lect._pointers = { ...(match.lect._pointers as Record<string, unknown> ?? {}), contact };
      changes.push({ label: 'Contact', from: '', to: guest.values.contact, add: true });
    }
    if (changes.length) update.push({ id: match.id, ...(renamed ? { name: guest.explicitName } : {}), lect });
    return { name: match.name, email: attr(match.lect, 'email'), state: changes.length ? 'update' : 'unchanged', changes };
  });

  return { create, update, rows };
}

/**
 * A create carried a CSV `id` that is already taken in the CMS (or repeated in
 * the file). Surfaced as its own type so the confirm handlers can offer
 * "assign new IDs" instead of dumping the raw batch error in the error panel.
 */
class ImportIdConflictError extends Error {
  constructor(public readonly guestName: string, public readonly requestedId: number | undefined) {
    super(`id_conflict${requestedId ? `:${requestedId}` : ''}`);
  }
}

async function createImportedGuestBatch(cms: CmsClient, inputs: CmsPageInput[], assignNewIds = false): Promise<void> {
  if (!inputs.length) return;
  if (inputs.length === 1) {
    try {
      await cms.create(inputs[0]);
    } catch (error) {
      if (!(error instanceof CmsApiError) || error.code !== 'id_conflict' || inputs[0].id === undefined) throw error;
      if (!assignNewIds) throw new ImportIdConflictError(inputs[0].name ?? '', inputs[0].id);
      await cms.create({ ...inputs[0], id: undefined });
    }
    return;
  }

  try {
    const result = await cms.batchCreate(inputs);
    if (result.errors.length) {
      // Rows the host did not reject were created by the call above; only the
      // errored ones are outstanding.
      const conflicts = result.errors.filter((entry) => entry.error === 'id_conflict');
      const other = result.errors.find((entry) => entry.error !== 'id_conflict');
      if (other) throw new CmsApiError(400, `batch_item_${other.index}:${other.error}`, 'POST', '/pages/batch');
      if (!assignNewIds) {
        const first = inputs[conflicts[0].index];
        throw new ImportIdConflictError(first?.name ?? '', first?.id);
      }
      await createImportedGuestBatch(cms, conflicts.map((entry) => ({ ...inputs[entry.index], id: undefined })));
    }
  } catch (error) {
    if (error instanceof CmsApiError && shouldSplitImportBatch(error)) {
      const midpoint = Math.ceil(inputs.length / 2);
      await createImportedGuestBatch(cms, inputs.slice(0, midpoint), assignNewIds);
      await createImportedGuestBatch(cms, inputs.slice(midpoint), assignNewIds);
      return;
    }
    throw error;
  }
}

function shouldSplitImportBatch(error: CmsApiError): boolean {
  return error.path === '/pages/batch' && [429, 500, 502, 503, 504].includes(error.status);
}

/**
 * One confirm pass over an import plan. Confirm re-parses and re-classifies
 * the CSV every pass, and classify is idempotent (rows already applied come
 * back as `unchanged`), so a pass that stops early loses nothing: the progress
 * page resubmits the same CSV and the next pass continues from wherever this
 * one stopped. `capped` flips when the runtime subrequest cap fired before the
 * budget estimate did — after that no further host call can succeed, but a
 * redirect/progress response needs none.
 */
class ImportPass {
  created = 0;
  updated = 0;
  listsCreated = 0;
  spent = 0;
  capped = false;
  /** `startedAt`: when the request arrived, so the reads before the writes count too. */
  constructor(private readonly startedAt = Date.now()) {}

  /** Out of budget. The time limit only applies after a write, so every pass can progress. */
  get done(): boolean {
    return this.capped
      || this.spent >= IMPORT_PASS_WRITE_BUDGET
      || (this.spent > 0 && Date.now() - this.startedAt >= IMPORT_PASS_TIME_BUDGET_MS);
  }

  get progressed(): boolean {
    return this.created + this.updated + this.listsCreated > 0;
  }
}

/** The runtime's per-invocation subrequest cap; thrown by fetch itself, so no request went out. */
function isSubrequestLimitError(error: unknown): boolean {
  return error instanceof Error && /too many subrequests/i.test(error.message);
}

/**
 * Applies as much of one classify plan as the pass budget allows — creates
 * first, then lect-only updates (both batched), then renames one by one —
 * and reports what this call actually wrote. Hitting the runtime subrequest cap marks the pass capped
 * instead of crashing the request; everything already written stays written.
 */
async function applyImportPlan(
  cms: CmsClient,
  pass: ImportPass,
  creates: CmsPageInput[],
  updates: ImportPlan['update'],
  assignNewIds = false,
): Promise<{ created: number; updated: number }> {
  const result = { created: 0, updated: 0 };
  try {
    for (const chunk of chunks(creates, IMPORT_CREATE_BATCH)) {
      if (pass.done) return result;
      pass.spent += 1;
      await createImportedGuestBatch(cms, chunk, assignNewIds);
      result.created += chunk.length;
      pass.created += chunk.length;
    }
    // The batch route merges lect only, so a page-name change still needs its own PUT.
    for (const chunk of chunks(updates.filter(entry => !entry.name), IMPORT_UPDATE_BATCH)) {
      if (pass.done) return result;
      pass.spent += 1;
      await cms.batchUpdate(chunk.map(entry => ({ id: entry.id, lect: entry.lect })));
      result.updated += chunk.length;
      pass.updated += chunk.length;
    }
    for (const entry of updates.filter(entry => entry.name)) {
      if (pass.done) return result;
      pass.spent += 1;
      await cms.update(entry.id, { name: entry.name, lect: entry.lect });
      result.updated += 1;
      pass.updated += 1;
    }
  } catch (error) {
    if (!isSubrequestLimitError(error)) throw error;
    pass.capped = true;
  }
  return result;
}

/**
 * Shown when a confirm pass ran out of budget with work left. Carries the upload
 * reference and mode back in a form that auto-resubmits to the same confirm URL while
 * the pass is making progress; a pass that wrote nothing (e.g. the overhead
 * reads alone exhausted the runtime cap) renders a manual retry instead, so a
 * stuck import can never auto-loop.
 */
function importProgressView(views: Fetcher, jsonOnly: boolean, data: {
  heading: string;
  confirmAction: string;
  backHref: string;
  source: GuestImportFormSource;
  mode: string;
  pass: ImportPass;
  remainingLabel: string;
  assignNewIds: boolean;
}): Promise<Response> {
  return adminView(views, 'Importing guests…', 'guest-import-progress', {
    heading: data.heading,
    confirmAction: data.confirmAction,
    backHref: data.backHref,
    ...data.source,
    mode: data.mode,
    assignNewIds: data.assignNewIds ? '1' : '',
    createdCount: data.pass.created,
    updatedCount: data.pass.updated,
    remainingLabel: data.remainingLabel,
    auto: data.pass.progressed,
  }, jsonOnly);
}

/**
 * Shown when a create asked for a CSV `id` the CMS already uses. The retry
 * button resubmits the same import with `assign_new_ids=1`, which lets the host
 * generate fresh ids for just the conflicting rows (rows whose id is free
 * still keep it).
 */
function importIdConflictView(views: Fetcher, jsonOnly: boolean, error: ImportIdConflictError, data: {
  heading: string;
  confirmAction: string;
  backHref: string;
  source: GuestImportFormSource;
  mode: string;
}): Promise<Response> {
  return adminView(views, 'Import ID conflict', 'guest-import-conflict', {
    heading: data.heading,
    confirmAction: data.confirmAction,
    backHref: data.backHref,
    ...data.source,
    mode: data.mode,
    guestName: error.guestName,
    requestedId: error.requestedId ? String(error.requestedId) : '',
  }, jsonOnly);
}

/**
 * Step 1 of import: parse the CSV, classify each row against the list (new /
 * update-with-diff / unchanged), and render the preview before any CMS writes.
 * Confirm re-parses the source and re-classifies it against the current list.
 */
async function previewImportGuests(request: Request, cms: CmsClient, views: Fetcher, listId: number, source: GuestImportSource, jsonOnly = false): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const file = form.get('file') as unknown;
  if (!file || typeof (file as { text?: unknown }).text !== 'function') {
    return redirect(`${ADMIN_BASE}/rsvp/${listId}/import`);
  }

  const csv = guestUploadCsv(await source.readWorkbook(file as File), false);
  const incoming = await resolveImportContacts(cms, parseImportRows(csv));
  if (!incoming.length) {
    return adminView(views, `Import guests — ${context.list.name}`, 'guest-import', {
      eventName: context.event?.name ?? 'Event',
      listName: context.list.name,
      listHref: `${ADMIN_BASE}/rsvp/${listId}`,
      action: `${ADMIN_BASE}/rsvp/${listId}/import`,
      error: 'No guests with a name were found in that file.',
    }, jsonOnly);
  }

  const existingGuests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  const home = guestHome(await cms.takesUuids(), context.list, context.event);
  const plan = classifyImport(incoming, existingGuests, home, await importContactNames(cms, incoming, existingGuests, home.uuids));

  return adminView(views, `Preview import — ${context.list.name}`, 'guest-import-preview', {
    eventName: context.event?.name ?? 'Event',
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    importHref: `${ADMIN_BASE}/rsvp/${listId}/import`,
    confirmAction: `${ADMIN_BASE}/rsvp/${listId}/import/confirm`,
    total: plan.rows.length,
    newCount: plan.create.length,
    updateCount: plan.update.length,
    unchangedCount: plan.rows.filter((row) => row.state === 'unchanged').length,
    guests: plan.rows,
    ...await source.stage(csv),
    limitWarning: await importLimitWarning(cms, listId, plan.create.length),
    creditWarning: await importCreditWarning(cms, plan.create.length),
  }, jsonOnly);
}

/**
 * Pre-confirm warning when the planned creates would cost more credits than
 * the acting user has (guests are priced by the host via the manifest
 * `import_guest` cost — free unless an admin sets a price). Best-effort UX:
 * the host charges/rejects on confirm regardless.
 */
async function importCreditWarning(cms: CmsClient, toCreate: number): Promise<string> {
  if (!toCreate || !cms.hasActingUser) return '';
  try {
    const info = await cms.credits();
    const price = info.credits.find((credit) => credit.key === 'import_guest')?.value ?? 0;
    if (price > 0 && info.balance !== null && price * toCreate > info.balance) {
      return `Importing ${toCreate} new guests costs ${price * toCreate} credits but you have ${info.balance}. Confirming will fail — reduce the file or ask an administrator to top up your credits.`;
    }
  } catch {
    // Billing display is optional; the host still charges on confirm.
  }
  return '';
}

/**
 * Pre-confirm warning when the planned creates would cross a host-configured
 * guest quota (Plugins → Limits). Best-effort UX only: the host enforces on
 * confirm regardless, rejecting the whole batch — so warn here, before the
 * user clicks through. A failed lookup never blocks the preview.
 */
async function importLimitWarning(cms: CmsClient, listId: number, toCreate: number): Promise<string> {
  if (!toCreate) return '';
  try {
    for (const limit of await cms.limits({ pointerValue: listId })) {
      if (limit.page_type !== 'guest' || limit.value === null || limit.usage === null) continue;
      if (limit.usage + toCreate > limit.value) {
        const room = Math.max(limit.value - limit.usage, 0);
        return `${limit.label}: ${limit.usage} of ${limit.value} in use, but this import adds ${toCreate} new guests and only ${room} more fit. Confirming will fail — reduce the file or ask an administrator to raise the limit.`;
      }
    }
  } catch {
    // Quota display is optional; enforcement stays host-side.
  }
  return '';
}

/**
 * Step 2 of import: reload and re-parse the reviewed CSV, re-classify it
 * against the list's current guests, and apply per the chosen mode —
 * `new_only`, `update_only`, or `new_and_update`. Creates run in adaptive small
 * batches so normal imports are fast while oversized CMS requests split down on
 * transient host pressure; updates are applied per guest. Re-deriving server-side
 * keeps the round-trip body small and means the client can't smuggle writes to
 * other pages.
 */
async function confirmImportGuests(request: Request, cms: CmsClient, views: Fetcher, listId: number, source: GuestImportSource, jsonOnly = false): Promise<Response> {
  const startedAt = Date.now();
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const form = await request.formData();
  const mode = formText(form, 'mode') || 'new_and_update';
  const { csv, fields } = await source.load(form);
  const assignNewIds = formText(form, 'assign_new_ids') === '1';
  const incoming = await resolveImportContacts(cms, parseImportRows(csv));
  if (!incoming.length) return redirect(`${ADMIN_BASE}/rsvp/${listId}/import`);

  const existingGuests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  const home = guestHome(await cms.takesUuids(), context.list, context.event);
  const plan = classifyImport(incoming, existingGuests, home, await importContactNames(cms, incoming, existingGuests, home.uuids));
  const creates = mode !== 'update_only' ? plan.create : [];
  const updates = mode !== 'new_only' ? plan.update : [];

  const heading = `${context.list.name} · ${context.event?.name ?? 'Event'}`;
  const confirmAction = `${ADMIN_BASE}/rsvp/${listId}/import/confirm`;
  const backHref = `${ADMIN_BASE}/rsvp/${listId}`;

  const pass = new ImportPass(startedAt);
  let applied;
  try {
    applied = await applyImportPlan(cms, pass, creates, updates, assignNewIds);
  } catch (error) {
    if (!(error instanceof ImportIdConflictError)) throw error;
    return importIdConflictView(views, jsonOnly, error, { heading, confirmAction, backHref, source: fields, mode });
  }
  const remaining = creates.length - applied.created + (updates.length - applied.updated);
  if (!remaining) return redirect(backHref);

  return importProgressView(views, jsonOnly, {
    heading,
    confirmAction,
    backHref,
    source: fields,
    mode,
    assignNewIds,
    pass,
    remainingLabel: `${remaining} record(s) left`,
  });
}

/**
 * Identical-copy duplicate groups. Only rows that agree on the name AND every
 * imported + custom field group together — legitimate same-email guests with
 * different names (or any real difference) never match. Within a group, rows
 * with activity (a check-in, a response, or a registration link) are always
 * kept — that id was used in the field (QR scans, signed RSVP links); with no
 * activity anywhere the lowest id (the original) survives.
 */
function findDuplicateGuests(guests: CmsPage[]): { total: number; groups: Array<{ name: string; email: string; copies: number; remove: CmsPage[] }> } {
  const byFingerprint = new Map<string, CmsPage[]>();
  for (const guest of guests) {
    const values = guestValues(guest);
    const custom = Object.keys(guest.lect)
      .filter((key) => /^(rsvp-custom-|rsvp_custom_)/.test(key))
      .sort()
      .map((key) => [key, attr(guest.lect, key)]);
    const fingerprint = JSON.stringify([
      values.name.trim().toLowerCase(),
      ...IMPORT_FIELDS.map((field) => values[field] ?? ''),
      custom,
    ]);
    const bucket = byFingerprint.get(fingerprint);
    if (bucket) bucket.push(guest);
    else byFingerprint.set(fingerprint, [guest]);
  }

  const groups: Array<{ name: string; email: string; copies: number; remove: CmsPage[] }> = [];
  let total = 0;
  for (const bucket of byFingerprint.values()) {
    if (bucket.length < 2) continue;
    const sorted = [...bucket].sort((a, b) => a.id - b.id);
    const active = sorted.filter((guest) =>
      checkins(guest.lect).length > 0
      || items(guest.lect, 'response').length > 0
      || attr(guest.lect, 'registration_ref') !== '');
    const keepIds = new Set((active.length ? active : [sorted[0]]).map((guest) => guest.id));
    const remove = sorted.filter((guest) => !keepIds.has(guest.id));
    if (!remove.length) continue;
    total += remove.length;
    const values = guestValues(sorted[0]);
    groups.push({ name: values.name, email: values.email, copies: sorted.length, remove });
  }
  return { total, groups };
}

/** Hidden guests all look alike, so different people would be removed as copies. */
const HIDDEN_DUPLICATES = `Duplicates cannot be found: the CMS hides guest names and emails from the Events plugin. ${SHOW_PEOPLE}`;

/**
 * GET /rsvp/:id/dedupe — shows what a cleanup would remove before touching
 * anything. Exists because the pre-pagination import re-created the unfetched
 * tail of >500-guest lists on every pass, mass-producing identical copies.
 */
async function previewGuestDedupe(cms: CmsClient, views: Fetcher, listId: number, jsonOnly = false): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const guests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  if (guests.some(isHiddenPerson)) return listFlash(listId, HIDDEN_DUPLICATES);
  const { total, groups } = findDuplicateGuests(guests);
  return adminView(views, `Remove duplicates — ${context.list.name}`, 'guest-dedupe', {
    eventName: context.event?.name ?? 'Event',
    listName: context.list.name,
    listHref: `${ADMIN_BASE}/rsvp/${listId}`,
    action: `${ADMIN_BASE}/rsvp/${listId}/dedupe`,
    guestCount: guests.length,
    duplicateCount: total,
    groupCount: groups.length,
    groups: groups.slice(0, 200).map((group) => ({
      name: group.name,
      email: group.email,
      copies: group.copies,
      removing: group.remove.length,
    })),
    moreGroups: Math.max(0, groups.length - 200),
  }, jsonOnly);
}

/**
 * POST: soft-deletes the identical copies (host batch delete moves them to
 * trash, so this is recoverable) in budgeted batches; a huge cleanup that
 * outruns the pass budget reports how many are left for another click.
 */
async function applyGuestDedupe(cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  const guests = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  if (guests.some(isHiddenPerson)) return listFlash(listId, HIDDEN_DUPLICATES);
  const { total, groups } = findDuplicateGuests(guests);
  const ids = groups.flatMap((group) => group.remove.map((guest) => guest.id));

  let removed = 0;
  let spent = 0;
  try {
    for (const chunk of chunks(ids, 100)) {
      if (spent >= IMPORT_PASS_WRITE_BUDGET) break;
      spent += 1;
      await cms.batchRemove(chunk);
      removed += chunk.length;
    }
  } catch (error) {
    if (!isSubrequestLimitError(error)) throw error;
  }

  const remaining = total - removed;
  const message = remaining > 0
    ? `Removed ${removed} duplicate guest(s); ${remaining} left — run Remove duplicates again`
    : `Removed ${removed} duplicate guest(s)`;
  return redirect(`${ADMIN_BASE}/rsvp/${listId}?flash=${encodeURIComponent(message)}`);
}

async function exportGuests(cms: CmsClient, listId: number): Promise<Response> {
  const context = await guestListContext(cms, listId);
  if (!context) return new Response('not found', { status: 404 });
  await chargeCreditAction(cms, 'export_guests', 1, { entityType: 'mail_list', entityId: listId });
  const pages = await cms.listAll('guest', { pointer: { key: 'mail_list', value: listId } });
  const customHeaders = guestExportCustomHeaders(pages);
  const plusOneCount = guestExportPlusOneCount(pages);
  const headers = ['id', 'name', 'first_name', 'last_name', 'display_name', 'bio', 'email', 'phone', 'organization', 'job_title', 'plus_guests', 'status', 'prefer_language', 'cc', 'remarks', 'paired_qrcode', 'checked_in', 'source_no', ...guestExportExtraHeaders(plusOneCount), ...customHeaders];
  const rows = pages.map((guest) => {
    const values = guestValues(guest);
    const customValues = guestExportCustomValues(guest);
    const names = guestExportNames(guest);
    return [
      String(guest.id),
      values.name, names.first_name, names.last_name, values.display_name, values.bio, values.email, values.phone, values.organization, values.job_title,
      values.plus_guests, values.status, values.prefer_language, values.cc, values.remarks, values.paired_qrcode,
      checkins(guest.lect).length ? 'yes' : 'no', values.source_no,
      ...guestExportExtraValues(guest, values, plusOneCount),
      ...customHeaders.map((header) => customValues[header] ?? ''),
    ];
  });
  const csv = [headers, ...rows].map((row) => row.map(csvValue).join(',')).join('\n');
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${safeFilename(context.list.name)}-guests.csv"`,
    },
  });
}

/**
 * Exports every guest across all of an event's lists as a single CSV (one row
 * per guest, with the originating list name). The legacy app produced a
 * multi-sheet workbook; a flat CSV with a `guest_list_name` column (the legacy
 * CSV's name, which the event import reads back) is the equivalent.
 */
export async function exportEventGuests(cms: CmsClient, eventId: number): Promise<Response> {
  const event = await cms.get(eventId);
  if (event.page_type !== 'event') return new Response('not found', { status: 404 });
  await chargeCreditAction(cms, 'export_guests', 1, { entityType: 'event', entityId: eventId });

  const lists = await listByEvent(cms, 'mail_list', eventId);
  const groupedGuests = await guestsByMailList(cms, lists);
  const guestsByList = lists.map((list) => groupedGuests.get(String(list.id)) ?? []);

  const guests = guestsByList.flat();
  const customHeaders = guestExportCustomHeaders(guests);
  const plusOneCount = guestExportPlusOneCount(guests);
  const headers = ['id', 'guest_list_name', 'name', 'first_name', 'last_name', 'display_name', 'bio', 'email', 'phone', 'organization', 'job_title', 'plus_guests', 'status', 'prefer_language', 'cc', 'remarks', 'paired_qrcode', 'checked_in', 'source_no', ...guestExportExtraHeaders(plusOneCount), ...customHeaders];
  const rows: string[][] = [];
  lists.forEach((list, index) => {
    for (const guest of guestsByList[index] ?? []) {
      const values = guestValues(guest);
      const customValues = guestExportCustomValues(guest);
      const names = guestExportNames(guest);
      rows.push([
        String(guest.id),
        list.name, values.name, names.first_name, names.last_name, values.display_name, values.bio, values.email, values.phone, values.organization, values.job_title,
        values.plus_guests, values.status, values.prefer_language, values.cc, values.remarks, values.paired_qrcode,
        checkins(guest.lect).length ? 'yes' : 'no', values.source_no,
        ...guestExportExtraValues(guest, values, plusOneCount),
        ...customHeaders.map((header) => customValues[header] ?? ''),
      ]);
    }
  });

  const csv = [headers, ...rows].map((row) => row.map(csvValue).join(',')).join('\n');
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${safeFilename(event.name)}-all-guests.csv"`,
    },
  });
}

/**
 * Guest fields exported after the core columns, as [header, guestValues key].
 * Header names follow the legacy guest-list CSV so a file round-trips through
 * the import.
 */
const GUEST_EXPORT_EXTRA_FIELDS: Array<[string, string]> = [
  ['contact_id', 'contact'], ['no', 'no'], ['prefix', 'prefix'], ['zh_hant_name', 'zh_hant_name'], ['zh_hans_name', 'zh_hans_name'],
  ['nationality', 'nationality'], ['wechat', 'wechat'], ['picture', 'picture'], ['color_tag', 'color_tag'], ['not_send', 'not_send'],
  ['max_main_checkin', 'max_main_checkin'], ['total_guests', 'total_guests'], ['primary_guest', 'primary_guest'],
  ['checkin_remark', 'checkin_remark'], ['qrcode_remark', 'qrcode_remark'], ['qrcode_label', 'qrcode_label'],
];

function guestExportPlusOneCount(guests: CmsPage[]): number {
  return guests.reduce((count, guest) => {
    const labels = plusOneLabels(guest.lect);
    while (labels.length && !labels[labels.length - 1]) labels.pop();
    return Math.max(count, labels.length);
  }, 0);
}

function guestExportExtraHeaders(plusOneCount: number): string[] {
  return [...GUEST_EXPORT_EXTRA_FIELDS.map(([header]) => header), ...Array.from({ length: plusOneCount }, (_, index) => plusOneLabelHeader(index))];
}

function guestExportExtraValues(guest: CmsPage, values: Record<string, string>, plusOneCount: number): string[] {
  const labels = plusOneLabels(guest.lect);
  return [...GUEST_EXPORT_EXTRA_FIELDS.map(([, key]) => values[key] ?? ''), ...Array.from({ length: plusOneCount }, (_, index) => labels[index] ?? '')];
}

/**
 * Custom RSVP answers are normally copied to the guest's top-level lect, but
 * guests created before that behaviour can have them only in an eDM-scoped
 * `latest_response` snapshot. Keep the CSV round-trippable by using the
 * stored custom-field keys as columns and falling back to those snapshots.
 */
function guestExportCustomHeaders(guests: CmsPage[]): string[] {
  const headers = new Set<string>();
  for (const guest of guests) {
    for (const key of Object.keys(guestExportCustomValues(guest))) headers.add(key);
  }
  return [...headers].sort();
}

function guestExportCustomValues(guest: CmsPage): Record<string, string> {
  const values = latestResponseCustomValues(guest.lect.latest_response);
  for (const key of Object.keys(guest.lect)) {
    if (!isCustomKey(key)) continue;
    const value = attr(guest.lect, key);
    if (value) values[key] = value;
  }
  return values;
}

function latestResponseCustomValues(latestResponse: unknown): Record<string, string> {
  if (!latestResponse || typeof latestResponse !== 'object' || Array.isArray(latestResponse)) return {};

  const values: Record<string, string> = {};
  const timestamps = new Map<string, string>();
  for (const [source, snapshot] of Object.entries(latestResponse as Record<string, unknown>)) {
    // Accept the compact shape too, in case an older guest stored the answer
    // map directly rather than under an eDM id.
    if (isCustomKey(source) && typeof snapshot !== 'object') {
      const value = String(snapshot ?? '').trim();
      if (value) values[source] = value;
      continue;
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue;

    const answerMap = snapshot as Record<string, unknown>;
    const submittedAt = String(answerMap.submitted_at ?? '');
    for (const [key, answer] of Object.entries(answerMap)) {
      if (!isCustomKey(key)) continue;
      const value = String(answer ?? '').trim();
      if (!value || (timestamps.get(key) ?? '') > submittedAt) continue;
      values[key] = value;
      timestamps.set(key, submittedAt);
    }
  }
  return values;
}

async function guestListContext(cms: CmsClient, listId: number, includeLiveStatus = false): Promise<GuestListContext | null> {
  const list = includeLiveStatus ? await cms.getWithLiveStatus(listId) : await cms.get(listId);
  if (list.page_type !== 'mail_list') return null;
  // A list groups under its event by the `event` pointer, not its parent page.
  const eventId = await cms.idOf(pointer(list.lect, 'event'));
  if (!eventId) return { list, event: null, eventId: null };
  try {
    const event = await cms.get(eventId);
    return { list, event: event.page_type === 'event' ? event : null, eventId };
  } catch (error) {
    if (error instanceof CmsApiError && error.status === 404) return { list, event: null, eventId };
    throw error;
  }
}

function guestListRow(list: CmsPage, event?: CmsPage, access?: EventAdminAccess): Record<string, unknown> {
  const canDelete = access?.canDelete ?? true;
  const archived = eventIsArchived(event);
  return {
    name: list.name,
    eventName: event?.name ?? 'Unknown event',
    eventHref: event ? `${ADMIN_BASE}/events/${event.id}` : '',
    href: `${ADMIN_BASE}/rsvp/${list.id}`,
    canDelete: canDelete && !archived && !isAdhocList(list),
    deleteAction: canDelete && !archived && !isAdhocList(list) ? `${ADMIN_BASE}/rsvp/${list.id}/delete` : '',
    allowCheckin: attr(list.lect, 'allow_checkin') !== 'no',
  };
}

function guestEditHref(guestId: number | string, listId: number, returnTo = `${ADMIN_BASE}/rsvp/${listId}`): string {
  return `/admin/pages/${guestId}/edit?return_to=${encodeURIComponent(returnTo)}`;
}

function guestRow(guest: CmsPage, listId: number, edm: CmsPage | null, customField?: AdminCustomField | null, returnTo = '', searchQuery = '', access?: EventAdminAccess, readOnly = false, qualityRecord?: CmsPage): Record<string, unknown> {
  const canEdit = (access?.canEdit ?? true) && !readOnly;
  const canCheckIn = (access?.canCheckIn ?? true) && !readOnly;
  const canManageEmail = (access?.canManageEmail ?? true) && !readOnly;
  const values = guestValues(guest);
  const canRevealPii = access?.canRevealPii ?? false;
  const qualityEmailAddress = values.email;
  if (!canRevealPii) {
    values.email = '';
    values.phone = '';
    values.cc = '';
    values.wechat = '';
  }
  const attendance = guestAttendance(guest.lect);
  const plusGuests = plusGuestDetails(guest.lect);
  const quality = qualityDelivery(qualityRecord, emailQuality(qualityEmailAddress));
  const searchTextParts = [String(guest.id), values.name, values.last_name, values.email, values.phone];
  if (values.paired_qrcode) searchTextParts.push(values.paired_qrcode);
  searchTextParts.push(searchQuery);
  return {
    ...values,
    id: guest.id,
    hasEdm: edm !== null,
    returnTo,
    canEdit,
    canCheckIn,
    canManageEmail,
    editHref: canEdit ? guestEditHref(guest.id, listId) : '',
    qrHref: canCheckIn ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/qrcode` : '',
    statusAction: canEdit ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/status` : '',
    colorAction: canEdit ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/color` : '',
    statusClass: statusClass(values.status),
    statusColor: statusColor(values.status),
    searchText: searchTextVariants(searchTextParts),
    customFieldValue: canRevealPii && customField ? guestCustomFieldValue(guest, customField) : '',
    checkinAction: canCheckIn ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/checkin` : '',
    checkedIn: attendance.mainCheckedIn,
    attendanceLabel: attendance.totalCheckedIn > 0
      ? `${attendance.totalCheckedIn} of ${plusGuests.length + 1} checked in`
      : '',
    // EDM send/preview controls (only meaningful when the list has an EDM).
    emailQuality: quality,
    verificationStatus: qualityRecord ? qualityStatus(qualityRecord.lect) : '',
    canEmail: quality !== 'invalid',
    isGood: quality === 'good',
    isRisky: quality === 'risky',
    notSend: truthyAttr(guest.lect, 'not_send'),
    sent: edm ? guestWasSentEdm(guest, edm) : false,
    sendAction: canManageEmail && canRevealPii ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/send` : '',
    rsvpLinkAction: canManageEmail && canRevealPii && edm ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/rsvp-link` : '',
    previewAction: canManageEmail && canRevealPii ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guest.id}/preview` : '',
  };
}

function searchTextVariants(parts: string[]): string {
  const variants = new Set<string>();
  for (const part of parts) {
    for (const variant of chineseSearchVariants(part)) {
      variants.add(variant);
    }
  }
  return [...variants].join(' ');
}

function emptyGuestValues(): Record<string, string> {
  return {
    name: '', first_name: '', last_name: '', display_name: '', bio: '', prefix: '', zh_hant_name: '', zh_hans_name: '',
    picture: '', contact: '', email: '', phone: '', cc: '', organization: '', job_title: '', wechat: '',
    nationality: '', parent: '', primary_guest: '', not_send: '', plus_guests: '0',
    total_guests: '', max_main_checkin: '', status: 'to be invited', prefer_language: '', color_tag: '',
    remarks: '', checkin_remark: '', qrcode_remark: '', qrcode_label: '', rsvp_code: '', qrcode: '', paired_qrcode: '', barcode: '', no: '', source_no: '',
  };
}

function guestValues(guest: CmsPage): Record<string, string> {
  return {
    name: guest.name || localized(guest.lect, 'name'),
    display_name: attr(guest.lect, 'display_name'),
    bio: localized(guest.lect, 'bio'),
    first_name: localized(guest.lect, 'first_name'),
    last_name: localized(guest.lect, 'last_name'),
    prefix: attr(guest.lect, 'prefix'),
    zh_hant_name: attr(guest.lect, 'zh_hant_name'),
    zh_hans_name: attr(guest.lect, 'zh_hans_name'),
    picture: attr(guest.lect, 'picture'),
    contact: guestContactId(guest),
    email: attr(guest.lect, 'email'),
    phone: attr(guest.lect, 'phone'),
    cc: attr(guest.lect, 'cc'),
    organization: attr(guest.lect, 'organization'),
    job_title: attr(guest.lect, 'job_title'),
    wechat: attr(guest.lect, 'wechat'),
    nationality: attr(guest.lect, 'nationality'),
    parent: attr(guest.lect, 'parent'),
    primary_guest: String(pointer(guest.lect, 'primary_guest') || attr(guest.lect, 'primary_guest')).trim(),
    not_send: switchValue(guest.lect, 'not_send'),
    plus_guests: attr(guest.lect, 'plus_guests') || '0',
    total_guests: attr(guest.lect, 'total_guests'),
    max_main_checkin: attr(guest.lect, 'max_main_checkin'),
    status: guestStatus(guest),
    prefer_language: attr(guest.lect, 'prefer_language'),
    color_tag: guestColorTag(guest),
    remarks: attr(guest.lect, 'remarks'),
    checkin_remark: attr(guest.lect, 'checkin_remark'),
    qrcode_remark: attr(guest.lect, 'qrcode_remark'),
    rsvp_code: attr(guest.lect, 'rsvp_code'),
    qrcode_label: attr(guest.lect, 'qrcode_label'),
    qrcode: attr(guest.lect, 'qrcode'),
    paired_qrcode: attr(guest.lect, 'paired_qrcode') || attr(guest.lect, 'paired_qr_code'),
    barcode: attr(guest.lect, 'barcode'),
    source_no: storedSourceNo(guest.lect),
    no: attr(guest.lect, 'no'),
  };
}

export function guestContactId(guest: CmsPage): string {
  return String(pointer(guest.lect, 'contact') || attr(guest.lect, 'contact_id') || '').trim();
}

function truthyAttr(lect: Record<string, unknown>, key: string): boolean {
  return ['true', 'yes', '1', 'on'].includes(attr(lect, key).trim().toLowerCase());
}

function switchValue(lect: Record<string, unknown>, key: string): string {
  const value = attr(lect, key).trim().toLowerCase();
  if (['true', 'yes', '1', 'on'].includes(value)) return 'yes';
  if (['false', 'no', '0', 'off'].includes(value)) return 'no';
  return '';
}

function guestDetailFields(values: Record<string, string>, language: string): GuestFormField[] {
  return [
    guestFormField('name', 'Full name', values.name, 'textarea', { required: true, labelKey: 'events.views.guest_form.full_name' }),
    guestFormField('@display_name', 'Display name', values.display_name, 'text', { labelKey: 'events.views.guest_form.display_name' }),
    guestFormField('@bio', 'Bio', values.bio, 'textarea', { span: 'md:col-span-2', labelKey: 'events.views.guest_form.bio' }),
    guestFormField('@picture', 'Picture', values.picture, 'picture', { span: 'md:col-span-2', labelKey: 'events.views.guest_form.picture' }),
    guestFormField('@prefix', 'Prefix', values.prefix, 'text', { labelKey: 'events.views.guest_form.prefix' }),
    guestFormField('@prefer_language', 'Preferred language', values.prefer_language, 'select', {
      labelKey: 'events.views.guest_form.preferred_language',
      blankOption: true,
      blankLabel: 'Not set',
      blankLabelKey: 'events.views.guest_form.not_set',
      options: [
        { value: 'en', label: 'English', labelKey: 'events.views.guest_form.language_english', selected: values.prefer_language === 'en' },
        { value: 'zh-hant', label: '繁體中文', selected: values.prefer_language === 'zh-hant' },
        { value: 'zh-hans', label: '简体中文', selected: values.prefer_language === 'zh-hans' },
      ],
    }),
    guestFormField('@nationality', 'Nationality', values.nationality, 'text', { labelKey: 'events.views.guest_form.nationality' }),
    guestFormField('@organization', 'Organisation', values.organization, 'text', { labelKey: 'events.views.guest_form.organisation' }),
    guestFormField('@job_title', 'Job title', values.job_title, 'text', { labelKey: 'events.views.guest_form.job_title' }),
    guestFormField('@zh_hant_name', 'Traditional Chinese name', values.zh_hant_name, 'text', { labelKey: 'events.views.guest_form.traditional_chinese_name' }),
    guestFormField('@zh_hans_name', 'Simplified Chinese name', values.zh_hans_name, 'text', { labelKey: 'events.views.guest_form.simplified_chinese_name' }),
  ];
}

function guestContactFields(values: Record<string, string>): GuestFormField[] {
  return [
//    guestFormField('*contact', 'Source Contact ID', values.contact, 'page'),
    guestFormField('@email', 'Email', values.email, 'email', { labelKey: 'events.views.guest_form.email' }),
    guestFormField('@cc', 'CC email', values.cc, 'text', { labelKey: 'events.views.guest_form.cc_email' }),
    guestFormField('@phone', 'Phone', values.phone, 'text', { labelKey: 'events.views.guest_form.phone' }),
    guestFormField('@wechat', 'WeChat', values.wechat, 'text', { labelKey: 'events.views.guest_form.wechat' }),
  ];
}

function guestRsvpFields(values: Record<string, string>): GuestFormField[] {
  return [
    guestFormField('@status', 'Status', values.status, 'select', {
      labelKey: 'events.views.guest_form.status',
      options: GUEST_STATUSES.map((status) => ({
        value: status,
        label: status,
        labelKey: `events.views.guest_form.status_${status.replace(/\s+/g, '_')}`,
        selected: values.status === status,
      })),
    }),
    guestFormField('@not_send', 'Pause email sends', values.not_send, 'switch', { labelKey: 'events.views.guest_form.pause_email_sends' }),
    guestFormField('@plus_guests', 'Plus guests', values.plus_guests, 'number', { labelKey: 'events.views.guest_form.plus_guests' }),
    guestFormField('@total_guests', 'Total guests', values.total_guests, 'number', { labelKey: 'events.views.guest_form.total_guests' }),
    guestFormField('@max_main_checkin', 'Max main check-ins', values.max_main_checkin, 'number', { labelKey: 'events.views.guest_form.max_main_checkins' }),
    guestFormField('@color_tag', 'Color tag', values.color_tag, 'select', {
      blankOption: true,
      blankLabel: 'No color tag',
      labelKey: 'events.views.guest_form.color_tag',
      blankLabelKey: 'events.views.guest_form.no_color_tag',
      options: COLOR_TAGS.map((color) => ({ value: color, label: color, selected: values.color_tag === color })),
    }),
  ];
}

function guestNoteFields(values: Record<string, string>): GuestFormField[] {
  return [
    guestFormField('@remarks', 'Remarks', values.remarks, 'textarea', { span: 'md:col-span-2', labelKey: 'events.views.guest_form.remarks' }),
    guestFormField('@checkin_remark', 'Check-in remark', values.checkin_remark, 'textarea', { span: 'md:col-span-2', labelKey: 'events.views.guest_form.checkin_remark' }),
    guestFormField('@qrcode_label', 'Main guest QR label', values.qrcode_label, 'text', { labelKey: 'events.views.guest_form.main_qr_label' }),
    guestFormField('@qrcode_remark', 'QR code remark', values.qrcode_remark, 'textarea', { span: 'md:col-span-2', labelKey: 'events.views.guest_form.qr_code_remark' }),
  ];
}

function guestTicketFields(values: Record<string, string>): GuestFormField[] {
  return [
    guestFormField('@source_no', 'Source No.', values.source_no, 'text', { labelKey: 'events.views.guest_form.source_no' }),
    guestFormField('@rsvp_code', 'RSVP code', values.rsvp_code, 'text', { labelKey: 'events.views.guest_form.rsvp_code' }),
    guestFormField('@qrcode', 'Ticket QR code', values.qrcode, 'text', { labelKey: 'events.views.guest_form.ticket_qr_code', placeholder: 'Third-party QR code text', placeholderKey: 'events.views.guest_form.third_party_qr_code_text' }),
    guestFormField('@paired_qrcode', 'Paired badge QR code', values.paired_qrcode, 'text', { labelKey: 'events.views.guest_form.paired_badge_qr_code', placeholder: 'RFID badge QR code text', placeholderKey: 'events.views.guest_form.rfid_badge_qr_code_text' }),
    guestFormField('@barcode', 'Ticket barcode', values.barcode, 'text', { labelKey: 'events.views.guest_form.ticket_barcode', placeholder: 'Third-party Code128 barcode number', placeholderKey: 'events.views.guest_form.third_party_code128_barcode_number' }),
    guestFormField('@no', 'Guest number', values.no, 'text', { labelKey: 'events.views.guest_form.guest_number' }),
  ];
}

function guestFormField(
  inputName: string,
  label: string,
  value: string,
  type = 'text',
  options: Partial<Pick<GuestFormField, 'placeholder' | 'required' | 'options' | 'checked' | 'defaultValue' | 'span' | 'blankOption' | 'blankLabel' | 'labelKey' | 'placeholderKey' | 'blankLabelKey'>> = {},
): GuestFormField {
  const normalizedType = pageFieldType(type);
  return {
    name: inputName.replace(/^[@*.]/, '').split('|')[0],
    inputName,
    id: fieldId(inputName),
    label,
    labelKey: options.labelKey,
    type: normalizedType,
    templateName: workerPageFieldTemplate(normalizedType),
    value,
    placeholder: options.placeholder ?? '',
    placeholderKey: options.placeholderKey,
    blankOption: options.blankOption ?? false,
    blankLabel: options.blankLabel ?? '',
    blankLabelKey: options.blankLabelKey,
    required: options.required ?? false,
    options: options.options ?? [],
    checked: options.checked ?? false,
    defaultValue: options.defaultValue ?? '',
    span: options.span ?? '',
  };
}

function pageFieldType(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (['checkbox', 'select', 'radio', 'textarea', 'email', 'tel', 'date', 'time', 'number', 'url', 'switch', 'boolean', 'picture', 'page'].includes(normalized)) return normalized;
  return 'text';
}

function workerPageFieldTemplate(type: string): string {
  if ([
    'text',
    'email',
    'tel',
    'url',
    'number',
    'date',
    'time',
    'textarea',
    'select',
    'radio',
    'checkbox',
    'switch',
    'boolean',
    'picture',
    'page',
  ].includes(type)) return `snippets/pagefield/${type}/basic`;
  return '';
}

function fieldId(inputName: string): string {
  return `field_${Array.from(inputName)
    .map((char) => (/^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.charCodeAt(0).toString(16)}_`))
    .join('')}`;
}

function filterGuests(guests: CmsPage[], q: string, status?: GuestStatus, color = ''): CmsPage[] {
  return guests.filter((guest) => guestMatchesFilters(guest, q, status, color));
}

function guestMatchesFilters(guest: CmsPage, q: string, status?: GuestStatus, color = ''): boolean {
  if (status && guestStatus(guest) !== status) return false;
  if (color && !guestMatchesColor(guest, color)) return false;
  if (q && !guestMatchesSearch(guest, q)) return false;
  return true;
}

function matchesGuestName(guest: CmsPage, query: string): boolean {
  const values = guestValues(guest);
  const searchText = searchTextVariants([String(guest.id), values.name, values.display_name, values.first_name, values.last_name]);
  return chineseSearchVariants(query).some(term => searchText.toLowerCase().includes(term.toLowerCase()));
}

function guestMatchesSearch(guest: CmsPage, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  const values = guestValues(guest);
  return [
    String(guest.id),
    values.name,
    values.last_name,
    values.email,
    values.phone,
    values.paired_qrcode,
  ].some((value) => value.toLowerCase().includes(needle));
}

function guestMatchesColor(guest: CmsPage, color: string): boolean {
  const tag = guestColorTag(guest);
  return color === 'none' ? !tag : tag === color;
}

function normalizeColor(value: string | null): string {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'none') return normalized;
  return isColorTag(normalized) ? normalized : '';
}

function guestColorTag(guest: CmsPage): string {
  return attr(guest.lect, 'color_tag').trim();
}

function normalizeAssignableColor(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return '';
  return isColorTag(normalized) ? normalized : null;
}

function isColorTag(value: string): boolean {
  return (COLOR_TAGS as readonly string[]).includes(value);
}

function colorTagOptions(selectedColor: string): Array<{ value: string; label: string; selected: boolean }> {
  return COLOR_TAGS.map((value) => ({
    value,
    label: value,
    selected: value === selectedColor,
  }));
}

function guestActivity(
  guest: CmsPage,
  edmPages: Map<string, CmsPage>,
  responseCustomSections: ResponseCustomSection[],
): ActivityItem[] {
  const matchedResponseSections = new Set<ResponseCustomSection>();
  const responseActivity = items(guest.lect, 'response')
    .filter(hasActivityContent)
    .map((entry) => {
      const responseSection = activityResponseSection(entry, responseCustomSections, matchedResponseSections, edmPages);
      return {
        kind: 'response',
        label: 'Response',
        labelKey: 'events.views.guest_form.activity_response',
        status: String(entry.status ?? ''),
        date: String(entry.date ?? ''),
        message: String(entry.message ?? ''),
        responseEdmId: responseSection?.edmId ?? '',
        responseName: responseSection?.name ?? '',
        responseFields: responseSection?.fields ?? [],
        hasResponseFields: Boolean(responseSection?.fields.length),
      };
    });

  const checkinActivity = checkins(guest.lect).map((entry) => ({
    kind: 'checkin',
    label: 'Check-in',
    labelKey: 'events.views.guest_form.activity_checkin',
    status: String(entry.status ?? 'checked-in') || 'checked-in',
    date: String(entry.date ?? ''),
    message: String(entry.message ?? ''),
  }));

  const sentActivity = sentEdmActivity(guest, edmPages);

  return [...responseActivity, ...checkinActivity, ...sentActivity].sort((a, b) => {
    const aTime = Date.parse(a.date);
    const bTime = Date.parse(b.date);
    if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0;
    if (Number.isNaN(aTime)) return 1;
    if (Number.isNaN(bTime)) return -1;
    return bTime - aTime;
  });
}

function activityResponseSection(
  entry: Record<string, unknown>,
  sections: ResponseCustomSection[],
  matched: Set<ResponseCustomSection>,
  edmPages: Map<string, CmsPage>,
): ResponseCustomSection | undefined {
  const available = sections.filter((section) => !matched.has(section));
  const responseRef = String(entry._ref ?? '').trim();
  const date = String(entry.date ?? '').trim();
  const edmRef = String(entry.edm_id ?? entry.edm ?? '').trim();
  const edmId = String(edmPages.get(edmRef)?.id ?? edmRef);
  let section = responseRef ? available.find((candidate) => candidate.responseRef === responseRef) : undefined;
  if (!section && date) section = available.find((candidate) => candidate.submittedAt === date);
  if (!section && edmId) {
    const sameEdm = available.filter((candidate) => candidate.edmId === edmId);
    if (sameEdm.length === 1) [section] = sameEdm;
  }
  if (section) matched.add(section);
  return section;
}

function hasActivityContent(entry: Record<string, unknown>): boolean {
  return ['status', 'date', 'message'].some((key) => String(entry[key] ?? '').trim() !== '');
}

function sentEdmActivity(guest: CmsPage, edmPages: Map<string, CmsPage>): ActivityItem[] {
  const sent = Array.isArray(guest.lect.sent_edm) ? guest.lect.sent_edm : [];
  if (!sent.length) return [];

  return sent
    .map((entry) => {
      const id = sentEdmId(entry);
      if (!id) return null;
      const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
      const name = edmPages.get(id)?.name ?? `EDM ${id}`;
      return {
        kind: 'edm',
        label: 'Sent eDM',
        labelKey: 'events.views.guest_form.activity_sent_edm',
        status: name,
        date: String(record.date ?? record.sent_at ?? ''),
        message: String(record.message ?? record.subject ?? ''),
      };
    })
    .filter((entry): entry is ActivityItem => entry !== null);
}

/**
 * Every ingested submission for this guest, newest first. These pages are the
 * durable record — one row per public submit — while the guest's
 * `latest_response` map only keeps the newest snapshot per eDM.
 */
async function guestResponsePages(cms: CmsClient, guest: CmsPage): Promise<CmsPage[]> {
  let pages: CmsPage[];
  try {
    ({ pages } = await cms.list('rsvp_response', { parentId: guest.id, limit: RESPONSE_HISTORY_LIMIT }));
  } catch (error) {
    // Keep the editor usable when submissions cannot be read; the guest's
    // `latest_response` snapshot still renders via the fallback below.
    if (!(error instanceof CmsApiError)) throw error;
    console.error('[events-suite] guest response history unavailable', error);
    return [];
  }
  return pages
    .filter((page) => page.page_type === 'rsvp_response')
    .sort((a, b) => responseSubmittedAt(b).localeCompare(responseSubmittedAt(a)));
}

function responseSubmittedAt(page: CmsPage): string {
  return attr(page.lect, 'submitted_at').trim() || String(page.created_at ?? '');
}

/** The eDMs that this guest's responses and sent emails name, under both of their names. */
async function guestEdms(cms: CmsClient, guest: CmsPage, responsePages: CmsPage[] = []): Promise<Map<string, CmsPage>> {
  const latestResponse = guest.lect.latest_response;
  const responseIds = latestResponse && typeof latestResponse === 'object' && !Array.isArray(latestResponse)
    ? Object.keys(latestResponse).filter((id) => id !== 'admin')
    : [];
  const submittedIds = responsePages.map((page) => attr(page.lect, 'edm_id').trim());
  const sentIds = (Array.isArray(guest.lect.sent_edm) ? guest.lect.sent_edm : []).map(sentEdmId);
  const ids = [...new Set([...responseIds, ...submittedIds, ...sentIds].filter(namesPage))];
  const pages = new Map<string, CmsPage>();
  await Promise.all(ids.map(async (id) => {
    try {
      const edm = await cms.get(id);
      if (edm.page_type === 'edm') pages.set(id, edm).set(String(edm.id), edm).set(edm.uuid, edm);
    } catch (error) {
      // An older CMS answers 400 to a uuid.
      if (!(error instanceof CmsApiError && (error.status === 404 || error.status === 400))) throw error;
    }
  }));
  return pages;
}

/**
 * One section per submission, newest first. Falls back to the guest's
 * `latest_response` map for guests whose submissions predate submission
 * ingest (or were entered by an admin), which keeps at most one entry per eDM.
 */
function guestResponseSections(
  guest: CmsPage,
  responsePages: CmsPage[],
  edmPages: Map<string, CmsPage>,
  listId: number,
): ResponseCustomSection[] {
  if (responsePages.length === 0) return guestResponseCustomSections(guest, edmPages, listId);
  return responsePages.map((page) => responsePageSection(page, edmPages, listId, guest.id));
}

/**
 * Places the refill checkbox on the newest submission of each eDM — permission
 * is per eDM, so a second submission against the same one must not offer its
 * own control — and ticks the eDMs the guest's `refill` list re-opens. Any
 * number of eDMs can be open at once; each closes on its own next submission.
 */
function withRefillControls(
  sections: ResponseCustomSection[],
  openScopes: Set<string>,
  /** What to store for a scope. */
  stored: (scope: string) => string,
): ResponseCustomSection[] {
  const seen = new Set<string>();
  return sections.map((section) => {
    const showRefill = !seen.has(section.refillScope);
    seen.add(section.refillScope);
    return {
      ...section,
      showRefill,
      // Row index must be stable per eDM: the posted array replaces the stored
      // one by position, and every row posts (see the empty twin in the view).
      refillField: `.refill[${seen.size - 1}]@edm`,
      refillValue: stored(section.refillScope),
      refillOpen: showRefill && openScopes.has(section.refillScope),
    };
  });
}

/** eDM scopes the guest's `refill` rows currently re-open. A known eDM is named by its id. */
export function openRefillScopes(lect: Record<string, unknown>, edmPages: Map<string, CmsPage>): Set<string> {
  return new Set(
    items(lect, 'refill')
      .map((entry) => String(entry.edm ?? '').trim())
      .map((scope) => String(edmPages.get(scope)?.id ?? scope))
      .filter((scope) => scope !== ''),
  );
}

/**
 * The Response card is a compact latest-state summary. Different EDM records
 * may share the same visible email title, so keep only the newest submission
 * for each normalized title. Activity receives the unfiltered history.
 */
function latestResponseSectionsByTitle(sections: ResponseCustomSection[]): ResponseCustomSection[] {
  const titles = new Set<string>();
  return sections.filter((section) => {
    const title = section.name.trim().toLocaleLowerCase();
    if (titles.has(title)) return false;
    titles.add(title);
    return true;
  });
}

function responsePageSection(
  page: CmsPage,
  edmPages: Map<string, CmsPage>,
  listId: number,
  guestId: number,
): ResponseCustomSection {
  const edmRef = attr(page.lect, 'edm_id').trim();
  const edm = edmPages.get(edmRef);
  const edmId = String(edm?.id ?? edmRef);
  const labels = responseCustomLabels(edm);
  const answers = page.lect.answers && typeof page.lect.answers === 'object' && !Array.isArray(page.lect.answers)
    ? page.lect.answers as Record<string, unknown>
    : {};
  const fields = Object.entries(answers)
    .filter(([key, answer]) => isResponseCustomKey(key) && String(answer ?? '').trim() !== '')
    .map(([key, answer]) => ({
      label: labels.get(key) ?? responseCustomLabel(key),
      value: String(answer).trim(),
    }));
  return {
    edmId,
    name: edm?.name ?? (edmId ? `EDM ${edmId}` : 'Response'),
    previewHref: responseGuestPreviewHref(listId, guestId, edm),
    hasFields: fields.length > 0,
    responseRef: page.uuid,
    submittedAt: responseSubmittedAt(page),
    fields,
    refillScope: edmId || DEFAULT_REFILL_SCOPE,
    showRefill: false,
    refillOpen: false,
    refillField: '',
    refillValue: '',
  };
}

function guestResponseCustomSections(
  guest: CmsPage,
  edmPages: Map<string, CmsPage>,
  listId: number,
): ResponseCustomSection[] {
  const latestResponse = guest.lect.latest_response;
  if (!latestResponse || typeof latestResponse !== 'object' || Array.isArray(latestResponse)) return [];

  return Object.entries(latestResponse as Record<string, unknown>)
    .filter(([id]) => id !== 'admin')
    .map(([ref, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const record = value as Record<string, unknown>;
      const edm = edmPages.get(ref);
      const id = String(edm?.id ?? ref);
      const labels = responseCustomLabels(edm);
      const fields = Object.entries(record)
        .filter(([key, answer]) => isResponseCustomKey(key) && String(answer ?? '').trim() !== '')
        .map(([key, answer]) => ({
          label: labels.get(key) ?? responseCustomLabel(key),
          value: String(answer).trim(),
        }));
      if (!fields.length && !namesPage(id)) return null;
      return {
        edmId: id,
        name: edm?.name ?? (namesPage(id) ? `EDM ${id}` : 'Response'),
        previewHref: responseGuestPreviewHref(listId, guest.id, edm),
        hasFields: fields.length > 0,
        responseRef: String(record._ref ?? '').trim(),
        submittedAt: String(record.submitted_at ?? '').trim(),
        fields,
        refillScope: namesPage(id) ? id : DEFAULT_REFILL_SCOPE,
        showRefill: false,
        refillOpen: false,
        refillField: '',
        refillValue: '',
      };
    })
    .filter((section): section is ResponseCustomSection => section !== null);
}

function responseGuestPreviewHref(listId: number, guestId: number, edm?: CmsPage): string {
  return edm
    ? `${ADMIN_BASE}/rsvp/${listId}/guests/${guestId}/preview?edm=${edm.id}`
    : '';
}

function responseCustomLabels(edm?: CmsPage): Map<string, string> {
  const labels = new Map<string, string>();
  if (!edm) return labels;
  for (const source of adminCustomBlocks(edm, 'edm')) {
    for (const input of items(source.block, 'custom_input')) {
      const label = localized(input, 'label') || attr(input, 'label') || attr(input, 'name');
      if (!label) continue;
      for (const key of responseCustomKeysForLabel(label)) labels.set(key, label);
    }
  }
  return labels;
}

/**
 * Public RSVP custom inputs use a stable key parsed from their label. Keep the
 * legacy dashed and current underscored forms together so an admin field can
 * find answers submitted by either generation of RSVP form.
 */
function responseCustomKeysForLabel(label: string): string[] {
  return [
    `rsvp-custom-${adminLegacyFieldSlug(label)}`,
    `rsvp_custom_${adminFieldSlug(label)}`,
  ];
}

/**
 * Values from the newest response for each public custom-input key. These are
 * are normally display hints for the guest editor. Required custom fields are
 * the exception: the matching answer is used as the field value when no admin
 * `rsvp_custom_*` value exists, so the CMS can submit a valid edit form.
 */
function latestResponsePlaceholders(guest: CmsPage, responsePages: CmsPage[]): Map<string, string> {
  const placeholders = new Map<string, string>();
  const addResponse = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [key, answer] of Object.entries(value as Record<string, unknown>)) {
      if (!isResponseCustomKey(key)) continue;
      const variants = responseCustomKeyVariants(key);
      if (variants.some((variant) => placeholders.has(variant))) continue;
      for (const variant of variants) placeholders.set(variant, String(answer ?? '').trim());
    }
  };

  // `guestResponsePages` is newest first. A blank answer on the latest reply
  // intentionally suppresses an older placeholder for that same field.
  for (const page of responsePages) addResponse(page.lect.answers);
  if (responsePages.length > 0) return placeholders;

  // Older guests may only have the collapsed per-EDM snapshot. Sort it by the
  // recorded submit time before deriving the same read-only hints.
  const latest = guest.lect.latest_response;
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return placeholders;
  const snapshots = Object.entries(latest as Record<string, unknown>)
    .filter(([id, value]) => id !== 'admin' && Boolean(value) && typeof value === 'object' && !Array.isArray(value))
    .sort(([, a], [, b]) => String((b as Record<string, unknown>).submitted_at ?? '')
      .localeCompare(String((a as Record<string, unknown>).submitted_at ?? '')));
  for (const [, snapshot] of snapshots) addResponse(snapshot);
  return placeholders;
}

function responseCustomKeyVariants(key: string): string[] {
  if (key.startsWith('rsvp-custom-')) {
    const slug = key.slice('rsvp-custom-'.length);
    return [key, `rsvp_custom_${adminFieldSlug(slug)}`];
  }
  if (key.startsWith('rsvp_custom_')) {
    const slug = key.slice('rsvp_custom_'.length);
    return [key, `rsvp-custom-${slug.replace(/_/g, '-')}`];
  }
  return [key];
}

function isResponseCustomKey(key: string): boolean {
  return key.startsWith('rsvp-custom-') || key.startsWith('rsvp_custom_');
}

function responseCustomLabel(key: string): string {
  const label = key.replace(/^(?:rsvp-custom-|rsvp_custom_)/, '').replace(/[-_]+/g, ' ').trim();
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : key;
}

function sentEdmId(entry: unknown): string {
  if (entry == null) return '';
  if (typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    return String(record.edm ?? record.edm_id ?? record.id ?? '').trim();
  }
  return String(entry).trim();
}

function guestStatus(guest: CmsPage): GuestStatus {
  return normalizeStatus(attr(guest.lect, 'status')) ?? 'to be invited';
}

function adminCustomFieldsForGuest(
  event: CmsPage | null,
  list: CmsPage,
  guest?: CmsPage,
  responsePlaceholders = new Map<string, string>(),
): AdminCustomField[] {
  const fields: AdminCustomField[] = [];
  const seenTypes = new Set<string>();
  for (const source of [
    ...(event ? adminCustomBlocks(event, 'event') : []),
    ...adminCustomBlocks(list, 'guest list'),
  ]) {
    const includeBlockId = seenTypes.has(source.type);
    seenTypes.add(source.type);
    const blockKey = includeBlockId ? `${source.type}-${source.id}` : source.type;

    for (const input of items(source.block, 'custom_input')) {
      const label = localized(input, 'label') || attr(input, 'label') || attr(input, 'name');
      if (!label) continue;
      const labelKey = adminFieldSlug(label);
      const legacyLabelKey = adminLegacyFieldSlug(label);
      const key = `rsvp_custom_${includeBlockId ? `${adminFieldSlug(blockKey)}_` : ''}${labelKey}`;
      const legacyKey = `rsvp-custom-${includeBlockId ? `${source.id}-` : ''}${legacyLabelKey}`;
      const storedValue = attr(guest?.lect ?? {}, key);
      const responseValue = responseCustomKeysForLabel(label)
          .map((responseKey) => responsePlaceholders.get(responseKey))
          .find((responseValue) => responseValue !== undefined) ?? '';
      const required = attr(input, 'required') === 'yes' || attr(input, 'required') === 'true';
      // HTML required validation does not accept a placeholder. Preserve the
      // public RSVP answer as a real form value only when this required admin
      // field has not yet been saved under its `rsvp_custom_*` key.
      const value = storedValue || (required ? responseValue : '');
      const placeholder = value ? '' : responseValue;
      const type = adminInputType(attr(input, 'type'));
      const defaultValue = attr(input, 'default_value');
      fields.push({
        key,
        legacyKey,
        name: `@${key}`,
        inputName: `@${key}`,
        id: fieldId(`@${key}`),
        label,
        type,
        templateName: workerPageFieldTemplate(type),
        placeholder,
        blankOption: type === 'select',
        blankLabel: '',
        required,
        value,
        defaultValue,
        options: adminInputOptions(defaultValue, value),
        checked: value !== '' && value === (defaultValue || 'yes'),
        blockTitle: localized(source.block, 'title') || (source.source === 'event' ? 'Event custom information' : 'Guest list custom information'),
        source: source.source,
      });
    }
  }
  return fields;
}

function uniqueAdminCustomFields(fields: AdminCustomField[]): AdminCustomField[] {
  const seen = new Set<string>();
  return fields.filter((field) => {
    if (seen.has(field.key)) return false;
    seen.add(field.key);
    return true;
  });
}

function adminCustomBlocks(page: CmsPage, source: string): Array<{ type: string; id: string; source: string; block: Record<string, unknown> }> {
  return blocks(page.lect)
    .map((block, index) => ({
      type: attr(block, '_type'),
      id: attr(block, '_id') || String(block._index ?? block._weight ?? index),
      source,
      block,
    }))
    .filter((entry) => entry.type === 'rsvp-custom' && items(entry.block, 'custom_input').length > 0);
}

function applyAdminCustomResponse(lect: Record<string, unknown>, form: FormData, fields: AdminCustomField[]): void {
  for (const field of fields) lect[field.key] = formText(form, field.name);
}

function adminFieldSlug(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function adminLegacyFieldSlug(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, '-').replace(/[\/()]/g, '');
}

function guestCustomFieldValue(guest: CmsPage, field: AdminCustomField): string {
  const direct = attr(guest.lect, field.key) || attr(guest.lect, field.legacyKey);
  if (direct) return direct;
  const latest = guest.lect.latest_response;
  if (!latest || typeof latest !== 'object' || Array.isArray(latest)) return '';
  const admin = (latest as Record<string, unknown>).admin;
  if (!admin || typeof admin !== 'object' || Array.isArray(admin)) return '';
  const values = admin as Record<string, unknown>;
  return String(values[field.key] ?? values[field.legacyKey] ?? '').trim();
}

export function statusClass(status: string): string {
  return `response-state-${status.trim().toLowerCase().replace(/\s+/g, '-')}`;
}

export function statusColor(status: string): string {
  switch (normalizeStatus(status)) {
    case 'confirmed': return '#22c55e';
    case 'invited': return '#2563eb';
    case 'to be invited': return '#facc15';
    case 'declined': return '#ef4444';
    case 'onhold': return '';
    case 'unconfirmed': return '#6b7280';
    default: return '#374151';
  }
}

function adminInputType(type: string): string {
  const normalized = type.trim().toLowerCase();
  if (['checkbox', 'select', 'radio', 'textarea', 'email', 'tel', 'date', 'time', 'number', 'url'].includes(normalized)) return normalized;
  return 'text';
}

function adminInputOptions(raw: string, selected: string): Array<{ value: string; label: string; selected: boolean }> {
  return raw.split('|')
    .map((entry) => {
      const [value, label] = entry.split(':');
      const cleanValue = value?.trim() ?? '';
      return { value: cleanValue, label: (label ?? value ?? '').trim(), selected: cleanValue === selected };
    })
    .filter((option) => option.value || option.label);
}

function guestInput(
  form: FormData,
  home: GuestHome,
  existing?: CmsPage,
): { name: string; slug: string; lect: Record<string, unknown> } {
  const name = formText(form, 'name') || formLocalizedText(form, 'name');
  const fields = new Map<string, string>([
    ['display_name', formText(form, 'display_name') || formText(form, '@display_name')],
    ['bio', formText(form, 'bio') || formText(form, '@bio')],
    ['first_name', formText(form, 'first_name') || formLocalizedText(form, 'first_name')],
    ['last_name', formText(form, 'last_name') || formLocalizedText(form, 'last_name')],
    ['prefix', formText(form, 'prefix') || formText(form, '@prefix')],
    ['zh_hant_name', formText(form, 'zh_hant_name') || formText(form, '@zh_hant_name')],
    ['zh_hans_name', formText(form, 'zh_hans_name') || formText(form, '@zh_hans_name')],
    ['picture', formText(form, 'picture') || formText(form, '@picture')],
    ['contact', formText(form, 'contact') || formText(form, '*contact') || formText(form, 'contact_id') || formText(form, '@contact_id')],
    ['email', formText(form, 'email') || formText(form, '@email')],
    ['phone', formText(form, 'phone') || formText(form, '@phone')],
    ['cc', formText(form, 'cc') || formText(form, '@cc')],
    ['organization', formText(form, 'organization') || formText(form, '@organization')],
    ['job_title', formText(form, 'job_title') || formText(form, '@job_title')],
    ['wechat', formText(form, 'wechat') || formText(form, '@wechat')],
    ['nationality', formText(form, 'nationality') || formText(form, '@nationality')],
    ['parent', formText(form, 'parent') || formText(form, '@parent')],
    ['primary_guest', formText(form, 'primary_guest') || formText(form, '@primary_guest')],
    ['not_send', formText(form, 'not_send') || formText(form, '@not_send')],
    ['plus_guests', formText(form, 'plus_guests') || formText(form, '@plus_guests') || '0'],
    ['total_guests', formText(form, 'total_guests') || formText(form, '@total_guests')],
    ['max_main_checkin', formText(form, 'max_main_checkin') || formText(form, '@max_main_checkin')],
    ['status', normalizeStatus(formText(form, 'status') || formText(form, '@status')) ?? 'to be invited'],
    ['prefer_language', formText(form, 'prefer_language') || formText(form, '@prefer_language')],
    ['color_tag', formText(form, 'color_tag') || formText(form, '@color_tag')],
    ['remarks', formText(form, 'remarks') || formText(form, '@remarks')],
    ['checkin_remark', formText(form, 'checkin_remark') || formText(form, '@checkin_remark')],
    ['qrcode_label', formText(form, '@qrcode_label') || formText(form, 'qrcode_label')],
    ['qrcode_remark', formText(form, 'qrcode_remark') || formText(form, '@qrcode_remark')],
    ['rsvp_code', formText(form, 'rsvp_code') || formText(form, '@rsvp_code')],
    ['qrcode', formText(form, 'qrcode') || formText(form, '@qrcode')],
    ['paired_qrcode', formText(form, 'paired_qrcode') || formText(form, '@paired_qrcode') || formText(form, 'paired_qr_code') || formText(form, '@paired_qr_code')],
    ['barcode', formText(form, 'barcode') || formText(form, '@barcode')],
    ['source_no', formText(form, '@source_no') || formText(form, 'source_no')],
    ['no', formText(form, 'no') || formText(form, '@no')],
  ]);
  const input = guestPageInput(name, fields, home);
  return { name, slug: input.slug ?? guestSlug(), lect: { ...(existing?.lect ?? {}), ...input.lect, ...nativeCustomGuestFields(form) } };
}

/** Where a new guest goes: its list, and the pointers to the list and its event. */
interface GuestHome {
  listId: number;
  pointers: { event?: string; mail_list?: string };
  uuids: boolean;
}

/** `list` is absent in an import that has yet to create it. */
function guestHome(uuids: boolean, list: CmsPage | undefined, event: CmsPage | null): GuestHome {
  const eventRef = event ? nameOf(event, uuids) : list ? pointer(list.lect, 'event') : '';
  return {
    listId: list?.id ?? 0,
    pointers: { ...(eventRef ? { event: eventRef } : {}), ...(list ? { mail_list: nameOf(list, uuids) } : {}) },
    uuids,
  };
}

function guestPageInput(name: string, fields: Map<string, string>, home: GuestHome): CmsPageInput {
  const contactId = fields.get('contact') ?? '';
  return {
    page_type: 'guest',
    page_id: home.listId,
    name,
    slug: guestSlug(),
    lect: {
      _type: 'guest',
      name: { en: name },
      display_name: fields.get('display_name') ?? '',
      bio: fields.get('bio') ?? '',
      first_name: { en: fields.get('first_name') ?? '' },
      last_name: { en: fields.get('last_name') ?? '' },
      prefix: fields.get('prefix') ?? '',
      zh_hant_name: fields.get('zh_hant_name') ?? '',
      zh_hans_name: fields.get('zh_hans_name') ?? '',
      picture: fields.get('picture') ?? '',
      contact_id: contactId,
      email: fields.get('email') ?? '',
      phone: fields.get('phone') ?? '',
      cc: fields.get('cc') ?? '',
      organization: fields.get('organization') ?? '',
      job_title: fields.get('job_title') ?? '',
      wechat: fields.get('wechat') ?? '',
      nationality: fields.get('nationality') ?? '',
      parent: fields.get('parent') ?? '',
      primary_guest: fields.get('primary_guest') ?? '',
      not_send: fields.get('not_send') ?? '',
      plus_guests: fields.get('plus_guests') ?? '0',
      total_guests: fields.get('total_guests') ?? '',
      max_main_checkin: fields.get('max_main_checkin') ?? '',
      status: fields.get('status') ?? 'to be invited',
      prefer_language: fields.get('prefer_language') ?? '',
      color_tag: fields.get('color_tag') ?? '',
      remarks: fields.get('remarks') ?? '',
      checkin_remark: fields.get('checkin_remark') ?? '',
      qrcode_label: fields.get('qrcode_label') ?? '',
      qrcode_remark: fields.get('qrcode_remark') ?? '',
      rsvp_code: fields.get('rsvp_code') ?? '',
      qrcode: fields.get('qrcode') ?? '',
      paired_qrcode: fields.get('paired_qrcode') ?? '',
      barcode: fields.get('barcode') ?? '',
      source_no: fields.get('source_no') ?? '',
      no: fields.get('no') ?? '',
      _pointers: { ...home.pointers, ...(contactId ? { contact: contactId } : {}) },
    },
  };
}

/**
 * Builds a `checkin` lect entry from a legacy export's check-in columns, or
 * null when the row was never checked in. Treats a main (`checked-in`) or
 * session (`session-checked-in`) check-in as checked in and ignores blanks and
 * `undo-*` rows. Repeated check-ins are comma-joined in one cell, so it keeps
 * the first timestamp/message.
 */
function importedCheckin(status: string, date: string, message: string): Array<Record<string, string>> | null {
  const normalized = status.trim().toLowerCase();
  if (normalized !== 'checked-in' && normalized !== 'session-checked-in') return null;
  return [{
    status: 'checked-in',
    date: date.split(',')[0].trim(),
    message: message.split(',')[0].trim() || 'imported check-in',
  }];
}

function normalizeStatus(value: string | null): GuestStatus | null {
  const normalized = value?.trim().toLowerCase() ?? '';
  return (GUEST_STATUSES as readonly string[]).includes(normalized) ? normalized as GuestStatus : null;
}

/** A key of `latest_response` that names an eDM, unlike `latest` and `admin`. */
function namesPage(value: string): boolean {
  return /^\d+$/.test(value) || isUuid(value);
}

function pageId(value: unknown): number | null {
  const id = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function parseLect(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

// Excel exports large integers as ="N" to prevent scientific notation.
// parseCsv strips the outer quote delimiters, leaving "=N" in the cell value.
// This helper accepts plain integers, =N, or (if somehow preserved) ="N".
function parseImportId(raw: string): number | null {
  const s = raw.trim();
  const digits = /^="?(\d+)"?$/.exec(s)?.[1] ?? (/^\d+$/.test(s) ? s : null);
  if (!digits) return null;
  const n = Number(digits);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Excel forces text-like cells (phone numbers, long codes) through a ="..." formula
// so they aren't misread as numbers. parseCsv strips the outer CSV quotes, leaving
// the leading = (and any inner quotes). This strips that prefix from string fields.
function stripExcelFormula(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith('=')) return s;
  // Remove leading =, then strip surrounding quotes if present: ="foo" → foo
  const inner = s.slice(1);
  return inner.startsWith('"') && inner.endsWith('"') ? inner.slice(1, -1) : inner;
}

function formText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function firstFormText(form: FormData, keys: string[]): string {
  for (const key of keys) {
    const value = formText(form, key);
    if (value) return value;
  }
  return '';
}

function formLocalizedText(form: FormData, key: string): string {
  for (const [name, value] of form.entries()) {
    if (name.startsWith(`.${key}|`) && typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function nativeCustomGuestFields(form: FormData): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    if (typeof value !== 'string') continue;
    if (/^@rsvp_custom_\w+$/.test(name)) fields[name.slice(1)] = value.trim();
    if (name.startsWith('admin-rsvp-custom-')) {
      fields[`rsvp_custom_${adminFieldSlug(name.slice('admin-rsvp-custom-'.length))}`] = value.trim();
    }
  }
  return fields;
}

function safeAdminReturn(value: string): string {
  return value.startsWith('/admin') ? value : '';
}

function wantsJsonResponse(request: Request): boolean {
  return request.headers.get('Accept')?.includes('application/json') === true
    || request.headers.get('X-Requested-With') === 'fetch';
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted && char === '"' && text[index + 1] === '"') {
      cell += '"';
      index++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === ',') {
      row.push(cell);
      cell = '';
    } else if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && text[index + 1] === '\n') index++;
      row.push(cell);
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell);
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

function csvValue(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function safeFilename(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'guest-list';
}

function guestUploadCsv(sheets: ImportSheet[], multiList: boolean): string {
  const rows: Array<Record<string, string>> = [];
  for (const sheet of sheets) {
    for (const row of sheetObjects(sheet)) {
      if (multiList && !['guest_list_name', 'list', 'mail_list', 'guest_list'].some(key => key in row)) row.guest_list_name = sheet.name || 'Imported';
      rows.push(row);
    }
  }
  return objectsCsv(rows);
}

/** Reads contacts by id or uuid, in batches. Each is found under both names. */
async function contactsByRef(cms: CmsClient, refs: string[], fields = ''): Promise<Map<string, CmsPage>> {
  const contacts: CmsPage[] = [];
  for (const batch of chunks(refs, 100)) {
    const params = new URLSearchParams({ page_type: 'contact', ids: batch.join(','), limit: String(batch.length), ...(fields ? { fields } : {}) });
    const { pages } = await cms.request<{ pages: CmsPage[] }>('GET', `/pages?${params}`);
    contacts.push(...pages.filter(contact => contact.page_type === 'contact'));
  }
  return byRef(contacts);
}

/**
 * The import rows' contacts under both names, when some rows or guests name a contact by
 * id and others by uuid, or when ids in the rows are stored as uuids. Otherwise the values
 * are used as they are, and nothing is read.
 */
async function importContactNames(cms: CmsClient, incoming: IncomingGuest[], existing: CmsPage[], writeUuids = false): Promise<Map<string, CmsPage>> {
  const refs = [...new Set(incoming.map(guest => guest.values.contact).filter(namesPage))];
  const all = [...refs, ...existing.map(guestContactId).filter(namesPage)];
  const uuids = all.filter((ref) => isUuid(ref)).length;
  if (uuids === all.length || (uuids === 0 && !writeUuids)) return new Map();
  try {
    return await contactsByRef(cms, refs, 'id,uuid,page_type');
  } catch (error) {
    // Without access to contacts, the values are stored and matched as they are.
    if (error instanceof CmsApiError && error.status === 403) return new Map();
    throw error;
  }
}

async function resolveImportContacts(cms: CmsClient, incoming: IncomingGuest[], validate = true): Promise<IncomingGuest[]> {
  if (validate) validateSourceNumbers(incoming);
  const ids = [...new Set(incoming.filter(guest => !guest.name && guest.values.contact).map(guest => guest.values.contact))];
  if (ids.some(id => !/^[1-9]\d*$/.test(id) && !isUuid(id))) throw new ImportValidationError('Invalid contact ID in guest import.');
  const contacts = await contactsByRef(cms, ids);
  return incoming.map(guest => {
    if (guest.name || !guest.values.contact) return guest;
    const contact = contacts.get(guest.values.contact);
    if (!contact) throw new ImportValidationError(`Contact ${guest.values.contact} was not found or is not readable.`);
    if (isHiddenPerson(contact)) throw new ImportValidationError(`The CMS hides the name and email of contact ${guest.values.contact} from the Events plugin. Add them to the file.`);
    const fields = contactToGuestFields(contact);
    return { ...guest, name: fields.name || contact.name, createDefaults: fields };
  });
}

function importListsByName(lists: CmsPage[]): Map<string, CmsPage> {
  const byName = new Map<string, CmsPage>();
  for (const list of lists) {
    const key = eventImportListKey(list.name);
    if (byName.has(key)) throw new ImportValidationError(`Multiple guest lists are named “${list.name}”. Rename them before importing by list name.`);
    byName.set(key, list);
  }
  return byName;
}
