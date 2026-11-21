# Legacy Eventuai → CMS plugin feature comparison

Reviewed 17 November 2026. This is an implementation backlog, not a migration or deployment.

## Scope and evidence

Compared local source and Git history in:

- Legacy admin: `/Users/colin/Documents/code/projects/eventuai/admin`, HEAD `d3a3453`.
- Events plugin: `/Users/colin/Documents/code/workers/cms-plugin-events`, HEAD `36cbb68`.
- Contacts plugin: `/Users/colin/Documents/code/workers/cms-plugin-contacts`, HEAD `011e3e6`.

The recent-change review covers July–November 2026, with a deeper comparison of the September–November changes. Routes, handlers, blueprints, rendered views and existing tests were inspected. Companion check-in, event-action, import-export and host search source were sampled to distinguish missing functionality from functionality moved elsewhere. This is not an exhaustive audit of those companion applications or the standalone public RSVP Worker.

Status meanings: **Missing** = no equivalent workflow found in the inspected plugin; **Partial** = some behavior exists; **Changed** = an equivalent exists with materially different semantics; **Moved** = another component owns it. Priorities are proposed implementation order, not incident severity.

## Highest-priority restoration work

1. Restore contact email selection and guest email/CC behavior together (C1, E2). Selection in contacts alone would not change event recipients.
2. Restore guest display name/bio, consistent name editing/export and response chronology (E1, E3, E5).
3. Restore safe import identity matching, especially Source No. (E7), before relying on repeated operational imports.
4. Add Copy RSVP Link and custom QR labels (E4, E6).
5. Review RFID pairing and event-clone semantics before deciding which legacy behavior to reproduce (E9, E11).

## Events: missing or changed

