import type { SocialChannel, SocialInboundEvent } from './types'

// ============================================================
// Meta Page / Instagram webhook payload → SocialInboundEvent[].
//
// Pure. Messenger arrives with `object: 'page'`, Instagram DMs with
// `object: 'instagram'`; both carry `entry[].messaging[]` with the same
// shape. Echoes (messages the Page itself sent) and anything sent by
// the Page / IG account are dropped — we already store our own sends.
// ============================================================

/* eslint-disable @typescript-eslint/no-explicit-any */

export function channelForObject(object: unknown): SocialChannel | null {
  if (object === 'page') return 'messenger'
  if (object === 'instagram') return 'instagram'
  return null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function parseMessaging(
  channel: SocialChannel,
  externalId: string,
  m: any,
): SocialInboundEvent | null {
  const senderId = str(m?.sender?.id)
  if (!senderId || senderId === externalId) return null
  const timestamp = typeof m.timestamp === 'number' ? m.timestamp : Date.now()
  const base = { channel, externalId, senderId, timestamp }

  if (m.message) {
    const msg = m.message
    if (msg.is_echo) return null
    if (msg.is_deleted) return null
    const mid = str(msg.mid)
    if (!mid) return null
    const attachments = Array.isArray(msg.attachments)
      ? msg.attachments.map((a: any) => ({
          type: str(a?.type) ?? 'file',
          url: str(a?.payload?.url),
        }))
      : undefined
    return {
      ...base,
      kind: 'message',
      mid,
      text: str(msg.text),
      attachments,
      replyPayload: str(msg.quick_reply?.payload),
      replyToMid: str(msg.reply_to?.mid),
      referral: msg.referral ?? m.referral ?? undefined,
      unsupported: msg.is_unsupported === true,
    }
  }

  if (m.postback) {
    const pb = m.postback
    const payload = str(pb.payload)
    const title = str(pb.title)
    return {
      ...base,
      kind: 'postback',
      // Postbacks have no mid on older payloads; synthesise a stable one
      // so retries stay idempotent.
      mid: str(pb.mid) ?? `postback:${senderId}:${timestamp}`,
      text: title ?? payload,
      replyPayload: payload ?? title,
      referral: pb.referral ?? undefined,
    }
  }

  if (m.reaction) {
    const mid = str(m.reaction.mid)
    if (!mid) return null
    const unreact = m.reaction.action === 'unreact'
    return {
      ...base,
      kind: 'reaction',
      reaction: {
        mid,
        emoji: unreact ? null : (str(m.reaction.emoji) ?? str(m.reaction.reaction)),
      },
    }
  }

  if (m.read) {
    return {
      ...base,
      kind: 'read',
      watermark: typeof m.read.watermark === 'number' ? m.read.watermark : undefined,
      mids: str(m.read.mid) ? [m.read.mid] : undefined,
    }
  }

  if (m.delivery) {
    return {
      ...base,
      kind: 'delivery',
      watermark: typeof m.delivery.watermark === 'number' ? m.delivery.watermark : undefined,
      mids: Array.isArray(m.delivery.mids) ? m.delivery.mids.filter((x: unknown) => str(x)) : [],
    }
  }

  return null
}

const MESSAGING_CHANGE_FIELDS = new Set([
  'messages',
  'messaging_postbacks',
  'message_reactions',
  'messaging_seen',
  'message_deliveries',
  'message_reads',
])

export function parseSocialWebhook(body: any): SocialInboundEvent[] {
  const channel = channelForObject(body?.object)
  if (!channel || !Array.isArray(body?.entry)) return []
  const events: SocialInboundEvent[] = []
  for (const entry of body.entry) {
    const externalId = str(entry?.id)
    if (!externalId) continue
    const list: any[] = Array.isArray(entry.messaging) ? [...entry.messaging] : []
    // Instagram can also deliver messaging events in the `changes` shape
    // (`{ field: 'messages', value: { sender, recipient, message } }`),
    // e.g. the dashboard's "Test" button; the value is a messaging item.
    if (Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        if (MESSAGING_CHANGE_FIELDS.has(change?.field) && change?.value && typeof change.value === 'object') {
          list.push(change.value)
        }
      }
    }
    for (const m of list) {
      const ev = parseMessaging(channel, externalId, m)
      if (ev) events.push(ev)
    }
  }
  return events
}

/** Map a Send API attachment type onto messages.content_type. */
export function contentTypeForAttachment(type: string): string {
  switch (type) {
    case 'image':
    case 'video':
    case 'audio':
      return type
    case 'file':
      return 'document'
    case 'location':
      return 'location'
    default:
      // share, story_mention, ig_reel, reel, template, fallback, …
      return 'text'
  }
}
