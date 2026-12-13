import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { mirrorInboundMedia } from '@/lib/whatsapp/mirror-inbound-media'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import { captureReferralSource } from '@/lib/contacts/referral-source'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { fetchSenderProfile } from './graph'
import { contentTypeForAttachment } from './webhook-parse'
import type { SocialChannel, SocialChannelRow, SocialInboundEvent } from './types'

// ============================================================
// Inbound Messenger / Instagram processing.
//
// Mirrors the WhatsApp webhook's processMessage
// (src/app/api/whatsapp/webhook/route.ts) step for step, so a message
// from Messenger or Instagram lands in the same Inbox and drives the
// same Flows, automations, AI auto-reply and public webhooks:
//
//   channel row → contact → conversation → idempotent message insert
//   → unread bump → reopen → flows → awaiting-reply automations
//   → trigger automations → AI auto-reply → message.received webhook
// ============================================================

type Db = SupabaseClient
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any

const ID_COLUMN: Record<SocialChannel, 'messenger_psid' | 'instagram_igsid'> = {
  messenger: 'messenger_psid',
  instagram: 'instagram_igsid',
}

export function fallbackContactName(channel: SocialChannel, senderId: string): string {
  const label = channel === 'messenger' ? 'Messenger user' : 'Instagram user'
  return `${label} ${senderId.slice(-4)}`
}

/** Messenger ads referral → the WhatsApp-shaped referral the contact column stores. */
export function normaliseSocialReferral(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const ads = (r.ads_context_data ?? {}) as Record<string, unknown>
  const sourceType = typeof r.source === 'string' ? r.source.toLowerCase() : undefined
  const out: Record<string, unknown> = {
    source_type: sourceType === 'ads' ? 'ad' : sourceType,
    source_id: r.ad_id ?? ads.post_id ?? r.ref,
    headline: ads.ad_title,
    image_url: ads.photo_url,
    video_url: ads.video_url,
    source_url: r.source_url ?? r.referer_uri,
  }
  for (const k of Object.keys(out)) if (out[k] == null) delete out[k]
  return Object.keys(out).length > 0 ? out : null
}

export async function loadChannelByExternalId(
  db: Db,
  channel: SocialChannel,
  externalId: string,
): Promise<SocialChannelRow | null> {
  const { data, error } = await db
    .from('social_channels')
    .select('*')
    .eq('channel', channel)
    .eq('external_id', externalId)
    .maybeSingle()
  if (error) {
    console.error('[social webhook] channel lookup failed:', error.message)
    return null
  }
  return (data as SocialChannelRow | null) ?? null
}

async function findContact(
  db: Db,
  accountId: string,
  channel: SocialChannel,
  senderId: string,
): Promise<Row | null> {
  const { data, error } = await db
    .from('contacts')
    .select('*')
    .eq('account_id', accountId)
    .eq(ID_COLUMN[channel], senderId)
    .maybeSingle()
  if (error) {
    console.error('[social webhook] contact lookup failed:', error.message)
    return null
  }
  return data ?? null
}

export async function findOrCreateSocialContact(
  db: Db,
  config: SocialChannelRow,
  senderId: string,
  pageAccessToken: string,
  profileFetcher: typeof fetchSenderProfile = fetchSenderProfile,
): Promise<{ contact: Row; wasCreated: boolean } | null> {
  const existing = await findContact(db, config.account_id, config.channel, senderId)
  if (existing) return { contact: existing, wasCreated: false }

  const profile = await profileFetcher({
    channel: config.channel,
    senderId,
    pageAccessToken,
  })
  const insert: Record<string, unknown> = {
    account_id: config.account_id,
    user_id: config.user_id,
    // NOT NULL in the schema; '' is what a phone-less contact carries
    // (migration 022's partial unique index ignores it).
    phone: '',
    name:
      profile.name ||
      (profile.username ? `@${profile.username}` : fallbackContactName(config.channel, senderId)),
    [ID_COLUMN[config.channel]]: senderId,
  }
  if (config.channel === 'instagram' && profile.username) {
    insert.instagram_username = profile.username
  }

  const { data, error } = await db.from('contacts').insert(insert).select().single()
  if (error) {
    if (isUniqueViolation(error)) {
      const raced = await findContact(db, config.account_id, config.channel, senderId)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('[social webhook] contact create failed:', error)
    return null
  }
  return { contact: data, wasCreated: true }
}

export async function findOrCreateSocialConversation(
  db: Db,
  config: SocialChannelRow,
  contactId: string,
): Promise<{ conversation: Row; created: boolean } | null> {
  const find = async () => {
    const { data, error } = await db
      .from('conversations')
      .select('*')
      .eq('account_id', config.account_id)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: true })
      .limit(1)
    if (error) {
      console.error('[social webhook] conversation lookup failed:', error.message)
      return undefined
    }
    return data?.[0] ?? null
  }

  const existing = await find()
  if (existing === undefined) return null
  if (existing) return { conversation: existing, created: false }

  const { data, error } = await db
    .from('conversations')
    .insert({
      account_id: config.account_id,
      user_id: config.user_id,
      contact_id: contactId,
      channel: config.channel,
    })
    .select()
    .single()
  if (error) {
    if (isUniqueViolation(error)) {
      const raced = await find()
      if (raced) return { conversation: raced, created: false }
    }
    console.error('[social webhook] conversation create failed:', error)
    return null
  }
  return { conversation: data, created: true }
}