| ID | Priority | Legacy behavior/change | Current plugin finding | Restoration scope |
| --- | --- | --- | --- | --- |
| E1 | P1 | Nov 16: separate `display_name` and `bio`; copy the first weighted contact nickname and bio; import/export both; `{{display_name}}` falls back to full name. | **Missing.** The editor calls the page `name` “Display name”, but there are no separate profile fields in the guest blueprint, form or import/export mappings. Scalar token passthrough is insufficient: no fallback or contact profile copy. | Add both fields across blueprint, editor, import/export, contact add/refresh and email/form tokens. Preserve guest profile values when the contact supplies none. Review published field projection and public RSVP rendering. |
| E2 | P1 | Nov 16: use selected contact primary email; CC assistants only, deduplicate, exclude recipient and spouse. Legacy sending honors `cc_enable`. | **Changed/missing.** `contactToGuestFields` still selects personal → first-position work → general email and builds CC from spouse + assistants. More fundamentally, outbound email types, per-guest/bulk delivery construction and SES recipient mapping have no CC field, despite the `cc_enable` editor switch. | Share recipient rules with contacts; add assistant fallback, CC deduplication, and actual optional CC transport through immediate sends, queue and SES/binding. Rename the stale “assistants & spouse” switch. |
| E3 | P1 | Nov 16–17: reconcile page name with first/last names; recover export names from edited page names, including Chinese/compound surnames, titles and honours. Keep one page-name header field. | **Changed.** Separate first/last controls exist, but saves store the inputs independently. List/event CSV exports emit `name,last_name`, without the legacy name-resolution/splitting helper or `first_name` export column. Contact sync builds a full name without updating split names. | Port name reconciliation and export resolution, adapted to localized lect fields. Preserve explicit valid names; keep the full page name and separate nickname distinct. |
| E4 | P1 | Nov 16: Copy RSVP Link per guest, usable without an email/mail record, using the selected EDM and populated guest tokens. | **Missing admin workflow.** The plugin can mint signed RSVP URLs for email/preview, but no per-row copy control or corresponding admin link endpoint was found. | Reuse the current Worker RSVP URL/signature contract. Resolve and validate event/list/guest/EDM; ensure the destination has published context. Verify personalized public forms without sending an email. Legacy `direct-*` signatures require separate compatibility work. |
| E5 | P1 | Nov 16: Guest Responses uses latest confirmed/declined response date, ignores contact-refresh history, newest reply first. | **Changed.** `latestResponseDate` includes all response entries and check-ins, falling back to `updated_at`. A check-in/contact refresh can move an older RSVP to the top. | Select actual RSVP history only, excluding contact sync messages. Compare parsed timestamps and handle absent dates. Preserve feed pagination. |
| E6 | P2 | Nov 5: main `qrcode_label` and per-companion `plus_one_qrcode[].label` override printed QR text without changing the payload. | **Missing.** Existing ticket/name/organization/remark and companion QR support do not read either custom-label field; neither is declared in the guest blueprint. | Add main and per-slot label controls and apply them to PNG/SVG/email QR rendering. Keep payload identity unchanged and invalidate/re-key cached images when labels change. |
| E7 | P1 | Oct 13: list-scoped Source No. matching, duplicate Source No. rejection, conflict checks before matching another identity. | **Missing.** Import classification uses email or normalized name. `source_no` is not an identity key; `rsvp_custom_source_no` can survive only as ordinary custom data. CSV IDs are carried into creates, rather than used by this classifier to identify existing guests. | Restore explicit identity precedence/conflict rules with CMS global IDs and list membership validation. Cover changed email/name, reused emails, repeated source numbers, and disagreement between ID/contact/Source No. |
| E8 | P2 | Oct 30: workbook sheets can each contain multiple `guest_list_name` groups; preserve sheet-specific headers, contact-ID-only rows, and reject missing list names. | **Partial.** CSV `guest_list_name` grouping already exists, including merging groups by normalized name. The plugin accepts CSV text, defaults missing list names to `Imported`, and skips rows without a name; it does not provide workbook/sheet parsing or contact-ID-only resolution. | Keep existing CSV grouping. Add a legacy-format adapter for workbook input/contact-only rows and explicit blank-list validation if these operational files remain in use. |
| E9 | P2 | Oct 26: clone event, linked EDMs, tags and guest lists; remap EDM assignments; copy guest databases. | **Changed.** Event/list/guest duplication exists, with selectable scopes. It does not clone EDMs, drops list EDM assignments, resets guest status and removes check-in/response blocks. Legacy copies the guest database. | Choose and label “fresh invitations” versus “full copy” semantics explicitly. Restore EDM cloning/remapping and tag copying if full legacy parity is desired. Do not silently replace the current reset behavior. |
| E10 | P2 | Oct 26: select multiple guest lists and delete them together. | **Missing bulk workflow.** The plugin supports individual list deletion and whole-event cascade deletion; the guest-list table has individual delete forms only. | Add a selection UI and bounded bulk-list action, retaining event ownership checks and the protected Adhoc list rule. |
| E11 | P2 | Oct 13: event RFID pairing, main-ticket validation, event-wide badge uniqueness, expected-current-value conflict checks. | **Partial/moved.** Events has a manual `paired_qrcode` action that also checks in the guest. Check-in has `save-rfid` using `barcode`. Neither inspected save path provides the legacy duplicate-badge or expected-value protections. The two actions write different fields. | Consolidate badge meaning across events/check-in; restore scan → resolve main guest → pair RFID workflow and uniqueness/conflict checks. Keep pairing versus automatic check-in an explicit choice. WebUSB printing already exists in check-in. |
| E12 | P3 | Oct 26: editable localized EDM `sms_text`. | **Missing field.** No SMS text editor/blueprint field or send implementation was found in events. A `send_sms` credit declaration alone is not a feature. The cited legacy change adds composition text, not proof of an SMS delivery service. | Restore text authoring/token rendering if needed. Specify provider and sending behavior separately before implementing delivery. |
| E13 | P2 | Existing legacy primary-guest search and set/remove actions. | **Partial.** A numeric primary guest ID field and companion links/materialization exist, but no equivalent searchable manual set/remove workflow was found. | Add event-scoped selection and clear/unlink controls, validating membership and companion relations. Do not recreate legacy list-local ID ambiguity. |

## Contacts: missing or changed

