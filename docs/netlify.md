# Deploy on Netlify

Netlify builds wacrm with its OpenNext adapter automatically (no plugin
to pin). The automation and flow crons run as Netlify Scheduled
Functions, so no external pinger is needed.

This path is meant for a low-traffic pilot on the Free plan. For
production, see [docs/cloudflare.md](./cloudflare.md) or any Node host.

## What's in the repo

| File                                     | Purpose                                             |
| ---------------------------------------- | --------------------------------------------------- |
| `netlify.toml`                           | Build command, Node 22, and the cron schedules.     |
| `netlify/functions/cron-automations.mts` | Calls `GET /api/automations/cron` every 5 minutes.  |
| `netlify/functions/cron-flows.mts`       | Calls `GET /api/flows/cron` every hour.             |
| `netlify/lib/cron.mts`                   | Shared helper: sends `x-cron-secret`, 25 s timeout. |

## Environment variables

Site configuration → Environment variables. Scope: _All_ (builds and
functions). Mark the secret ones as _Contains secret values_.

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `NEXT_PUBLIC_SITE_URL` (`https://<site>.netlify.app`)
- `SUPABASE_SERVICE_ROLE_KEY` (secret)
- `ENCRYPTION_KEY` (secret)
- `AUTOMATION_CRON_SECRET` (secret)
- `META_APP_SECRET` (secret), `META_APP_ID`
- optional: `NEXT_PUBLIC_APP_LOCALE`, `META_API_VERSION`

`NEXT_PUBLIC_*` values are inlined at build time, so changing them needs
a new deploy.

## Credits on the Free plan (300 a month, hard limit)

When the credits run out, every site on the team is paused until the
next cycle. Rates as of December 2026 ([source](https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/how-credits-work/)):
production deploy 15, Functions compute 10 per GB-hour (functions run
at 1,024 MB), web requests 2 per 10,000, bandwidth 20 per GB. Failed
deploys are free.

| Item                         | Assumption                                                                 | Credits a month      |
| ---------------------------- | -------------------------------------------------------------------------- | -------------------- |
| Deploys                      | 3 production deploys                                                       | 45                   |
| Automation cron, every 5 min | 8,640 runs × about 2 GB-s (the scheduled function plus the route it calls) | about 50             |
| Flow cron, hourly            | 720 runs × about 2 GB-s                                                    | about 4              |
| Dashboard, API and webhooks  | 1 to 3 users, light use                                                    | about 40 to 80       |
| **Total**                    |                                                                            | **about 140 to 180** |

Every-minute automation cron would cost about 240 credits on its own,
so do not shorten the schedule on the Free plan. A Wait step therefore
resumes up to 5 minutes late.

Functions run in US East (Ohio) on the Free plan, and the region can't
be changed. With Supabase in Singapore, each database round trip adds
about 200 ms, so pages are slower than on a host near the database. Waiting time is billed
as compute.

Keep production deploys rare: batch changes, and turn off deploy
previews and branch deploys if you don't need them.

## Differences from a Node host

- Scheduled functions only fire on the published production deploy.
  Test one with _Functions → cron-automations → Run now_.
- Synchronous functions stop after 60 seconds, which caps `after()` work
  (webhook processing, broadcast resume) at the same limit.