async function lookupInternalId(db: Db, mid: string, conversationId: string) {
  const { data } = await db
    .from('messages')
    .select('id')
    .eq('message_id', mid)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  return (data as { id: string } | null)?.id ?? null
}

async function handleReaction(
  db: Db,
  ev: SocialInboundEvent,
  conversationId: string,
  contactId: string,
) {
  if (!ev.reaction) return
  const target = await lookupInternalId(db, ev.reaction.mid, conversationId)
  if (!target) return
  if (!ev.reaction.emoji) {
    await db
      .from('message_reactions')
      .delete()
      .eq('message_id', target)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    return
  }
  const { error } = await db.from('message_reactions').upsert(
    {
      message_id: target,
      conversation_id: conversationId,
      actor_type: 'customer',
      actor_id: contactId,
      emoji: ev.reaction.emoji,
    },
    { onConflict: 'message_id,actor_type,actor_id' },
  )
  if (error) console.error('[social webhook] reaction upsert failed:', error.message)
}

/** Read / delivery receipts → advance our outbound messages' status. */
async function handleReceipt(db: Db, config: SocialChannelRow, ev: SocialInboundEvent) {
  const status = ev.kind === 'read' ? 'read' : 'delivered'
  for (const mid of ev.mids ?? []) {
    await applyMessageStatus(db, config.account_id, {
      wamid: mid,
      status,
      failure: null,
      statusAt: new Date(ev.timestamp).toISOString(),
    })
  }
  // Messenger reads carry only a watermark: everything we sent up to it is read.
  if (ev.kind === 'read' && typeof ev.watermark === 'number' && !ev.mids?.length) {
    const contact = await findContact(db, config.account_id, config.channel, ev.senderId)
    if (!contact) return
    const { data: convs } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', config.account_id)
      .eq('contact_id', contact.id)
    for (const c of (convs as { id: string }[] | null) ?? []) {
      await db
        .from('messages')
        .update({ status: 'read' })
        .eq('conversation_id', c.id)
        .in('sender_type', ['agent', 'bot'])
        .in('status', ['sent', 'delivered'])
        .lte('created_at', new Date(ev.watermark).toISOString())
    }
  }
}

/** Copy an attachment into chat-media; falls back to Meta's (expiring) CDN URL. */
async function storeAttachment(
  db: Db,
  accountId: string,
  ev: SocialInboundEvent,
  url: string,
  index: number,
  pageAccessToken: string,
): Promise<string> {
  const mediaId = createHash('sha256').update(`${ev.mid}:${index}`).digest('hex').slice(0, 32)
  const mirrored = await mirrorInboundMedia({
    storage: db.storage,
    accountId,
    mediaId,
    downloadUrl: url,
    accessToken: pageAccessToken,
    messageTimestamp: String(Math.floor(ev.timestamp / 1000)),
  })
  return mirrored ?? url
}

export interface ProcessSocialEventResult {
  status: 'stored' | 'duplicate' | 'receipt' | 'reaction' | 'skipped'
}