| ID | Priority | Legacy behavior/change | Current plugin finding | Restoration scope |
| --- | --- | --- | --- | --- |
| C1 | P1 | Nov 16: “Primary email for eDM” selector across personal/work/general/assistant addresses; effective-email badge; case-insensitive matching and fallback when selection is stale. | **Missing.** Contact blueprint has no `primary_email`, authoring uses the generic host editor, and `contactRow`/typeahead pick the first email from `contactEmails`. | Add stored selection plus an appropriate editor/read presentation. Share effective-recipient resolution with event contact copying/sync (E2). Deduplicate choices and preserve fallback semantics. |
| C2 | P2 | Oct 27 verifier CSV fix: normalize BOM/headers, prefer `email` over a person's `name`, allow legacy name-as-email, map good/ok/risky/unknown/bad/invalid to numeric quality, retain result/free/source/contact linkage. Quality is keyed by email. | **Changed/missing.** Contacts stores one `email_status` on the contact, with a generic verifier request/response. No verifier-report CSV adapter or per-email quality/result/free model exists. A contact with several emails cannot represent different outcomes. | Define per-email quality storage and compatibility mapping, then add verifier-result import/update and read badges. A generic contact CSV import is not a substitute for this adapter. |
| C3 | P2 | Email-quality lookup covers personal, work, general, assistant and spouse addresses; quality is displayed on contacts and guest lists. | **Partial.** `contactEmails` collects personal/work/general only. Quality submission takes the first address and writes a contact-wide status. Events uses a syntax heuristic for its good/risky email split. | Separate email inventory/quality lookup from eligible eDM recipients: spouse may be audited while remaining excluded from CC. Integrate actual quality into relevant contact/guest displays and recipient decisions. |
| C4 | P2 | Legacy XLSX/VCF/contact column mapping, contact/source/name duplicate matching, safe/conflict previews and append/overwrite modes. | **Moved, with compatibility gaps.** Contacts intentionally removed import/export on Nov 8. Generic import-export supports CSV, repeated fields, tags, preview and modes, but matches by ID/slug and uses lect-path columns rather than legacy contact columns. Legacy contact matching also uses source/name data. | Keep import/export in its existing owner. Add legacy file/column conversion and contact-specific matching there or in a conversion stage; verify repeated fields/tags and no-loss append semantics. Do not restore a second generic importer inside contacts. |
| C5 | P3 | Contacts advanced search with paths, tags, AND/OR and export. | **Moved; navigation gap.** Host advanced search and import-export advanced-search export exist. Contacts plugin exposes only `q` search and has no direct advanced-search entry. | Add a contact-scoped host search link and appropriate export link; verify enabled host features/permissions. Do not duplicate the search engine. |
| C6 | P2 | Find duplicate contacts across the relevant contact data. | **Partial.** Email/name duplicate checks inspect at most 50 search candidates; assistant/spouse emails are absent from `contactEmails`. Can omit matches beyond the candidate cap. | Paginate/perform scoped exact matching and define which address classes should identify duplicates. Test >50 candidates and normalized emails. |
| C7 | P3 | Legacy user-usage report. | **Missing, already documented.** Contact-quality tiers are implemented; user-usage is explicitly not ported because it needs host audit information. | Put usage reporting in the host or expose an appropriately scoped reporting contract; do not grant raw audit-table access just to mimic the old controller. |

## Already present or owned elsewhere

These should not be added as duplicate implementations:

