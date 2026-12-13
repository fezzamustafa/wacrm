# Deploy on Cloudflare Workers

wacrm runs on Cloudflare Workers through the
[OpenNext Cloudflare adapter](https://opennext.js.org/cloudflare). The
automation and flow crons run on a Workers Cron Trigger, so no external
pinger is needed.

## What's in the repo

| File                   | Purpose                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler.jsonc`       | Worker name, compatibility date, static assets, Cron Trigger (`* * * * *`).                                                                                                             |
| `open-next.config.ts`  | OpenNext config (defaults; every page is dynamic, so no incremental cache).                                                                                                             |
| `cloudflare/worker.ts` | Worker entry. `fetch` is the OpenNext handler; `scheduled` calls `/api/automations/cron` every minute and `/api/flows/cron` every 5 minutes, in-process, with `AUTOMATION_CRON_SECRET`. |
| `package.json` scripts | `cf:build`, `cf:preview`, `cf:deploy`, `cf:typegen`.                                                                                                                                    |

## Requirements

- **Workers Paid plan (USD 5/month).** The compressed worker is about
  4 MiB, over the Free plan's 3 MiB limit, and server-rendered pages need
  more than the Free plan's 10 ms CPU per request.
- A Supabase project with every migration in `supabase/migrations`
  applied.

## Variables

Build-time (inlined into the client bundle, so they must exist when
`opennextjs-cloudflare build` runs; in Workers Builds set them under
**Settings → Build → Variables and secrets**):

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `NEXT_PUBLIC_SITE_URL` (your `https://<name>.<subdomain>.workers.dev` or custom domain)
- `NEXT_PUBLIC_APP_LOCALE` (optional)

Runtime (Worker → **Settings → Variables and Secrets**, type _Secret_,
or `npx wrangler secret put NAME`):

- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (same values again; server code reads them at runtime)
- `SUPABASE_SERVICE_ROLE_KEY`
- `ENCRYPTION_KEY`
- `META_APP_SECRET`
- `AUTOMATION_CRON_SECRET`
- optional: `META_APP_ID`, `META_API_VERSION`, `ALLOWED_INVITE_HOSTS`

Use the _Secret_ type for runtime values: `wrangler deploy` replaces
plain-text dashboard variables with what is in `wrangler.jsonc`, but it
leaves secrets alone.

For local `wrangler dev` / `npm run cf:preview`, put the same values in
`.dev.vars` (git-ignored).

## Deploy

**From the dashboard (Workers Builds):** Workers & Pages → Create →
Import a repository → pick your fork. Project name must match `name` in
`wrangler.jsonc` (`wacrm`). Build command `npx opennextjs-cloudflare build`,
deploy command `npx opennextjs-cloudflare deploy`. Every push to the
production branch redeploys.

**From a terminal:** `npx wrangler login`, then `npm run cf:deploy`.

## Differences from a Node host

- **`after()` work is capped at about 30 seconds after the response.**
  OpenNext maps `after()` to `ctx.waitUntil`. The webhook's processing
  (store message, run automations, AI auto-reply) normally fits. A
  server-side broadcast resume (`/api/whatsapp/broadcast/[id]/resume`,
  public API `/api/v1/broadcasts`) can stop partway on a large audience;
  remaining recipients stay `pending` and _Resume_ picks them up. The
  dashboard's initial broadcast send runs from the browser and is not
  affected.
- **Outbound webhooks / custom AI endpoints** use the platform `fetch`
  after the same SSRF check (`isDeliverableUrl`, DNS over HTTPS). The
  undici socket-pinning agent is only used on Node. Workers cannot reach
  private networks, loopback or a metadata service, and refuse fetches
  to bare IPs, so the remaining rebinding window has nothing to hit.
  `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS` (Ollama on a LAN) cannot work from
  Workers.
- **`src/app/icon.tsx`** no longer sets `runtime = "edge"`: OpenNext only
  supports the Node.js runtime.

## Check the cron

Worker → **Settings → Triggers** should list `* * * * *`. Worker →
**Logs** shows `[cron] /api/automations/cron -> {...}` each minute. If
it says `AUTOMATION_CRON_SECRET is not set`, add that secret.

Locally: `npx wrangler dev --test-scheduled`, then
`curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`.
