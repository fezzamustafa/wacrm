import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { metaApiBase } from '@/lib/whatsapp/meta-version'
import type { SocialChannel } from './types'
import type { SendApiMessage } from './outbound'

// ============================================================
// Graph API calls for Messenger + Instagram DM.
//
// Everything goes through the Facebook Page: with "Instagram messaging
// via Facebook Login" the same Page access token sends Messenger
// messages AND Instagram DMs (POST /{page-id}/messages), so one token
// covers both channels.
//
// `fetchImpl` is injectable for tests.
// ============================================================

type FetchLike = typeof fetch

/** Webhook fields the Page is subscribed to. `feed` is left for comment-to-DM later. */
export const PAGE_SUBSCRIBED_FIELDS = [
  'messages',
  'messaging_postbacks',
  'message_reads',
  'message_deliveries',
  'message_reactions',
] as const

async function graphError(response: Response, fallback: string): Promise<MetaApiError> {
  let message = fallback
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let env: any
  try {
    env = ((await response.json()) as { error?: unknown }).error
    if (env?.message) message = env.message
  } catch {
    // not JSON
  }
  return new MetaApiError(message, {
    code: typeof env?.code === 'number' ? env.code : null,
    subcode: typeof env?.error_subcode === 'number' ? env.error_subcode : null,
    type: env?.type ?? null,
    fbtraceId: env?.fbtrace_id ?? null,
    httpStatus: response.status,
  })
}

/**
 * Plain-language reason for the Send API errors people actually hit.
 * Returns null for anything else (the raw Meta message is shown then).
 */
export function explainSocialSendError(err: unknown): string | null {
  if (!(err instanceof MetaApiError)) return null
  // 10 / 2018278: outside the 24-hour standard messaging window.
  if (err.subcode === 2018278 || err.subcode === 2534022) {
    return 'More than 24 hours since this person last messaged the Page. Meta only allows a reply within 24 hours of their last message.'
  }
  // 551 / 1545041: person unavailable (blocked the Page, deleted account).
  if (err.code === 551) {
    return 'This person is not available right now (they may have blocked the Page or deactivated their account).'
  }
  if (err.code === 190) {
    return 'The Page access token is no longer valid. Reconnect the Page in Settings → Messenger & Instagram.'
  }
  if (err.code === 200 || err.code === 10) {
    return 'The Meta app is missing a permission for this Page (pages_messaging / instagram_manage_messages), or the person has no role on the app while the permission only has Standard Access.'
  }
  return null
}

export interface PageLookup {
  pageId: string
  pageName: string | null
  pageAccessToken: string
  instagram: { id: string; username: string | null; name: string | null } | null
}

/**
 * Resolve a Page from the id + a token the admin pasted. The token can be
 * a Page access token, or a (system-)user token with access to the Page,
 * in which case Meta returns the Page token in `access_token`.
 */
export async function lookupPage(
  args: { pageId: string; token: string },
  fetchImpl: FetchLike = fetch,
): Promise<PageLookup> {
  const fields = 'id,name,access_token,instagram_business_account{id,username,name}'
  const url = `${metaApiBase()}/${encodeURIComponent(args.pageId)}?fields=${encodeURIComponent(fields)}`
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${args.token}` },
  })
  let data: PageNode
  if (response.ok) {
    data = (await response.json()) as PageNode
  } else {
    const err = await graphError(response, `Page lookup failed: ${response.status}`)
    // Reading /{page-id} directly needs pages_read_engagement. A user /
    // system-user token with only pages_show_list can still list its
    // Pages (with their Page tokens) through /me/accounts, so try that.
    const fromAccounts = await findInMyAccounts(args, fields, fetchImpl)
    if (!fromAccounts) throw err
    data = fromAccounts
  }
  const ig = data.instagram_business_account
  return {
    pageId: data.id ?? args.pageId,
    pageName: data.name ?? null,
    pageAccessToken: data.access_token || args.token,
    instagram: ig?.id
      ? { id: ig.id, username: ig.username ?? null, name: ig.name ?? null }
      : null,
  }
}

interface PageNode {
  id?: string
  name?: string
  access_token?: string
  instagram_business_account?: { id?: string; username?: string; name?: string }
}

async function findInMyAccounts(
  args: { pageId: string; token: string },
  fields: string,
  fetchImpl: FetchLike,
): Promise<PageNode | null> {
  try {
    const url = `${metaApiBase()}/me/accounts?limit=100&fields=${encodeURIComponent(fields)}`
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${args.token}` },
    })
    if (!response.ok) return null
    const body = (await response.json()) as { data?: PageNode[] }
    return body.data?.find((p) => p.id === args.pageId) ?? null
  } catch {
    return null
  }
}

/** Subscribe the Page to this app's webhooks (messages, postbacks, reads…). */
export async function subscribePageToApp(
  args: { pageId: string; pageAccessToken: string },
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const url = `${metaApiBase()}/${encodeURIComponent(args.pageId)}/subscribed_apps`
  const body = new URLSearchParams({ subscribed_fields: PAGE_SUBSCRIBED_FIELDS.join(',') })
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.pageAccessToken}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  })
  if (!response.ok) throw await graphError(response, `Page subscription failed: ${response.status}`)
}

/** Send one Send API message. Returns Meta's message id (`mid`). */
export async function sendSocialApiMessage(
  args: {
    pageId: string
    pageAccessToken: string
    recipientId: string
    message: SendApiMessage
  },
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const url = `${metaApiBase()}/${encodeURIComponent(args.pageId)}/messages`
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.pageAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: args.recipientId },
      messaging_type: 'RESPONSE',
      message: args.message,
    }),
  })
  if (!response.ok) throw await graphError(response, `Send failed: ${response.status}`)
  const data = (await response.json()) as { message_id?: string }
  if (!data.message_id) throw new Error('Meta returned no message_id')
  return data.message_id
}

/** Best-effort display name for a new sender. Never throws. */
export async function fetchSenderProfile(
  args: { channel: SocialChannel; senderId: string; pageAccessToken: string },
  fetchImpl: FetchLike = fetch,
): Promise<{ name: string | null; username: string | null }> {
  const fields = args.channel === 'instagram' ? 'name,username' : 'first_name,last_name,name'
  try {
    const url = `${metaApiBase()}/${encodeURIComponent(args.senderId)}?fields=${fields}`
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${args.pageAccessToken}` },
    })
    if (!response.ok) return { name: null, username: null }
    const d = (await response.json()) as {
      name?: string
      first_name?: string
      last_name?: string
      username?: string
    }
    const name =
      d.name || [d.first_name, d.last_name].filter(Boolean).join(' ') || null
    return { name, username: d.username ?? null }
  } catch {
    return { name: null, username: null }
  }
}