export async function processSocialEvent(
  db: Db,
  ev: SocialInboundEvent,
  configCache: Map<string, SocialChannelRow | null> = new Map(),
): Promise<ProcessSocialEventResult> {
  const cacheKey = `${ev.channel}:${ev.externalId}`
  let config = configCache.get(cacheKey)
  if (config === undefined) {
    config = await loadChannelByExternalId(db, ev.channel, ev.externalId)
    configCache.set(cacheKey, config)
  }
  if (!config || config.status !== 'connected') {
    console.warn(`[social webhook] no connected ${ev.channel} channel for ${ev.externalId}; skipped`)
    return { status: 'skipped' }
  }

  if (ev.kind === 'read' || ev.kind === 'delivery') {
    await handleReceipt(db, config, ev)
    return { status: 'receipt' }
  }

  let pageAccessToken: string
  try {
    pageAccessToken = decrypt(config.access_token)
  } catch {
    console.error('[social webhook] Page token cannot be decrypted; reconnect the Page')
    return { status: 'skipped' }
  }

  const accountId = config.account_id
  const contactOutcome = await findOrCreateSocialContact(db, config, ev.senderId, pageAccessToken)
  if (!contactOutcome) return { status: 'skipped' }
  const contact = contactOutcome.contact

  if (ev.referral && !contact.referral_source) {
    const referral = normaliseSocialReferral(ev.referral)
    if (referral) {
      await captureReferralSource(db, contact.id, referral, String(Math.floor(ev.timestamp / 1000)))
    }
  }

  const convResult = await findOrCreateSocialConversation(db, config, contact.id)
  if (!convResult) return { status: 'skipped' }
  const conversation = convResult.conversation

  if (convResult.created) {
    await dispatchWebhookEvent(db, accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contact.id,
    })
  }

  if (ev.kind === 'reaction') {
    await handleReaction(db, ev, conversation.id, contact.id)
    return { status: 'reaction' }
  }

  // ---- content ----
  const attachments = (ev.attachments ?? []).filter((a) => a.url)
  const replyId = ev.replyPayload ?? null
  const receivedAt = new Date(ev.timestamp).toISOString()
  let replyToInternalId: string | null = null
  if (ev.replyToMid) replyToInternalId = await lookupInternalId(db, ev.replyToMid, conversation.id)

  const rows: Record<string, unknown>[] = []
  const baseRow = {
    conversation_id: conversation.id,
    sender_type: 'customer',
    status: 'delivered',
    created_at: receivedAt,
    reply_to_message_id: replyToInternalId,
  }
  if (attachments.length === 0) {
    const text = ev.unsupported
      ? '[Unsupported message — open the Instagram / Messenger app to view it]'
      : (ev.text ?? (ev.attachments?.length ? `[${ev.attachments[0].type}]` : null))
    rows.push({
      ...baseRow,
      content_type: replyId ? 'interactive' : 'text',
      content_text: text,
      message_id: ev.mid,
      interactive_reply_id: replyId,
    })
  } else {
    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i]
      const contentType = contentTypeForAttachment(a.type)
      const isMedia = ['image', 'video', 'audio', 'document'].includes(contentType)
      rows.push({
        ...baseRow,
        content_type: contentType,
        // The text rides on the first attachment row.
        content_text: i === 0 ? (ev.text ?? (isMedia ? null : a.url)) : isMedia ? null : a.url,
        media_url: isMedia
          ? await storeAttachment(db, accountId, ev, a.url!, i, pageAccessToken)
          : null,
        // First row keeps Meta's mid (reactions / receipts target it);
        // extra attachments get a stable suffixed id for idempotency.
        message_id: i === 0 ? ev.mid : `${ev.mid}#${i}`,
      })
    }
  }

  const { data: inserted, error: insertError } = await db
    .from('messages')
    .upsert(rows, { onConflict: 'conversation_id,message_id', ignoreDuplicates: true })
    .select('id')
  if (insertError) {
    console.error('[social webhook] message insert failed:', insertError)
    return { status: 'skipped' }
  }
  if (!inserted || inserted.length === 0) return { status: 'duplicate' }

  const contentType = rows[0].content_type as string
  const contentText = (rows[0].content_text as string | null) ?? null
  const isFirstInboundMessage = await claimFirstInboundMessage(db, conversation, receivedAt)

  const { error: bumpError } = await db.rpc('bump_conversation_on_inbound', {
    p_conversation_id: conversation.id,
    p_last_message_text: contentText || `[${contentType}]`,
  })
  if (bumpError) console.error('[social webhook] conversation bump failed:', bumpError)

  await reopenClosedConversation(db, conversation)

  const inboundText = contentText ?? ''
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: config.user_id,
    contactId: contact.id,
    conversationId: conversation.id,
    message: replyId
      ? {
          kind: 'interactive_reply',
          reply_id: replyId,
          reply_title: inboundText,
          meta_message_id: ev.mid!,
        }
      : { kind: 'text', text: inboundText, meta_message_id: ev.mid! },
    isFirstInboundMessage,
  })

  const automationConsumed = flowResult.consumed
    ? false
    : await resumeAwaitingReply({
        accountId,
        contactId: contact.id,
        context: {
          message_text: inboundText,
          conversation_id: conversation.id,
          interactive_reply_id: replyId ?? undefined,
        },
      })
  const contentConsumed = flowResult.consumed || automationConsumed

  const triggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  if (!contentConsumed) {
    triggers.push('new_message_received', 'keyword_match')
    if (replyId) triggers.push('interactive_reply')
  }
  if (contactOutcome.wasCreated) triggers.unshift('new_contact_created')
  if (isFirstInboundMessage) triggers.unshift('first_inbound_message')
  for (const triggerType of triggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contact.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        interactive_reply_id: replyId ?? undefined,
      },
    }).catch((err) => console.error('[social webhook] automation dispatch failed:', err))
  }

  if (!contentConsumed && !replyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contact.id,
      configOwnerUserId: config.user_id,
      inboundMessageId: ev.mid,
    })
  }

  await dispatchWebhookEvent(db, accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contact.id,
    whatsapp_message_id: ev.mid,
    content_type: contentType,
    text: contentText,
    channel: ev.channel,
  })

  return { status: 'stored' }
}
