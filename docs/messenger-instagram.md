# Facebook Messenger + Instagram DM

Fork addition (migration `071_social_channels.sql`). Messenger and Instagram
conversations land in the same Inbox as WhatsApp, and the same contacts,
automations, Flows and AI agent run on all three channels.

## How it works

| Piece | Where |
| --- | --- |
| Channel config (Page id, encrypted Page token, IG account id) | `social_channels` table, Settings → **Messenger & Instagram** |
| Webhook (Page + Instagram objects) | `POST /api/meta/webhook` (the WhatsApp webhook is untouched) |
| Inbound processing | `src/lib/social/inbound.ts` (same pipeline as WhatsApp: contact → conversation → message → Flows → automations → AI → public webhooks) |
| Outbound | `src/lib/social/send.ts`, hooked into the inbox send core and the Flows / automation senders |
| Contacts | `contacts.messenger_psid`, `contacts.instagram_igsid` (a Messenger / IG person is their own contact, `phone = ''`) |
| Conversations | `conversations.channel` = `whatsapp` (default) / `messenger` / `instagram` |

Mapping rules:

- WhatsApp reply buttons and list rows are sent as **quick replies** (max 13,
  title max 20 chars). The tap comes back as `interactive_reply_id`, so Flow and
  automation menus route the same way.
- A WhatsApp **template** sent to a Messenger / IG thread goes out as its
  rendered body text. Templates do not exist on those channels.
- Text over the channel limit (Messenger 2000, Instagram 1000) is split.
- Inbound attachments are copied into `chat-media` like WhatsApp media.
- The **24-hour rule** applies: you can only reply within 24 hours of the
  person's last message. Sends outside the window fail with a clear error.

One Facebook Page token covers both channels ("Instagram messaging via Facebook
Login"), so you only paste one token.

## Meta permissions

| Channel | Permissions |
| --- | --- |
| Messenger | `pages_messaging`, `pages_manage_metadata`, `pages_show_list`, `business_management` |
| Instagram | `instagram_basic`, `instagram_manage_messages` (+ the Page ones above) |

App Review: Meta's docs say App Review is not needed when the app only sends
and receives messages for your **own** Page, with Business Verification done.
Standard Access still limits some data to people with a role on the app, so test
with an account that has no role on the app before you go live. If those
messages don't arrive, request Advanced Access for `pages_messaging` /
`instagram_manage_messages` through App Review.

## Setup

1. Run the migration: `npx supabase@latest db push --remote`.
2. In the Meta app, add the use cases **Engage with customers on Messenger from
   Meta** and **Manage messaging & content on Instagram** (choose *API setup
   with Facebook login*). Add the permissions above.
3. Make sure the Instagram account is a **professional** account linked to the
   Facebook Page, and turn on Instagram → Settings → Messages and story replies →
   Message controls → Connected tools → **Allow access to messages**.
4. Create a token: Business Settings → System users → assign the Page (and the
   Instagram account) to the system user → Generate new token for the app with
   the permissions above, expiry *Never*.
5. In the CRM: Settings → **Messenger & Instagram** → paste the Page ID and the
   token → **Connect**. The CRM looks up the Page, finds the linked Instagram
   account, and subscribes the Page to the app's webhooks.
6. In the Meta app, configure the webhook for both the Messenger and the
   Instagram use case with the **Callback URL** and **Verify token** shown in
   that settings screen. Subscribe to `messages`, `messaging_postbacks`,
   `message_reads` / `messaging_seen`, `message_deliveries`, `message_reactions`.

`META_APP_SECRET` must be the secret of the app that sends these webhooks. If
you use a separate Meta app for Messenger / Instagram, list both secrets,
comma-separated (see `docs/multi-waba.md`).

## Later: comment-to-DM

Keyword-on-comment private replies need the Page `feed` field (Messenger) and
the Instagram `comments` field, plus `pages_read_engagement` /
`instagram_manage_comments`. The Page token, Page id and IG account id they
need are already stored on `social_channels`, and a private reply is a
`POST /{page-id}/messages` with `recipient: { comment_id }`, so it plugs into
`src/lib/social/graph.ts` and the webhook route without schema changes.
