import type { SocialChannel, SocialOutbound } from './types'

// ============================================================
// SocialOutbound → Send API `message` objects.
//
// Pure, so it is easy to test. One SocialOutbound can become several
// Send API calls: a media message with a caption is an attachment
// followed by a text, and long text is split at the channel's limit.
//
// WhatsApp reply buttons and list rows both become Messenger / IG
// "quick replies" (max 13, title max 20 chars). The quick reply's
// payload is the button / row id, and the inbound webhook hands it back
// as `interactive_reply_id` — so a Flow or automation menu built for
// WhatsApp routes the same way on Messenger and Instagram.
// ============================================================

/** Text limits: Messenger 2000 chars; Instagram 1000 bytes (we use chars, conservatively 1000). */
export const SOCIAL_TEXT_LIMIT: Record<SocialChannel, number> = {
  messenger: 2000,
  instagram: 1000,
}
export const QUICK_REPLY_MAX = 13
export const QUICK_REPLY_TITLE_MAX = 20

export type SendApiMessage = Record<string, unknown>

/** Split text into chunks no longer than `limit`, preferring line / word breaks. */
export function splitText(text: string, limit: number): string[] {
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit)
    if (cut < limit * 0.5) cut = limit
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest.length > 0 || chunks.length === 0) chunks.push(rest)
  return chunks
}

function truncate(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max - 1).join('') + '…'
}

function quickReplies(options: { id: string; title: string }[]) {
  return options.slice(0, QUICK_REPLY_MAX).map((o) => ({
    content_type: 'text',
    title: truncate(o.title || o.id, QUICK_REPLY_TITLE_MAX),
    payload: o.id,
  }))
}

function attachmentType(kind: string): 'image' | 'video' | 'audio' | 'file' {
  if (kind === 'image' || kind === 'video' || kind === 'audio') return kind
  return 'file'
}

function joinPrompt(parts: (string | null | undefined)[]): string {
  return parts.filter((p) => p && p.trim()).join('\n\n')
}

/**
 * Build the Send API `message` objects for one outbound. `mediaUrl` must
 * already be publicly fetchable by Meta (the caller signs private
 * storage links first).
 */
export function buildSendApiMessages(
  outbound: SocialOutbound,
  channel: SocialChannel,
): SendApiMessage[] {
  const limit = SOCIAL_TEXT_LIMIT[channel]
  switch (outbound.kind) {
    case 'text':
      return splitText(outbound.text, limit).map((text) => ({ text }))

    case 'media': {
      const out: SendApiMessage[] = [
        {
          attachment: {
            type: attachmentType(outbound.mediaKind),
            payload: { url: outbound.url, is_reusable: false },
          },
        },
      ]
      if (outbound.caption && outbound.caption.trim()) {
        for (const text of splitText(outbound.caption, limit)) out.push({ text })
      }
      return out
    }

    case 'buttons':
    case 'list': {
      const options =
        outbound.kind === 'buttons'
          ? outbound.buttons
          : outbound.sections.flatMap((s) => s.rows)
      const prompt = joinPrompt([outbound.header, outbound.body, outbound.footer])
      const chunks = splitText(prompt || ' ', limit)
      const last = chunks.pop()!
      return [
        ...chunks.map((text) => ({ text })),
        { text: last, quick_replies: quickReplies(options) },
      ]
    }
  }
}

/** Short preview text for the conversation list. */
export function socialOutboundPreview(outbound: SocialOutbound): string {
  switch (outbound.kind) {
    case 'text':
      return outbound.text
    case 'media':
      return outbound.caption?.trim() || `[${outbound.mediaKind}]`
    case 'buttons':
    case 'list':
      return outbound.body
  }
}
