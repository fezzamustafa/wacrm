import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  flows: vi.fn(),
  resume: vi.fn(),
  automations: vi.fn(),
  ai: vi.fn(),
  webhook: vi.fn(),
  status: vi.fn(),
  mirror: vi.fn(),
}))

vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.flows }))
vi.mock('@/lib/automations/engine', () => ({
  resumeAwaitingReply: h.resume,
  runAutomationsForTrigger: h.automations,
}))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: h.ai }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: h.webhook }))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ applyMessageStatus: h.status }))
vi.mock('@/lib/whatsapp/mirror-inbound-media', () => ({ mirrorInboundMedia: h.mirror }))
vi.mock('./graph', () => ({
  fetchSenderProfile: vi.fn().mockResolvedValue({ name: 'Aina Rahman', username: null }),
}))

import { encrypt } from '@/lib/whatsapp/encryption'
import { createFakeDb } from './test-db'
import { fallbackContactName, normaliseSocialReferral, processSocialEvent } from './inbound'
import type { SocialInboundEvent } from './types'

function seed() {
  return createFakeDb(
    {
      social_channels: [
        {
          id: 'ch-1',
          account_id: 'acc-1',
          user_id: 'owner-1',
          channel: 'messenger',
          external_id: 'page-1',
          page_id: 'page-1',
          access_token: encrypt('PAGE_TOKEN'),
          status: 'connected',
        },
      ],
      contacts: [],
      conversations: [],
      messages: [],
    },
    { contacts: [['account_id', 'messenger_psid']] },
  )
}

const msg = (over: Partial<SocialInboundEvent> = {}): SocialInboundEvent => ({
  channel: 'messenger',
  externalId: 'page-1',
  senderId: 'psid-1',
  timestamp: 1700000000000,
  kind: 'message',
  mid: 'm_1',
  text: 'nak tanya harga',
  ...over,
})

beforeEach(() => {
  h.flows.mockResolvedValue({ consumed: false })
  h.resume.mockResolvedValue(false)
  h.automations.mockResolvedValue(undefined)
  h.mirror.mockResolvedValue('https://storage/mirrored.jpg')
})

