# Phase 1: Core MVP

**Gate to leave Phase 1:** the coach runs a real term with real students on their own
deployment: students sign up, book and get reminders, and the coach takes attendance and
marks invoices paid, without developer help.

Phase 1 is the one to protect (see `docs/design.md`, Roadmap). Plugin features wait for
Phase 2; email, SMS and online payments wait for Phase 3.

Work top to bottom; each task is one pull request (split a large one into parts, as in
Phase 0). A task is done only when its "Done when" items are all true and CI is green. Tasks
1.1 to 1.4 come first because the rest of Phase 1 builds on them.

## Foundations (from the Phase 0 review)

### 1.1 Plugin dispatch runs at least once

Today `PluginRegistry.dispatch` claims the idempotency key before the hook runs and releases
it only if the hook throws (`packages/plugin-sdk/src/registry.ts`). A Lambda timeout or crash
mid-hook leaves the claim for 7 days, so redelivery skips the hook and the event is lost.

- Claim with a status and a lease: `in-progress` with an expiry, then `done` after the hook
  returns. An expired `in-progress` claim can be taken again; `done` is skipped.
- Same contract in the memory store and `apps/api/src/data/idempotency.ts`.

**Done when:** an integration test kills a hook mid-run (claim left `in-progress`), redelivers
after the lease, and the hook runs to completion exactly once; the existing "runs exactly once"
tests still pass.

### 1.2 Append-only records in the plugin store

`PluginStore` has only `get`, `put` and `delete`, so the gamification ledger reads one array
item, appends in memory and writes it back. Concurrent events lose awards, and the item grows
toward DynamoDB's 400 KB limit. Fix the SDK shape before Phase 2 plugins are written against it.

- Add to `PluginStore`: conditional put (`ifNotExists`), query by key prefix, and a
  conditional transaction for balances (for example coins never below zero).
- Rewrite the gamification ledger as one item per entry, keyed by source id (idempotent), with
  the balance kept by a conditional update.
- Contract tests for each new primitive in `plugin-sdk/testing`, run against both the memory
  store and DynamoDB.

**Done when:** 20 parallel awards for one student all land; a repeated source id lands once; a
purchase that would take coins below zero is rejected; plugin namespace isolation tests still pass.

### 1.3 Plugins and auth fail safe

- `applyFilters` and slot rendering catch a failing plugin, log it and fall back to the
  unfiltered value or no slot (hooks already do this).
- Plugin routes declare their roles; core mounts them behind `requireRole`, defaulting to
  signed-in users.
- `lambda.ts` refuses `AUTH_MODE=mock`; an infra test asserts the API Lambda has
  `AUTH_MODE=cognito`.
- Public routes (`/api/health`, `/api/config`, `/api/theme.css`) are marked public explicitly,
  and CLAUDE.md's "every route declares its roles" names that exception.

**Done when:** tests show a throwing filter doesn't fail the request, an unauthenticated call
to a plugin route gets 401, and the Lambda entry point throws on mock auth.

### 1.4 Prove the booking transaction on real DynamoDB

- A sandbox script (or a sandbox-only test) fires parallel bookings for the last seat against
  `RacketClub-$USER` and checks the `TransactionConflict` retry in `data/bookings.ts`.
- Record the result in `docs/testing.md` ("Not proven here" goes).

**Done when:** the sandbox run shows exactly one booking for the last seat and no unhandled
`TransactionCanceledException`.

## Core features

### 1.5 Classes, terms and sessions

- Admin "Schedule": create and edit a class template (name, level, venue, day and time,
  duration, capacity, price per session or per term, term dates). Sessions are generated in
  the coach's timezone and stored in UTC.
- Cancel, move, or add a one-off session. Cancel and move emit events for 1.10 to notify.
- Content the coach types has an optional Vietnamese field.

**Done when:** a term generated across a daylight-saving change keeps the local start time;
cancelling a session with bookings emits one event per booked student.

### 1.6 Booking and cancelling

- Students see upcoming sessions, book a single session or a whole term (all-or-nothing
  transaction), and cancel up to the coach's cut-off.
- Optional coach setting: approve new students before they can book.
- A booking raises an invoice line (1.9); a cancellation inside the cut-off is refused with a
  reason, not an error.

**Done when:** e2e: a student books, sees it in My bookings, cancels before the cut-off and
can't cancel after it; a whole-term booking with one full session books nothing.

### 1.7 Waitlist

- Join the waitlist when a session is full; when a spot frees up, the next student is promoted
  in order, inside the same transaction that frees the seat.

**Done when:** an integration test with parallel cancellations promotes each waitlisted student
once, in order, and never exceeds capacity.

### 1.8 Roster and attendance

- Per-session roster on a phone; tick attendance. Ticks made offline are queued and synced.

