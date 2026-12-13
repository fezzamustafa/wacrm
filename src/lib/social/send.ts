import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { resolveMetaMediaLink } from '@/lib/storage/media-access'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'
import { buildSendApiMessages, socialOutboundPreview } from './outbound'
import { explainSocialSendError, sendSocialApiMessage } from './graph'
import {
  isSocialChannel,
  type SocialChannel,
  type SocialChannelRow,
  type SocialContactIdentity,
  type SocialOutbound,
} from './types'

// ============================================================
// Outbound routing for Messenger / Instagram conversations.
//
// The WhatsApp send paths (inbox, automations, Flows, AI auto-reply)
// call `socialChannelFor…` first; when the conversation is social they
// hand off here and skip the WhatsApp plumbing entirely.
// ============================================================

/** Thrown for any social send failure; callers map it to their own error type. */
export class SocialSendError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'SocialSendError'
    this.code = code
    this.status = status
  }
}

/**
 * Which social channel a conversation runs on, or null for WhatsApp.
 * `conversations.channel` is authoritative; the contact-identity fallback
 * covers rows read before migration 071 set the column.
 */
export function socialChannelFor(
  conversation: { channel?: string | null } | null | undefined,
  contact: SocialContactIdentity | null | undefined,
): SocialChannel | null {
  if (isSocialChannel(conversation?.channel)) return conversation!.channel as SocialChannel
  if (!contact) return null
  const hasWhatsApp = !!(contact.phone && contact.phone.trim()) || !!contact.wa_user_id
  if (hasWhatsApp) return null
  if (contact.messenger_psid) return 'messenger'
  if (contact.instagram_igsid) return 'instagram'
  return null
}

export function recipientIdFor(
  channel: SocialChannel,
  contact: SocialContactIdentity,
): string | null {
  return (channel === 'messenger' ? contact.messenger_psid : contact.instagram_igsid) ?? null
}

export async function loadSocialChannel(
  db: SupabaseClient,
  accountId: string,
  channel: SocialChannel,
): Promise<SocialChannelRow | null> {
  const { data, error } = await db
    .from('social_channels')
    .select('*')
    .eq('account_id', accountId)
    .eq('channel', channel)
    .maybeSingle()
  if (error) {
    console.error('[social] channel lookup failed:', error.message)
    return null
  }
  return (data as SocialChannelRow | null) ?? null
}

/**
 * Deliver one outbound to the contact on `channel`. Returns the mid of
 * the last Send API message (a captioned media send is two messages).
 */
export async function deliverSocialOutbound(
  db: SupabaseClient,
  args: {
    accountId: string
    channel: SocialChannel
    contact: SocialContactIdentity
    outbound: SocialOutbound
  },
  deps: {
    send?: typeof sendSocialApiMessage
    signLink?: typeof resolveMetaMediaLink
    /**
     * Client for the `social_channels` lookup. That table has no RLS
     * policies (tokens are server-only), so an RLS-scoped user client
     * (dashboard sends) sees no row: pass the service-role client.
     * Defaults to `db`, which the engine paths already pass as admin.
     */
    channelDb?: SupabaseClient
  } = {},
): Promise<string> {
  const send = deps.send ?? sendSocialApiMessage
  const signLink = deps.signLink ?? resolveMetaMediaLink

  const recipientId = recipientIdFor(args.channel, args.contact)
  if (!recipientId) {
    throw new SocialSendError(
      'bad_request',
      `Contact has no ${args.channel === 'messenger' ? 'Messenger' : 'Instagram'} id`,
      400,
    )
  }

  const config = await loadSocialChannel(deps.channelDb ?? db, args.accountId, args.channel)
  if (!config || config.status !== 'connected') {
    throw new SocialSendError(
      'channel_not_configured',
      `${args.channel === 'messenger' ? 'Messenger' : 'Instagram'} is not connected. Connect it in Settings → Messenger & Instagram.`,
      400,
    )
  }

  let pageAccessToken: string
  try {
    pageAccessToken = decrypt(config.access_token)
  } catch {
    throw new SocialSendError(
      'token_corrupted',
      'The saved Page token cannot be decrypted. Reconnect the Page in Settings.',
      500,
    )
  }

  let outbound = args.outbound
  if (outbound.kind === 'media') {
    // Private chat-media links are signed so Meta can fetch them.
    outbound = { ...outbound, url: await signLink(outbound.url, args.accountId) }
  }

  let lastMid = ''
  try {
    for (const message of buildSendApiMessages(outbound, args.channel)) {
      lastMid = await send({
        pageId: config.page_id,
        pageAccessToken,
        recipientId,
        message,
      })
    }
  } catch (err) {
    const friendly = explainSocialSendError(err)
    const raw = err instanceof Error ? err.message : String(err)
    console.error(`[social] ${args.channel} send failed:`, raw)
    throw new SocialSendError('meta_error', friendly ?? `Meta API error: ${raw}`, 502)
  }
  return lastMid
}

/**
 * Engine-side hook (Flows, automations, AI auto-reply). Returns null when
 * the conversation is WhatsApp so the caller carries on as before;
 * otherwise sends, persists the bot row, and returns the mid.
 */
export async function engineSendSocialIfNeeded(
  db: SupabaseClient,
  args: { accountId: string; conversationId: string; contactId: string },
  // A function is resolved only once the conversation is known to be
  // social, so WhatsApp sends never pay for building it.
  outboundOrBuilder: SocialOutbound | (() => Promise<SocialOutbound>),
  message: (
    mid: string,
    outbound: SocialOutbound,
  ) => { row: Record<string, unknown>; lastMessageText: string },
): Promise<{ whatsapp_message_id: string } | null> {
  const { data: conversation } = await db
    .from('conversations')
    .select('id, channel')
    .eq('id', args.conversationId)
    .eq('account_id', args.accountId)
    .maybeSingle()
  const conversationChannel = (conversation as { channel?: string } | null)?.channel
  // Fast path: a WhatsApp conversation (the overwhelming majority) costs
  // one indexed lookup and nothing else.
  if (conversation && !isSocialChannel(conversationChannel)) return null

  const { data: contact } = await db
    .from('contacts')
    .select('id, phone, wa_user_id, messenger_psid, instagram_igsid')
    .eq('id', args.contactId)
    .eq('account_id', args.accountId)
    .maybeSingle()
  const channel = socialChannelFor(
    conversation as { channel?: string } | null,
    contact as SocialContactIdentity | null,
  )
  if (!channel || !contact) return null

  const outbound =
    typeof outboundOrBuilder === 'function' ? await outboundOrBuilder() : outboundOrBuilder

  let mid: string
  try {
    mid = await deliverSocialOutbound(db, {
      accountId: args.accountId,
      channel,
      contact: contact as SocialContactIdentity,
      outbound,
    })
  } catch (err) {
    // Engines expect a plain Error with a readable message.
    throw new Error(err instanceof Error ? err.message : String(err))
  }

  const built = message(mid, outbound)
  await persistBotMessage(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    row: built.row,
    lastMessageText: built.lastMessageText || socialOutboundPreview(outbound),
  })
  return { whatsapp_message_id: mid }
}