describe('processSocialEvent', () => {
  it('creates contact + Messenger conversation and stores the message', async () => {
    const db = seed()
    const res = await processSocialEvent(db as never, msg())
    expect(res.status).toBe('stored')

    expect(db.tables.contacts).toHaveLength(1)
    expect(db.tables.contacts[0]).toMatchObject({
      account_id: 'acc-1',
      user_id: 'owner-1',
      phone: '',
      name: 'Aina Rahman',
      messenger_psid: 'psid-1',
    })
    expect(db.tables.conversations[0]).toMatchObject({ channel: 'messenger', contact_id: db.tables.contacts[0].id })
    expect(db.tables.messages[0]).toMatchObject({
      sender_type: 'customer',
      content_type: 'text',
      content_text: 'nak tanya harga',
      message_id: 'm_1',
    })
    expect(db.rpcCalls[0]).toMatchObject({ name: 'bump_conversation_on_inbound' })
  })

  it('runs Flows, automations, AI reply and the public webhook like WhatsApp', async () => {
    const db = seed()
    await processSocialEvent(db as never, msg())
    expect(h.flows).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc-1', message: expect.objectContaining({ kind: 'text', text: 'nak tanya harga' }) }),
    )
    const triggers = h.automations.mock.calls.map((c) => c[0].triggerType)
    expect(triggers).toEqual(['first_inbound_message', 'new_contact_created', 'new_message_received', 'keyword_match'])
    expect(h.ai).toHaveBeenCalledWith(expect.objectContaining({ inboundMessageId: 'm_1' }))
    const events = h.webhook.mock.calls.map((c) => c[2])
    expect(events).toEqual(['conversation.created', 'message.received'])
  })

  it('is idempotent on Meta retries', async () => {
    const db = seed()
    await processSocialEvent(db as never, msg())
    h.automations.mockClear()
    const res = await processSocialEvent(db as never, msg())
    expect(res.status).toBe('duplicate')
    expect(db.tables.messages).toHaveLength(1)
    expect(h.automations).not.toHaveBeenCalled()
  })

  it('routes a quick-reply tap as an interactive reply and skips the AI', async () => {
    const db = seed()
    await processSocialEvent(db as never, msg({ mid: 'm_2', text: 'Pricing', replyPayload: 'opt_price' }))
    expect(db.tables.messages[0]).toMatchObject({ content_type: 'interactive', interactive_reply_id: 'opt_price' })
    expect(h.flows.mock.calls[0][0].message).toMatchObject({ kind: 'interactive_reply', reply_id: 'opt_price' })
    expect(h.automations.mock.calls.map((c) => c[0].triggerType)).toContain('interactive_reply')
    expect(h.ai).not.toHaveBeenCalled()
  })

  it('suppresses content triggers when a Flow consumed the message', async () => {
    h.flows.mockResolvedValue({ consumed: true })
    const db = seed()
    await processSocialEvent(db as never, msg())
    expect(h.automations.mock.calls.map((c) => c[0].triggerType)).toEqual(['first_inbound_message', 'new_contact_created'])
    expect(h.ai).not.toHaveBeenCalled()
  })

  it('mirrors attachments into storage', async () => {
    const db = seed()
    await processSocialEvent(
      db as never,
      msg({ text: null, attachments: [{ type: 'image', url: 'https://scontent.xx.fbcdn.net/a.jpg' }] }),
    )
    expect(db.tables.messages[0]).toMatchObject({ content_type: 'image', media_url: 'https://storage/mirrored.jpg' })
    expect(h.mirror).toHaveBeenCalledWith(expect.objectContaining({ downloadUrl: 'https://scontent.xx.fbcdn.net/a.jpg', accessToken: 'PAGE_TOKEN' }))
  })

  it('reuses the existing contact and conversation', async () => {
    const db = seed()
    await processSocialEvent(db as never, msg())
    await processSocialEvent(db as never, msg({ mid: 'm_9', text: 'lagi' }))
    expect(db.tables.contacts).toHaveLength(1)
    expect(db.tables.conversations).toHaveLength(1)
    expect(db.tables.messages).toHaveLength(2)
  })

  it('skips events for a Page that is not connected', async () => {
    const db = seed()
    const res = await processSocialEvent(db as never, msg({ externalId: 'other-page' }))
    expect(res.status).toBe('skipped')
    expect(db.tables.contacts).toHaveLength(0)
  })

  it('applies delivery receipts to outbound messages', async () => {
    const db = seed()
    const res = await processSocialEvent(db as never, msg({ kind: 'delivery', mid: undefined, mids: ['m_out'] }))
    expect(res.status).toBe('receipt')
    expect(h.status).toHaveBeenCalledWith(db, 'acc-1', expect.objectContaining({ wamid: 'm_out', status: 'delivered' }))
  })

  it('marks agent messages read up to a Messenger read watermark', async () => {
    const db = seed()
    await processSocialEvent(db as never, msg())
    const convId = db.tables.conversations[0].id
    db.tables.messages.push(
      { id: 'o1', conversation_id: convId, sender_type: 'agent', status: 'sent', created_at: '2023-11-14T22:00:00.000Z' },
      { id: 'o2', conversation_id: convId, sender_type: 'agent', status: 'sent', created_at: '2030-01-01T00:00:00.000Z' },
    )
    await processSocialEvent(db as never, msg({ kind: 'read', mid: undefined, watermark: 1700000000000 }))
    expect(db.tables.messages.find((m) => m.id === 'o1')!.status).toBe('read')
    expect(db.tables.messages.find((m) => m.id === 'o2')!.status).toBe('sent')
  })
})

describe('helpers', () => {
  it('builds a readable fallback name', () => {
    expect(fallbackContactName('instagram', '1234567890')).toBe('Instagram user 7890')
  })
  it('normalises a click-to-Messenger ad referral', () => {
    expect(
      normaliseSocialReferral({ source: 'ADS', type: 'OPEN_THREAD', ad_id: '999', ads_context_data: { ad_title: 'Leadership 2027', photo_url: 'https://x/p.jpg' } }),
    ).toEqual({ source_type: 'ad', source_id: '999', headline: 'Leadership 2027', image_url: 'https://x/p.jpg' })
    expect(normaliseSocialReferral(null)).toBeNull()
  })
})