| Feature | Current location / qualification |
| --- | --- |
| Event archive, merge guests into contacts, archive-only, restore | Events `src/archive.ts`; resumable passes and tests. Older migration route notes claiming archive is absent are stale. Exact merge-field coverage is a separate concern from presence of the workflow. |
| Event/list/guest duplication | Events `src/index.ts`; exists, but E9 records semantic differences. |
| Multiple guest lists in one CSV | Events `parseEventImportGroups`; E8 records workbook/identity differences. |
| Guest custom-field selection/editing, color/status, paused sending | Events `src/rsvp.ts`; older route notes claiming these are absent are stale. |
| Contact add/remove and single/all guest refresh | Events `src/rsvp.ts`; profile/email mapping needs E1–E3. |
| Main/plus-guest QR codes, named companion details | Events `src/rsvp.ts`, `src/plus-guests.ts`, `src/submissions.ts`; custom text overrides remain E6. |
| Personalized QR email rendering | Events shared QR placeholders and per-guest substitution in `src/edm.ts`; the old Nov 5 template fix should be validated by behavior, not copied literally. |
| Scheduled event actions/birthday filtering | Companion `cms-plugin-event-action/src/actions.ts`; recurring date filters, manual/scheduled runs, email/webhook delivery exist. Exact N-days-before/local-time legacy presets were not exhaustively checked. |
| Door scanning, RFID value storage, sessions, WebUSB printing | Companion `cms-plugin-checkin`; pairing protections remain E11. |
| Contact CRUD, repeated positions/assistants/nicknames/bio, tags | Contacts blueprint + host CMS editor; contact optional email/phone fields carry no explicit required marker in the plugin blueprint. Sep 18's removed legacy browser-required checks should not be reintroduced. |
| Organizations, organization typeahead/backfill | Contacts already adds this functionality; retain it. |
| Contact CSV import/export and advanced search | Generic import-export + host search, subject to installation/approval/permissions. C4/C5 record remaining integration gaps. |

## Source entry points for implementation

Legacy references:

- Profiles/names: [GuestName.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/GuestName.mjs), [GuestNameSplit.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/GuestNameSplit.mjs), [GuestTokens.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/GuestTokens.mjs).
- Email rules: [Contact.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/Contact.mjs:11); CC sending: [admin/RSVP.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/controller/admin/RSVP.mjs:167).
- Copy link: [admin/RSVP.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/controller/admin/RSVP.mjs:1142), [RSVPDirectLink.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/RSVPDirectLink.mjs).
- Response chronology: [GuestResponse.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/GuestResponse.mjs).
- QR text: [QRCodeText.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/QRCodeText.mjs).
- Import identity/grouping: [importer/Lead.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/importer/Lead.mjs:38), [GuestListImport.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/GuestListImport.mjs).
- Clone/bulk lists: [admin/Event.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/controller/admin/Event.mjs:165), [bulk-list deletion](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/controller/admin/Event.mjs:825).
- RFID protections: [RFIDPairing.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/RFIDPairing.mjs).
- Quality normalization: [EmailQuality.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/helper/EmailQuality.mjs:13).
- Contact search/import: [admin/Contact.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/controller/admin/Contact.mjs:734), [importer/Contact.mjs](/Users/colin/Documents/code/projects/eventuai/admin/application/classes/importer/Contact.mjs:46).

Target references:

- Guest form/contact copy/import/export/QR: [events rsvp.ts](/Users/colin/Documents/code/workers/cms-plugin-events/src/rsvp.ts:1167).
- Response feed/clone: [events index.ts](/Users/colin/Documents/code/workers/cms-plugin-events/src/index.ts:1110), [clone](/Users/colin/Documents/code/workers/cms-plugin-events/src/index.ts:677).
- Email recipients/tokens: [events edm.ts](/Users/colin/Documents/code/workers/cms-plugin-events/src/edm.ts:837), [token builder](/Users/colin/Documents/code/workers/cms-plugin-events/src/edm.ts:1141), [SES](/Users/colin/Documents/code/workers/cms-plugin-events/src/ses.ts).
- Contact fields/list/duplicates: [contacts manifest](/Users/colin/Documents/code/workers/cms-plugin-contacts/src/manifest.json:64), [contacts.ts](/Users/colin/Documents/code/workers/cms-plugin-contacts/src/contacts.ts:84), [cms.ts](/Users/colin/Documents/code/workers/cms-plugin-contacts/src/cms.ts:76).
- Quality: [contacts email-quality.ts](/Users/colin/Documents/code/workers/cms-plugin-contacts/src/email-quality.ts).
- Companion RFID writes: [check-in admin.ts](/Users/colin/Documents/code/workers/cms-plugin-checkin/src/admin.ts:640), [checkin-actions.ts](/Users/colin/Documents/code/workers/cms-plugin-checkin/src/checkin-actions.ts:222).
- Moved features: [event actions](/Users/colin/Documents/code/workers/cms-plugin-event-action/src/actions.ts), [import-export README](/Users/colin/Documents/code/workers/cms-plugin-import-export/README.md), [host advanced search](/Users/colin/Documents/code/workers/cms/src/features/search/render.ts).