**Done when:** e2e ticks attendance offline, goes back online, and the ticks are saved once.

### 1.9 Invoices and manual payments

- Invoices with line items, due date and a short unique reference (`BC-4821`), raised by
  bookings and term enrolments.
- Invoice screen shows the coach's PayID and bank details with the reference.
- Mark paid: method (cash, PayID or bank transfer, other), amount (partial allowed), note.
  Every change is an append-only, idempotent ledger entry with who and when. Refunds are
  ledger entries too.
- Credits and class packs drawn down per booking.
- Admin: unpaid list, invoices per student, CSV export.

**Done when:** part payments and a refund give the right balance; replaying a ledger entry
changes nothing; the CSV opens in Excel with correct cents-to-dollars formatting.

### 1.10 Notifications: inbox and Web Push

- In-app inbox for every message (works without push).
- `notifier` Lambda: renders in the student's language with ICU, respects per-type preferences
  and quiet hours, fans out to all push subscriptions, deletes subscriptions that return 410.
- VAPID keys generated at deploy and stored as an SSM SecureString parameter.
- Booking creates EventBridge Scheduler one-off reminders (24 h and 2 h, configurable);
  cancelling deletes them. A daily job sends payment due and overdue reminders.
- `ctx.notify` is wired to the notifier (it only logs today); gamification's notification text
  moves to i18n keys.

**Done when:** an integration test books, finds both schedules, cancels and finds none; a
recorded push fixture covers success and 410; inbox and push messages arrive in vi for a
Vietnamese-speaking student.

### 1.11 PWA, branded

- Manifest generated from branding settings (name, short name, icon, theme colour), not the
  hard-coded 'Racket Club' in `vite.config.ts`; the service worker's fallback push title comes
  from settings too.
- App shell cached; "my upcoming sessions" and "my bookings" readable offline.
- Install banner on Android and desktop; illustrated iOS "Add to Home Screen" guide; ask for
  notification permission after the first booking.

**Done when:** a coach who renames the app sees the new name in the installed manifest; e2e
covers offline My bookings; no "Racket Club" string remains in shipped UI outside defaults.

### 1.12 Student profile and privacy

- Edit profile (photo, phone, level, language, notification preferences), My bookings
  (upcoming and past), attendance history, balance and payment history.
- Plugin tab slot (stays empty until Phase 2 turns plugins on), rendered inside an error
  boundary so a failing plugin shows nothing instead of breaking the page (moved from 1.3).
- Download my data (JSON) and delete my account (Australian Privacy Act).

**Done when:** a student can see only their own records (API tests for every route); export
contains every core record for that user; delete removes them and their Cognito user, keeping
ledger entries anonymised.

### 1.13 Admin console

- Dashboard: today's sessions, spots left, unpaid total, new sign-ups.
- Students: search, view profile, approve, notes, adjust balance.
- Messages: announcement to a class or all students (push and inbox).
- Plugins: on/off switch and settings page link.
- Settings: branding (WCAG AA checked), languages, timezone, booking rules, staff accounts.
- "New version available" card that opens CloudFormation with the new template.

**Done when:** e2e walks each area as the coach; an assistant (staff) can't reach settings.

### 1.14 Setup wizard

- First admin login: branding, Google sign-in (exists), payment details, first class, plugins
  (preview only until Phase 2), invite students (link and QR code to print).
- CSV import of classes can follow after the gate if time is short.

**Done when:** e2e from a fresh deploy's first login to a published first class and an invite
link, in en and vi.

### 1.15 Pilot term (the gate)

- Deploy v0.2.0 for the coach from Launch Stack; run one term with real students.
- Keep a log of every issue the coach hits and every time a developer had to help.

**Done when:** the term finishes with no data loss or overbooking, and the coach needed no
developer for day-to-day work.

## Housekeeping (fit in alongside any task)

- `apps/web/playwright.config.ts` reads `API_PORT` from the repo-root `.env`, like Vite does.
- Fix the Biome warning (unused `coreVersion` in `packages/plugin-sdk/src/registry.ts`).
- `release.yml` runs `pnpm test:coverage`; CLAUDE.md says coverage is enforced by
  `test:coverage` (CI `check`), not `pnpm test`.
- Add a coverage threshold for `apps/api`.
- CloudWatch log retention on every Lambda log group.
- One SDK-level translation-parity test for every plugin (only stringing has one).
- README: one Launch Stack deploy per account and region (the Cognito domain is
  `rc-<account>-<region>`).
- Delete the unused `v0.1.0-rc.1` tag.
- Use Node 22+ locally to match `engines`.

## Not in Phase 1

Stringing and gamification features beyond what 1.2 needs (Phase 2); email, SMS, monitoring,
custom domain, backups and Stripe (Phase 3); messaging apps and other plugins (Phase 4).
