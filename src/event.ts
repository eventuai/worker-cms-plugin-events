import { attr, type CmsClient, type CmsPage, listByEvent } from './cms';
import { nameOf } from './page-ref';
import { clientViewResponse } from './templates/views';
import { redirect } from '@lionrockjs/worker-cms-plugin';

const ADMIN_BASE = '/admin/plugins/events';
const RSVP_SAMPLE_NAME = 'Sample RSVP EDM';
const QR_SAMPLE_NAME = 'Sample QR code confirmation EDM';
const SAMPLE_EDMS_SEEDED = 'sample_edms_seeded';

interface EditViewContext {
  mode: 'new' | 'edit';
  action: string;
  backHref: string;
  pageType: string;
  page: {
    id: number | string;
    name: string;
    slug: string;
    pageType: string;
    weight: number;
    start: string | null;
    end: string | null;
    timezone: string | null;
    lect: string;
  };
  flash?: string;
  errors?: string[];
}

const TIMEZONE_OPTIONS = [
  { value: '+0800', label: 'Hong Kong (UTC+08:00)' },
  { value: '+0000', label: 'UTC' },
  { value: '+0700', label: 'UTC+07:00' },
  { value: '+0900', label: 'UTC+09:00' },
  { value: '+1000', label: 'UTC+10:00' },
  { value: '-0500', label: 'UTC-05:00' },
  { value: '-0800', label: 'UTC-08:00' },
];

const EVENT_USE_CASES = [
  {
    value: 'manual_qr_single',
    label: 'Guest list, single session, manually send QR code for checkin',
  },
  {
    value: 'rsvp_qr_single',
    label: 'Guest lists, single session, send RSVP, QR code confirmation',
  },
  {
    value: 'rsvp_plus_one',
    label: 'Guest lists, single session, send RSVP, QR code for plus one guests',
  },
  {
    value: 'multi_session_labels',
    label: 'Guest lists, multi session, send RSVP, QR code confirmation, Label Printing',
  },
  {
    value: 'multi_session_rfid',
    label: 'Guest lists with multiple session, send RSVP, QR code confirmation, Label Printing with RFID tracking',
  },
];

export async function handleEventEditView(request: Request, cms: CmsClient): Promise<Response> {
  const ctx = (await request.json().catch(() => null)) as EditViewContext | null;
  if (!ctx || ctx.pageType !== 'event' || ctx.mode !== 'new') return new Response('not found', { status: 404 });

  const lect = parseLect(ctx.page.lect);
  const timezone = ctx.page.timezone || '+0800';
  const selectedUseCase = attr(lect, 'event_use_case') || EVENT_USE_CASES[0].value;
  const pricing = await useCaseSetupPricing(cms);

  return clientViewResponse('New event', '/sections/event-new.liquid', {
    action: `${ADMIN_BASE}/events/new`,
    backHref: ctx.backHref || `${ADMIN_BASE}/events`,
    flash: ctx.flash ?? '',
    errors: ctx.errors ?? [],
    name: ctx.page.name,
    slug: ctx.page.slug,
    weight: ctx.page.weight,
    start: toDatetimeLocal(ctx.page.start),
    end: toDatetimeLocal(ctx.page.end),
    timezone,
    timezoneOptions: TIMEZONE_OPTIONS.map((option) => ({ ...option, selected: option.value === timezone })),
    showCredits: pricing !== null,
    useCases: EVENT_USE_CASES.map((option) => ({
      ...option,
      selected: option.value === selectedUseCase,
      // One-time setup cost: event, auto-created Adhoc guest list, and use-case EDMs.
      setupCredits: pricing ? setupCreditsForUseCase(pricing, option.value) : 0,
    })),
  });
}

interface UseCaseSetupPricing {
  event: number;
  guestList: number;
  edm: number;
}

/**
 * Live host prices for the one-time costs the New event form previews (event
 * page + auto-created Adhoc guest list + seeded EDM templates), or null when the credits API
 * is unavailable — in which case the form hides the badges rather than guess.
 */
async function useCaseSetupPricing(cms: CmsClient): Promise<UseCaseSetupPricing | null> {
  try {
    const info = await cms.credits();
    const priceOf = (key: string) => info.credits.find((credit) => credit.key === key)?.value ?? 0;
    return { event: priceOf('create_event'), guestList: priceOf('create_guest_list'), edm: priceOf('create_edm') };
  } catch {
    return null;
  }
}

/**
 * Setup credits for one use case: the event page, the Adhoc guest list created
 * when its dashboard opens, and the EDM templates the option seeds. Reuses the
 * same EDM seed predicates as event creation so the badge stays in step.
 */
function setupCreditsForUseCase(pricing: UseCaseSetupPricing, useCase: string): number {
  const edmCount = (createsRsvpSample(useCase) ? 1 : 0) + (createsQrSample(useCase) ? 1 : 0);
  return pricing.event + pricing.guestList + pricing.edm * edmCount;
}

