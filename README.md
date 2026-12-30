# worker-cms-plugin-events (Events Suite)

A [Worker CMS](https://github.com/zeroxcms) plugin covering the whole **event
side** of the system in one Worker — **events + RSVP + EDM (email) + QR codes** —
to stay within the Cloudflare **Free plan** (50 subrequests/request, 100k
requests/day): one plugin = one cross-Worker hop instead of four.

Part of the RSVP/contact port — see `cms/../cms-to-rsvp.md`. Pairs with
`cms-plugin-contacts` (the other suite). Replaces the former standalone
`cms-plugin-rsvp`, `cms-plugin-edm`, and `cms-plugin-qrcodes` repos.

## Registers (manifest id `events`)

The manifest is a static file — [`src/manifest.json`](src/manifest.json) — served
verbatim at `/__plugin/manifest` (imported into `src/index.ts`), rather than being
assembled from constants. Edit the JSON to change content types, blocks, nav, etc.

- **Blueprints:** `event` (sessions, capacity, RFID, kiosk), `guest`, `label`,
  `edm`, `mail_list`, `mail_preview_list`.
- **Taxonomies:** `event-type` and `event-categories` shown on `event` pages.
- **Event grouping:** `edm` and `mail_list` pages belong to an event via their
  `lect._pointers.event` (their CMS parent page may be a different page type), so
  the plugin lists them with `listByEvent()` and filters on that pointer rather
  than the parent `page_id`. Guests still parent under their `mail_list`.
- **Blocks + block lists:** content blocks, EDM blocks, all `rsvp-*` blocks;
  `events` / `edm` / `rsvp` block lists.
- **Nav (3 items):** Events, RSVP, EDM — each a section of the same plugin admin.
- **Page views:** `editViews: ['edm', 'guest']`, `newViews: ['event']` — EDM and
  guest pages open bespoke editors, and new event pages open a simple event setup
  view before falling back to the CMS editor for existing events. See [EDM editor](#edm-editor).
- **Hooks:** `publish`, `unpublish`, `delete`.
- **Public routes (own domain):** `/qr` + `/sign` (signed QR). The guest-facing
  RSVP form lives in the standalone [`worker-rsvp`](../worker-rsvp) Worker —
  this plugin mints its signed links (`PUBLIC_BASE_URL` points there, and
  worker-rsvp verifies them with a copy of this plugin's `PLUGIN_SECRET`).
  Check-in lives in `cms-plugin-checkin`; EDM unsubscribe is TODO.

## EDM editor

Because the manifest lists plugin page-view overrides, the CMS hands the whole
edit/new view for configured page types to this plugin: it `POST`s the editor context to
`/__plugin/edit`, and the plugin returns the bespoke EDM editor
([`src/edm.ts` → `handleEdmEditView`](src/edm.ts),
[`views/sections/edm-edit.liquid`](views/sections/edm-edit.liquid)) as an HTML
fragment the CMS wraps in its admin chrome. The design follows the legacy
Eventuai admin: template name, sender/styling, subject/headline/body, a content-
block builder, RSVP/thank-you/decline settings, an email-preview iframe, and a
test-send form.

The preview pane embeds `GET /__plugin/admin/edm/:id/preview?language=<lang>` in a
same-origin `<iframe>`. That preview route sets `x-cms-frame: 1`, which the CMS
proxy turns into `X-Frame-Options: SAMEORIGIN` (admin pages are `DENY` by default,
which is what otherwise blocks the embed). Per-language tabs above the iframe
retarget it (plain anchors with `target="edm-preview"`, no client JS), and the
selected editor language drives the initial preview language.

The editor's single `<form>` posts back to the CMS's normal save handler using
the CMS field-name conventions (`@attr`, `.field|<lang>`, `*event`, `#<block>…`,
and the `block-add` / `block-delete` / `block-item-*` actions), so save,
versioning and publish all flow through the CMS unchanged. The language selector
sits in the Email-content card (like the CMS page editor) as a `_language` field
marked `data-autosubmit`, so changing it reloads the page in that language — the
CMS layout's nonce'd script auto-submits the form (a CSP-safe replacement for an
inline `onchange`). Markup uses only the
Tailwind utilities the host CMS emits (it borrows the host's `admin.css`), and
collapsibles use native `<details>` rather than purged `peer-checked:*` classes.
Returning `404` (any non-`edm` page, or an unconfigured CMS link) makes the CMS
fall back to its built-in editor.

## Develop

```bash
npm install && npm run dev
```

## Register into the CMS (HTTPS URL transport — no service binding)

1. `wrangler deploy` this Worker, then `wrangler secret put PLUGIN_SECRET`.
2. In the CMS: **Admin → Plugins → Register plugin**, paste this Worker's base URL
   and configure this plugin's dedicated shared secret (requires `plugin:manage`).

No `wrangler.toml` change or CMS redeploy is needed. The manifest is
`trusted-ui` + `autoTenant`; CMS Connect enrolls the Worker through
`/__plugin/tenants/enroll` and stores the per-CMS record in `TENANTS` KV.
`CMS_URL` + `PLUGIN_SECRET` remain a single-tenant fallback for local installs.

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running (~50 MiB).

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8790, cron socket on 127.0.0.1:8791
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`EMAIL_QUALITY_KEY`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `MJML_*`) in `.dev.vars`. Regenerate
with `npm run selfhost:build` after any code, config or secret change, then
restart (or `kill -USR2` the script to restart workerd in place). State (TENANTS
KV, Durable Objects) lives in `.wrangler/state/v3`; back it up.

1. **Proxy.** Serve an https name through nginx to `127.0.0.1:8790`
   ([`docs/nginx-selfhost.conf`](docs/nginx-selfhost.conf)). The CMS accepts only
   https, public-hostname plugin URLs (plain http only for `localhost`).
2. **Move the tenant record; keep its `signKey`.** Re-enrolling mints a new
   `signKey`, which breaks QR codes and RSVP links already sent. Copy the
   existing record instead, with workerd stopped (it holds the CMS secret):

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```

3. **Point the CMS at it.** Admin → Plugins → events → Edit, set the URL to the
   new https origin.
4. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   The plugin's calls to that origin then go straight to the local port
   instead of out through DNS, nginx or Cloudflare. They carry
   `CF-Connecting-IP: 127.0.0.1`. The CMS must rewrite requests to its
   canonical origin, as its `server.mjs` and `server-workerd.mjs` do when
   `CANONICAL_ORIGIN` is public.
5. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/srv/cms-plugin-events
   ExecStart=/srv/cms-plugin-events/scripts/workerd.sh
   Environment=CRON_SECONDS=0
   Restart=always
   ```

Differences from Cloudflare:

- **QR ticket PNG download answers 503**: it needs Cloudflare Browser Run. The
  SVG QR codes and labels are unaffected.
- **No `IMPORT_FILES`**: guest imports parse uploads in-process.
- **Email goes through AWS SES** (no `send_email` binding off Cloudflare).
  Scheduled blasts need `[triggers] crons` in the self-host config plus
  `CRON_SECONDS=60`; a queue, if enabled, is held in memory.
- **Outbound fetches reach public addresses only**, apart from the
  `CMS_LOCAL_ADDRESS` route. Without that route, the CMS hostname must resolve
  to a public IP that the server can reach itself.
- Cloudflare's subrequest cap does not apply; import passes stay bounded anyway.

## Email delivery setup

EDM sending has two interchangeable backends. `deliverQueuedEmail`
([`src/edm.ts`](src/edm.ts)) picks one per send:

1. **AWS SES** — used whenever `AWS_SES_REGION` + `AWS_ACCESS_KEY_ID` +
   `AWS_SECRET_ACCESS_KEY` are all set (takes precedence over the binding).
2. **Cloudflare Email Service** — the `EMAIL` (`[[send_email]]`) binding,
   used otherwise.

Either way `EMAIL_FROM` is the default sender; an EDM's own **Sender email**
field overrides it per-EDM. With neither backend configured, sends fail with a
config-hint error. To switch backends, add or remove the SES credentials —
there is no separate toggle.

### Option A — Cloudflare Email Service

Only works when the sender domain's DNS is hosted **on Cloudflare** (the
service verifies the sender there). Uncomment in `wrangler.toml`:

```toml
[[send_email]]
name = "EMAIL"

[vars]
EMAIL_FROM = "events@example.com"
```

### Option B — AWS SES (any DNS host)

Ported from the legacy eventuai admin (`config/mail.mjs`), so its verified SES
identities carry over. [`src/ses.ts`](src/ses.ts) calls the SES v2 `SendEmail`
API with a WebCrypto SigV4 signature — no AWS SDK. The IAM key needs
`ses:SendEmail`; verify the sender identity in SES first.

```bash
wrangler secret put AWS_ACCESS_KEY_ID
wrangler secret put AWS_SECRET_ACCESS_KEY
```

```toml
[vars]
AWS_SES_REGION = "ap-southeast-1"
AWS_SES_CONFIGURATION_SET = "default"   # optional: bounce/open tracking
EMAIL_FROM = "events@example.com"
```

Local dev: put the same values in `.dev.vars` (gitignored). Optional
`AWS_SESSION_TOKEN` supports temporary STS credentials; `AWS_SES_ENDPOINT`
overrides the API endpoint (tests).

### Blasts, scheduling, and per-tenant senders

- **Guest-list blasts** additionally need the `MAIL_QUEUE` queue
  (producer + consumer), and **scheduled blasts** the cron trigger — see the
  commented blocks in [`wrangler.toml`](wrangler.toml). Test sends
  (EDM editor → send-test) work without the queue.
- **Billing retries:** Auto Send forms carry a batch ID. Callers of
  `POST /edm/:id/send-list` can pass a form field `batch_id` with 1–64 ASCII
  letters, digits, underscores, or hyphens. Reuse it when retrying the same
  send and use a new one for a new send. The CMS upgrade for `charge_id` is
  required for billing deduplication. Queueing and email delivery have their
  own retry behavior. The queue consumer acknowledges each successful send
  immediately and retries failed messages individually.
- **Queue progress:** Blasts use the `EDM_QUEUE_PROGRESS` Durable Object
  binding in `wrangler.toml`. It stores progress per tenant and batch without
  saving message bodies or recipient email addresses. After a confirmed
  rejection, resume with the same batch ID to start at the first unqueued
  message. Scheduled blasts retry confirmed rejections on the next cron tick.
  Keep the original EDM and recipient list until the batch finishes.
  Run `npm run test:edm-queue:workerd` to exercise the checkpoint with local
  Workerd and Queues. The test injects a confirmed rejection before the second
  chunk, restarts Workerd with the same SQLite storage, and verifies that only
  the remaining emails reach the queue consumer.
- **Unknown outcomes:** If acceptance is unclear, the batch pauses. Open the
  review link from the send response, or use
  `/admin/plugins/events/edm/<edm-id>/queue-review?list_id=<list-id>&batch_id=<batch-id>`.
  For scheduled blasts, use the logged batch ID and append `&scheduled=1`.
  Check queue and delivery records for the attempt shown on the review screen.
  Choose **Confirmed accepted** to skip the uncertain chunk or **Confirmed not
  accepted** to send it on the next resume. Leave the batch paused if those
  records cannot establish the outcome. If billing itself was interrupted,
  use the CMS credit ledger to review that attempt.
- **Multi-tenant:** all of the above are plain env vars, and each TENANTS
  record's `vars` overlay the env before delivery — so one tenant can carry its
  own `AWS_SES_*` / `EMAIL_FROM` (e.g. route only that tenant through a
  different SES account, or mix backends across tenants). Tenant vars overlay
  last and win.
- **Verify** with the EDM editor's test-send: SES deliveries arrive with
  `X-SES-*` headers; misconfiguration surfaces the backend's own error in the
  admin panel (e.g. SES "Email address is not verified").

## Credit costs

Every chargeable action is declared in `src/manifest.json` under `credits`; an
admin sets the prices in the CMS under **Plugins → Events → Credits**, and the
host does the charging. Costs are metered in one of the CMS's two currencies:

- **Credits** (default, no `currency` field) — page creates, EDM sends, guest
  imports, exports and the rest of the admin actions.
- **Diamonds** (`"currency": "diamond"`) — `send_sms` and `send_whatsapp`.
  Message delivery costs the operator real money, so it is billed from the
  premium wallet, which has its own per-user balance and shared pool and never
  draws on a user's credits.

The two message costs are **declared ahead of the sender**: they can be priced
today, and the guest blueprint already carries `@phone`, but this plugin has no
SMS or WhatsApp delivery path yet, so nothing charges them. Whatever ships that
delivery charges them the same way EDM sends do:

```ts
await cms.chargeCredits('send_sms', recipients.length, { entityType: 'guest_list', entityId: listId });
```

A 402 from that call means the diamond wallet is short; the admin error panel
reads the `credit.currency` the host returns and tells the user which balance
to top up.

## Status

- [x] All event/RSVP/EDM blueprints + blocks + block lists + event taxonomies;
      3-section admin
- [x] Signed QR `/qr` + `/sign` (real QR matrix, HMAC via Web Crypto)
- [x] Bespoke EDM and guest editors plus a new-event setup view as plugin page views
- [x] Guest lists, guest management, CSV import/export, label designer
- [x] Signed RSVP links (multilingual, `?edm=`) — the form itself is served by
      the standalone `worker-rsvp` Worker from the published DB
- [x] Render/send email, scheduled blasts, Cloudflare Email Service or AWS SES
      backend (code done — see [Email delivery setup](#email-delivery-setup))
- [x] Add/remove guests from the contact database (per-list Contacts page;
      reads `contact` pages via manifest `readTypes`)
- [x] Event archive (guest↔contact reconciliation review + archived flag;
      archived events hidden from the index)
- [x] EDM unsubscribe links (per-recipient `{{unsubscribe_url}}` token;
      the route itself is served by worker-rsvp)
- [ ] RSVP response storage (submits keep the interim draft-guest update)
- [ ] Contact `event_history` write-back on archive (events plugin is
      read-only on `contact` pages — belongs to the contacts plugin)


## Source mapping

`controller/admin/{Event,Lead,RSVP,Edm}.mjs`, `controller/{RSVP,QRCode,Cron}.mjs`,
`config/cms.mjs`, `config/mail.mjs`.

## Guest profiles and eDM recipients

Guests have a full page name plus separate display name and bio. The guest editor
uses one editable full-name field; CSV exports retain `name` and add resolved
`first_name`, `last_name`, `display_name` and `bio` columns. Name splitting follows
the legacy multilingual/title/compound-surname rules. Imports preserve multiline
bios. Contact add/refresh copies the first weighted nickname, bio, split names
and effective primary eDM address; empty contact profiles do not erase guest
nicknames or bios. `{{display_name}}` falls back to the guest's full name in eDMs.

The contacts plugin owns the `primary_email` preference. Recipient resolution
accepts a selection only while it belongs to the contact, otherwise falling back
to personal, work, general work, then assistant email. Existing guests remain
snapshots: use **Update from contact** to apply a changed primary address/profile.

Enable **CC assistants** on an eDM to send CC through the immediate, queue and
SES paths. For linked contacts, current assistant addresses are resolved at send
time so old spouse-inclusive snapshots cannot be delivered. Addresses are
validated and deduplicated against the recipient. An unreadable linked contact
blocks CC-enabled sending rather than using stale addresses. Unlinked guests
retain explicitly entered guest CC addresses. Queued list blasts batch-read
linked contacts rather than issuing a lookup per guest.

Refresh the plugin manifests after deployment so the CMS sees the new profile
fields and publish projection. This change does not require a new JavaScript
asset approval. Public RSVP form token presentation remains owned by worker-rsvp.

## RSVP links, response chronology and QR captions

**Copy RSVP Link** appears in each guest-list row once an EDM is selected,
including for guests without email. It uses the guest's preferred language and
the same signed URL as email. Preparing a link publishes the event, list, EDM
and guest first; it does not send mail or change invitation history. The action
requires email-management access and is disabled for archived events. Without
clipboard access or the approved script, a manual-copy input/page remains usable.

Guest Responses sorts confirmed/declined response history by normalized UTC
reply timestamps. Check-ins and contact-refresh status copies do not reorder an
existing reply. Guests without dated reply history fall back to their update
date; unknown dates sort last. Dates display in the CMS timezone.

In the guest editor, **Main guest QR label** sets `qrcode_label`; each remaining
plus guest has an indexed **Plus guest QR label** (`plus_one_qrcode[].label`).
Labels override the ticket's organization caption without changing the scan
payload. Blank labels restore the usual caption. Main and plus tickets render
these labels in SVG/PNG and in the EDM QR block, with UTF-8 support. Ticket image
URLs use content revisions so caption edits cannot reuse a stale image even
within the same timestamp second. When an RSVP creates an independent named
companion, its initial slot label is copied to its own main QR label; subsequent
edits use that companion's guest editor.

After deploying, refresh the events manifest for the fields and asset declaration,
then approve `/assets/copy-rsvp-link.js` under the plugin's Assets settings to
enable one-click clipboard copying. The manual-copy fallback works before approval.

## Guest import compatibility

Guest-list and event imports accept CSV, XLSX and XLS files. Event imports read every populated sheet: a guest-list column selects the destination, otherwise the sheet name becomes the list name. Sheets targeting the same list are combined. Formatted source numbers retain leading zeros; contact-ID-only rows resolve their names from linked contacts.

`Source No.` is stored and exported as `source_no`. Imports match source numbers before email/name fallback and reconcile explicit guest/contact identifiers. Duplicate source numbers within a list, ambiguous existing matches, conflicting identifiers and duplicate list names stop the import before writes. Event imports validate every destination list before creating lists or guests. A source-matched name change updates the existing guest while preserving RSVP and check-in history.

Uploads are limited to 10 MB, 100 sheets, 50,000 rows per workbook and 512 columns per sheet; normalized preview data is capped at 20 MB. Contact workbook and UTF-8 vCard compatibility lives in the import-export plugin, reached through the contacts plugin's import links.

Events uses Import / Export's `ImportFiles` service binding for workbook
decoding and to stage the reviewed source for up to one hour. Events keeps the
list-scoped preview, match rules, and apply actions. Confirm and continuation
send the import ID, scoped to the CMS tenant, signed-in user, and target event
or list. Contacts imports use the same decoder and staging storage through
Import / Export's admin screens.

Deploy the Import / Export Worker with the `ImportFiles` entrypoint before
deploying the Events Worker with the binding. For local development, run
`npm run dev -- -c wrangler.toml -c ../cms-plugin-import-export/wrangler.toml`
from this directory. Standalone Events configurations can omit the service
binding to use the local decoder and existing review form.

## Restored staff operations

The event guest-list screen supports selecting and deleting multiple lists. It checks every selected list against the event and protects Adhoc before writes. Guests are trashed before their list, in bounded passes with continuation and a manual retry when a pass makes no progress. Archived events and users without delete permission cannot run the action.

EDMs include a localized `sms_text` textarea using the normal CMS save contract and language fallback placeholder. This restores composition only; no SMS provider or sending action is introduced.

## Guest emails are personal data

The manifest labels `guest.email`, `rsvp_registration.email` and `mail_preview_list.user[*].email` in `sensitiveFields`. Phones are deliberately not labelled. For the labelled emails the CMS:

- encrypts them at rest, so it needs `PII_KEYRING`; without it, saving a guest or registration fails;
- finds guests by email only for a signed-in user with `pii:reveal`. Names and phones stay searchable for everyone with access;
- removes them from published pages. Public RSVP pages then have no address for the `{{ email }}` and `{{ contact }}` tokens, and the unsubscribe page does not show one.

A CMS that masks contact details sends plugins `***` for names, emails and phones, whether or not they are labelled. Events asks for the real values with the `reveal:guest`, `reveal:contact`, `reveal:rsvp_registration` and `reveal:email_quality` capabilities. An administrator approves each one under Plugins → Page types. A signed-in user also needs `pii:reveal`; scheduled sends have no user and need only the approval. Approve all four: with only some, Events refuses what it cannot match safely. Until then it refuses the actions that would mix people up or send nothing: emailing guests, removing duplicates, converting registrations, adding contacts as guests, merging guests into contacts on archive, and importing rows without a guest ID, guest number, contact ID or Source No. into a list that already has guests.

## Primary guests and verified email quality

Saved guests have a **Primary guest** action. Search the event's main guests, select one across its guest lists, or clear a manual link. The action rejects other events, self-links, companion chains, dependent guests, archived events and stale selections; RSVP-managed companion relationships remain managed by their response. Activity and RSVP/check-in history are preserved. Search uses paginated CMS matching rather than local name filtering.

Guest-list badges use the Contacts plugin's per-email `email_quality` records. Good/risky auto-send groups use actual verification when available (invalid addresses are excluded); addresses without a record retain syntax-based classification. This requires a refreshed Events manifest with the `email_quality` read delegation and the refreshed Contacts manifest that registers the draft-only quality type. Records are found by a keyed slug, so the Events Worker needs the same `EMAIL_QUALITY_KEY` secret as the Contacts Worker (`wrangler secret put EMAIL_QUALITY_KEY`); without it the guest-list page shows an error.

### Unattended jobs

Enable scoped service identity on the host and provision a separate grant for each enabled job and tenant.

| Private tenant variable | Job |
| --- | --- |
| `SERVICE_TOKEN_RSVP` | Apply incoming RSVP responses |
| `SERVICE_TOKEN_TEMPLATES` | Create sample email templates for new events |
| `SERVICE_TOKEN_MAIL` | Dispatch scheduled mailing lists |

Store tokens in the tenant's private variables. Only single-tenant legacy installations use Worker secrets as a fallback. Keep credentials out of browser data, queue messages and logs. Grant only the page types and actions the job needs. Use `page-read` for lookups, `page-update` for state changes and `page-create` for unpriced creations. Priced creations require a verified user. Hooks return 503 if the required job cannot authenticate. Rotate the grant on both sides before revoking its previous token.
