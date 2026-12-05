# Racket Club

A free, open-source booking app for badminton coaches. Students sign in with Google, book
classes and keep a profile; the coach runs everything from an admin console. It runs entirely
on AWS serverless services in the coach's own AWS account, and everything beyond the core
(stringing, gamification, themes, messaging apps, socials, tournaments) is a plugin.

"Racket Club" is the project name. Each coach sets their own app name, logo, colours and theme,
so their students see the coach's brand.

> Status: Phase 0 (foundations). See the design plan for the roadmap.

## For coaches: deploy in one click

**[Launch Stack in Sydney (ap-southeast-2)](https://ap-southeast-2.console.aws.amazon.com/cloudformation/home?region=ap-southeast-2#/stacks/quickcreate?templateURL=https%3A%2F%2Fracket-club-releases-ap-southeast-2.s3.ap-southeast-2.amazonaws.com%2Flatest%2Fracket-club.template.json&stackName=RacketClub)**: the latest release. Each
[release](https://github.com/martinpham97/racket-club/releases) has its own link too.

1. **An AWS account.** Create one at aws.amazon.com and choose the **Paid** plan (you still get
   the sign-up credits; the free plan can't run this app).
2. **Ask AWS to enable CloudFront**, if the account is new. New accounts are often blocked from
   creating CloudFront (the service that serves your app) until AWS Support verifies them, and
   the deploy then fails with _"Your account must be verified before you can add new CloudFront
   resources"_. To avoid that: in the AWS console, open **Support → Create case → Account and
   billing**, and ask them to enable CloudFront for your account. It can take a day or two.
   If a deploy has already failed this way, delete the failed `RacketClub` stack first, then
   deploy again once AWS confirms.
3. **Click Launch Stack** above while signed in to your account. Fill in your app name and your
   email. **AdminMfa** is `Required` by default: you'll confirm each sign-in with an
   authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password...).
   We recommend keeping it, since your account can see all your students' details. Choose `Off`
   for password-only sign-in; you can't turn it back on later without a new install. Tick
   _"I acknowledge that AWS CloudFormation might create IAM resources"_, and click
   **Create stack**.
4. **Wait about 10 minutes**, until the stack shows `CREATE_COMPLETE`. You get two emails: a
   temporary password, and an AWS alerts subscription to confirm.
5. **Open your app**: the link is on the stack's **Outputs** tab (`AppUrl`). Sign in with your
   email and the temporary password, choose a new password and (unless you chose `Off`) scan the
   QR code with your authenticator app.
   Then follow the setup steps in the app (Google sign-in for your students, and so on).

The Basic setup costs about US$1 a month for 100 students. Your data stays in your account:
deleting the stack keeps the database, uploads and user accounts.

## For developers

Requirements: Node.js 22+, pnpm 10+, Docker (for AWS Emulator, see `docs/testing.md`).

```bash
pnpm install
cp .env.example .env
pnpm dev          # web app + API with hot reload + AWS Emulator + mock sign-in
pnpm seed         # demo coach, 20 students, a term of classes, bookings and invoices
```

| Command                   | What it does                                            |
| ------------------------- | ------------------------------------------------------- |
| `pnpm test`               | Unit tests (required to pass, with coverage thresholds) |
| `pnpm test:int`           | Integration tests against AWS Emulator                  |
| `pnpm test:e2e`           | Playwright end-to-end tests                             |
| `pnpm lint`               | Biome lint and format check                             |
| `pnpm create-plugin <id>` | Scaffold a new plugin with tests                        |
| `pnpm sandbox`            | Deploy a personal stack to your AWS account             |
| `pnpm sandbox reset`      | Empty that stack's data and users, keeping the coach    |
| `pnpm sandbox race`       | Race bookings for the last seat on that stack's table   |

### Repository layout

```
apps/web            React PWA (student app and /admin console)
apps/api            Hono API, plugin loader, Lambda handlers
packages/core       Domain logic: classes, sessions, bookings, invoices
packages/plugin-sdk definePlugin(), hooks, filters, UI slots, themes, test helpers
packages/i18n       Core translations (en, vi) and translation checks
plugins/            First-party plugins (stringing, gamification, theme-court)
infra/              AWS CDK app (Basic and Advanced setup)
tools/              create-plugin generator
```

### Writing a plugin

```ts
import { definePlugin } from '@racket-club/plugin-sdk';

export default definePlugin({
  id: 'my-plugin',
  name: { en: 'My plugin', vi: 'Plugin của tôi' },
  version: '0.1.0',
  requiresCore: '^0.1.0',
  hooks: {
    'booking.created': async (event, ctx) => {
      ctx.log.info('booked', { sessionId: event.payload.sessionId });
    },
  },
});
```

Then add it to `racket-club.config.ts`. Themes are plugins with a `theme` field; see
`plugins/theme-court`.

## Licence

MIT. Plugins may use any licence their authors choose.