export async function createEventFromForm(request: Request, cms: CmsClient): Promise<Response> {
  const form = await request.formData();
  const name = formText(form, 'name');
  const slug = formText(form, 'slug');
  if (!name || !slug) return redirect(`${ADMIN_BASE}/events`);

  const event = await cms.create({
    page_type: 'event',
    name,
    slug,
    weight: formNumber(form, 'weight', 5),
    start: nullableFormText(form, 'start'),
    end: nullableFormText(form, 'end'),
    timezone: nullableFormText(form, 'timezone') ?? '+0800',
    lect: {
      type: formText(form, '@type') || 'event',
      event_use_case: formText(form, '@event_use_case') || EVENT_USE_CASES[0].value,
      [SAMPLE_EDMS_SEEDED]: 'yes',
    },
  });

  await createSampleEdmsForPage(cms, event, { force: true });

  return redirect(`${ADMIN_BASE}/events/${event.id}`);
}

export async function createSampleEdmsForEvent(cms: CmsClient, eventId: number, options: { force?: boolean } = {}): Promise<void> {
  const event = await cms.get(eventId);
  await createSampleEdmsForPage(cms, event, options);
}

async function createSampleEdmsForPage(cms: CmsClient, event: CmsPage, options: { force?: boolean } = {}): Promise<void> {
  if (event.page_type !== 'event') return;
  if (!options.force && attr(event.lect, SAMPLE_EDMS_SEEDED) === 'yes') return;

  const useCase = attr(event.lect, 'event_use_case');
  const samples = sampleEdmsForUseCase(event, useCase, nameOf(event, await cms.takesUuids()));
  if (samples.length === 0) return;

  const existing = await listByEvent(cms, 'edm', event.id);
  const existingKeys = new Set(existing.map((edm) => `${attr(edm.lect, 'sample_kind') || edm.name}`));
  for (const sample of samples) {
    if (existingKeys.has(sample.kind) || existingKeys.has(sample.name)) continue;
    await cms.create({
      page_type: 'edm',
      name: sample.name,
      lect: sample.lect,
    });
  }
}

function sampleEdmsForUseCase(event: CmsPage, useCase: string, eventRef: string): Array<{ kind: string; name: string; lect: Record<string, unknown> }> {
  const samples: Array<{ kind: string; name: string; lect: Record<string, unknown> }> = [];
  if (createsRsvpSample(useCase)) samples.push(sampleRsvpEdm(event, eventRef));
  if (createsQrSample(useCase)) samples.push(sampleQrEdm(event, eventRef));
  return samples;
}

function createsRsvpSample(useCase: string): boolean {
  return new Set(['rsvp_qr_single', 'rsvp_plus_one', 'multi_session_labels', 'multi_session_rfid']).has(useCase);
}

function createsQrSample(useCase: string): boolean {
  // manual_qr_single hands out QR codes by hand, so it seeds no EDM template.
  return new Set(['rsvp_qr_single', 'rsvp_plus_one', 'multi_session_labels', 'multi_session_rfid']).has(useCase);
}

function sampleRsvpEdm(event: CmsPage, eventRef: string): { kind: string; name: string; lect: Record<string, unknown> } {
  const name = RSVP_SAMPLE_NAME;
  return {
    kind: 'sample-rsvp',
    name,
    lect: {
      _type: 'edm',
      sample_kind: 'sample-rsvp',
      name: { mis: name },
      subject: { mis: `RSVP for ${event.name}` },
      heading: { mis: `You're invited to ${event.name}` },
      body: { mis: 'Hi {{prefer_name||name}},<br><br>Please let us know if you can join us.' },
      rsvp_button: { mis: 'RSVP now' },
      rsvp_form_button: { mis: 'Confirm RSVP' },
      rsvp_form_decline_button: { mis: 'Decline' },
      thankyou_heading: { mis: 'Thank you for your RSVP' },
      thankyou_body: { mis: 'We have received your response.' },
      decline_heading: { mis: 'Thank you for letting us know' },
      decline_body: { mis: 'We are sorry you cannot join us this time.' },
      quick_confirm: 'no',
      _pointers: { event: eventRef },
    },
  };
}

function sampleQrEdm(event: CmsPage, eventRef: string): { kind: string; name: string; lect: Record<string, unknown> } {
  const name = QR_SAMPLE_NAME;
  return {
    kind: 'sample-qr',
    name,
    lect: {
      _type: 'edm',
      sample_kind: 'sample-qr',
      name: { mis: name },
      subject: { mis: `QR code confirmation for ${event.name}` },
      heading: { mis: 'Your QR code confirmation' },
      body: {
        mis: 'Hi {{prefer_name||name}},<br><br>Your RSVP is confirmed. Please bring this QR code or code with you for check-in:<br><br><strong>{{qrcode||barcode||rsvp_code}}</strong>',
      },
      rsvp_button: { mis: 'View RSVP' },
      _pointers: { event: eventRef },
    },
  };
}

function parseLect(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toDatetimeLocal(value: string | null): string {
  if (!value) return '';
  return value.slice(0, 16);
}

function formText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function nullableFormText(form: FormData, key: string): string | null {
  const value = formText(form, key);
  return value || null;
}

function formNumber(form: FormData, key: string, fallback: number): number {
  const parsed = Number.parseInt(formText(form, key), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