Useful legacy commits: `56b8b45` (profiles/direct link/primary email), `d3a3453` and `e99e9dd` (names), `0a1cde1` (response ordering), `ba9331f`/`1be9ee0` (QR labels), `79c6a78` (list grouping), `1272ebc` (Source No.), `2b5d05e` (RFID), `e2f2677` (bulk lists), `1c5850a` (clone/SMS text), `9c983fb` (quality CSV), `61ce91c` (optional contact methods).

## Suggested delivery batches and acceptance checks

1. **Contact email + guest profile/name parity:** C1, E1–E3. Tests for selected/stale/assistant-only recipients, case-insensitive CC deduplication, spouse exclusion, CC enabled/disabled through queue and SES, weighted nickname, empty-profile preservation, name-only and split-name edits, Chinese/compound/title export cases.
2. **RSVP staff workflow:** E4–E6. Tests for publish-before-link usability, relationship validation, localized guest tokens, reply sorting unaffected by check-in/contact refresh, and custom QR labels preserving scannable identity.
3. **Operational imports:** E7/E8/C4/C6. Tests for repeated files, shared emails, Source No. conflict rejection, CMS-global ID collisions, contact-only rows, multi-list workbooks and legacy contact columns/repeaters/tags.
4. **Event operations:** E9–E13. Define clone semantics, then test EDM remapping, bulk-list scoping, duplicate badge/concurrent pairing rejection and manual primary-guest selection. SMS delivery remains separately specified.
5. **Quality and navigation:** C2/C3/C5/C7. Test verifier CSV aliases/BOM, different outcomes for two emails on one contact, all address classes, bounded verifier writes and host feature/permission integration.

## Verification and limitations

- Events: `npm run typecheck` passed; `npm test` passed, **214 tests / 9 files**.
- Contacts: `npm run typecheck` passed; `npm test` passed, **26 tests / 1 file**.
- These are baseline checks, not proof that missing legacy scenarios work. No regression tests or application code were changed during this comparison.
- No live data, contact records, secrets, mail deliveries, verifier calls, imports or deployments were used.
- Installed production plugins, approved assets/delegated types, actual user permissions and public-link compatibility were not exercised. Verify these in an integration environment before declaring end-to-end parity.

## Restoration progress (17 November 2026)

Implemented locally in five batches; deployment and live integration remain separate:

- Batch 1: E1–E3/C1 — guest profiles/names and effective eDM recipient/assistant CC behavior.
- Batch 2: E4–E6 — Copy RSVP Link, response chronology, main/companion QR labels.
- Batch 3: E7/E8/C4 — Source No. conflict checks, multi-list workbooks and legacy contacts via import-export.
- Batch 4: E10/E12/C5/C6 — bounded selected-list deletion, localized SMS composition, host advanced-search navigation and paginated exact duplicate checks including assistant/spouse inventory. SMS delivery is outside the legacy text-authoring feature.

- Batch 5 (20 November): E13/C2/C3 — event-scoped primary-guest search/set/unlink for manual relationships, preserving RSVP-managed companion ownership; per-address draft quality records, legacy verifier CSV preview/import, per-address manual statuses, bounded verifier submissions across all address classes, contact/guest-list badges and actual-quality auto-send groups. Legacy contact-wide status API/fallback remains available. Refreshed manifests/read delegation are required when deploying.

Remaining: E9 event clone EDM/tag/history semantics; E11 coordinated RFID pairing protections; C7 host-backed usage reporting. Existing host gates still control advanced search/export; installed production capabilities have not been exercised.
