// ============================================================
// Facebook Messenger + Instagram DM channel types (migration 071).
//
// The fork's additive multi-channel layer. WhatsApp keeps its own
// code paths untouched; anything social lives under src/lib/social.
// ============================================================

export const SOCIAL_CHANNELS = ['messenger', 'instagram'] as const
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number]
export type ConversationChannel = 'whatsapp' | SocialChannel

export function isSocialChannel(value: unknown): value is SocialChannel {
  return value === 'messenger' || value === 'instagram'
}

/** A `social_channels` row as the server reads it (token still encrypted). */
export interface SocialChannelRow {
  id: string
  account_id: string
  user_id: string
  channel: SocialChannel
  external_id: string
  page_id: string
  name: string | null
  username: string | null
  access_token: string
  verify_token: string | null
  status: 'connected' | 'disconnected'
  connected_at: string | null
  created_at: string
  updated_at: string
}

/** Contact columns the social send / receive paths read. */
export interface SocialContactIdentity {
  id: string
  phone?: string | null
  wa_user_id?: string | null
  messenger_psid?: string | null
  instagram_igsid?: string | null
}

/** Normalised outbound message — what the engines and inbox want to say. */
export type SocialOutbound =
  | { kind: 'text'; text: string }
  | {
      kind: 'media'
      mediaKind: 'image' | 'video' | 'document' | 'audio'
      url: string
      caption?: string | null
    }
  | {
      kind: 'buttons'
      body: string
      header?: string | null
      footer?: string | null
      buttons: { id: string; title: string }[]
    }
  | {
      kind: 'list'
      body: string
      header?: string | null
      footer?: string | null
      sections: {
        title?: string
        rows: { id: string; title: string; description?: string }[]
      }[]
    }

/** One inbound webhook event, normalised across Messenger and Instagram. */
export interface SocialInboundEvent {
  channel: SocialChannel
  /** `entry[].id`: Page id (Messenger) or IG professional account id. */
  externalId: string
  /** PSID / IGSID of the person. */
  senderId: string
  /** Milliseconds since epoch, as Meta sends it. */
  timestamp: number
  kind: 'message' | 'postback' | 'reaction' | 'read' | 'delivery'
  mid?: string
  text?: string | null
  attachments?: { type: string; url: string | null }[]
  /** Quick-reply / postback payload — routed like a WhatsApp button id. */
  replyPayload?: string | null
  replyToMid?: string | null
  reaction?: { mid: string; emoji: string | null }
  /** Read watermark (ms) for Messenger `read` events. */
  watermark?: number
  /** Message ids for `delivery` events (and IG `read` events). */
  mids?: string[]
  referral?: unknown
  /** Meta could not hand over the content (IG unsupported types). */
  unsupported?: boolean
}
