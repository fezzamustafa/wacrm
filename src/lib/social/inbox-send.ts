import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive'
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
} from '@/lib/whatsapp/template-body'
import { deliverSocialOutbound, SocialSendError } from './send'
import type { SocialChannel, SocialContactIdentity, SocialOutbound } from './types'

// ============================================================
// Agent / public-API send for a Messenger or Instagram conversation.
//
// Called by `sendMessageToConversation` (src/lib/whatsapp/send-message.ts)
// right after it loads the conversation, when the thread is social. It
// mirrors the WhatsApp core's persist → preview → pause-flows steps so
// the inbox behaves identically, but never touches whatsapp_config.
// ============================================================

export interface SocialInboxSendParams {
  conversationId: string
  messageType: string
  contentText?: string | null
  mediaUrl?: string | null
  templateName?: string | null
  templateLanguage?: string | null
  templateParams?: string[]
  templateMessageParams?: unknown
  interactivePayload?: InteractiveMessagePayload | null
  replyToMessageId?: string | null
  senderId?: string | null
}

const MEDIA = new Set(['image', 'video', 'document', 'audio'])

/** Build the outbound + the text we persist. Exported for tests. */
export async function buildInboxOutbound(
  db: SupabaseClient,
  accountId: string,
  params: SocialInboxSendParams,
): Promise<{ outbound: SocialOutbound; persistedText: string | null }> {
  const { messageType } = params
  if (messageType === 'text') {
    const text = params.contentText ?? ''
    return { outbound: { kind: 'text', text }, persistedText: text }
  }
  if (MEDIA.has(messageType)) {
    return {
      outbound: {
        kind: 'media',
        mediaKind: messageType as 'image' | 'video' | 'document' | 'audio',
        url: params.mediaUrl!,
        caption: params.contentText ?? null,
      },
      persistedText: params.contentText ?? null,
    }
  }
  if (messageType === 'interactive' && params.interactivePayload) {
    const p = params.interactivePayload
    const outbound: SocialOutbound =
      p.kind === 'buttons'
        ? { kind: 'buttons', body: p.body, header: p.header, footer: p.footer, buttons: p.buttons }
        : { kind: 'list', body: p.body, header: p.header, footer: p.footer, sections: p.sections }
    return { outbound, persistedText: p.body }
  }
  if (messageType === 'template' && params.templateName) {
    // WhatsApp templates don't exist on Messenger / Instagram. Inside the
    // 24-hour window the template's rendered body is sent as plain text,
    // which is what the agent meant to say.
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      params.templateName,
      params.templateLanguage,
    )
    const text = templateContentText(
      resolved.row,
      templateBodyParams(params.templateParams, params.templateMessageParams),
      params.contentText ?? null,
    )
    if (!text) {
      throw new SocialSendError(
        'bad_request',
        'WhatsApp templates cannot be sent on Messenger or Instagram. Type a normal message instead.',
        400,
      )
    }
    return { outbound: { kind: 'text', text }, persistedText: text }
  }
  throw new SocialSendError('bad_request', `Unsupported message_type "${messageType}"`, 400)
}

export async function sendSocialInboxMessage(
  db: SupabaseClient,
  accountId: string,
  channel: SocialChannel,
  contact: SocialContactIdentity,
  params: SocialInboxSendParams,
): Promise<{ messageId: string; whatsappMessageId: string }> {
  const { outbound, persistedText } = await buildInboxOutbound(db, accountId, params)

  // social_channels is server-only: the dashboard passes an RLS-scoped
  // client here, which cannot read the Page token, so look it up as admin.
  const mid = await deliverSocialOutbound(
    db,
    { accountId, channel, contact, outbound },
    { channelDb: supabaseAdmin() },
  )

  const { data: messageRecord, error: msgError } = await db
    .from('messages')
    .insert({
      conversation_id: params.conversationId,
      sender_type: 'agent',
      sender_id: params.senderId ?? null,
      // A template falls back to text on these channels.
      content_type: params.messageType === 'template' ? 'text' : params.messageType,
      content_text: persistedText,
      media_url: MEDIA.has(params.messageType) ? params.mediaUrl || null : null,
      interactive_payload:
        params.messageType === 'interactive' ? params.interactivePayload : null,
      message_id: mid,
      status: 'sent',
      reply_to_message_id: params.replyToMessageId || null,
    })
    .select()
    .single()

  if (msgError || !messageRecord) {
    throw new SocialSendError(
      'db_error',
      `Message sent to Meta but failed to save to DB: ${msgError?.message ?? 'no row'}`,
      500,
    )
  }

  const lastMessageText =
    params.messageType === 'interactive' && params.interactivePayload
      ? interactivePayloadPreviewText(params.interactivePayload)
      : persistedText || `[${params.messageType}]`

  const now = new Date().toISOString()
  await db
    .from('conversations')
    .update({ last_message_text: lastMessageText, last_message_at: now, updated_at: now })
    .eq('id', params.conversationId)
    .eq('account_id', accountId)

  // Agent stepped in: pause the contact's active Flow run (same as WhatsApp).
  try {
    await supabaseAdmin()
      .from('flow_runs')
      .update({ status: 'paused_by_agent', ended_at: now, end_reason: 'agent_replied' })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('status', 'active')
  } catch (err) {
    console.error('[social] pause-on-agent-send failed:', err)
  }

  return { messageId: (messageRecord as { id: string }).id, whatsappMessageId: mid }
}
