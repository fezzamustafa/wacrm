import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ db: null as unknown, send: vi.fn() }))
vi.mock('./admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => h.db }))
vi.mock('@/lib/social/graph', async (orig) => ({
  ...(await orig<typeof import('@/lib/social/graph')>()),
  sendSocialApiMessage: h.send,
}))

import { encrypt } from '@/lib/whatsapp/encryption'
import { createFakeDb } from '@/lib/social/test-db'
import { engineSendInteractiveButtons, engineSendText } from './meta-send'
import { engineSendText as automationSendText } from '@/lib/automations/meta-send'

function seed() {
  return createFakeDb({
    social_channels: [
      { account_id: 'acc-1', channel: 'instagram', external_id: 'ig-1', page_id: 'page-1', access_token: encrypt('PAGE'), status: 'connected' },
    ],
    conversations: [{ id: 'cv-1', account_id: 'acc-1', channel: 'instagram' }],
    contacts: [{ id: 'c1', account_id: 'acc-1', phone: '', instagram_igsid: 'igsid-1' }],
    messages: [],
    whatsapp_config: [],
  })
}

const target = { accountId: 'acc-1', userId: 'u', conversationId: 'cv-1', contactId: 'c1' }

describe('engine sends on an Instagram conversation', () => {
  it('Flow / AI text goes to Instagram and is stored as a bot message', async () => {
    const db = seed()
    h.db = db
    h.send.mockResolvedValue('aWdf_out')
    const r = await engineSendText({ ...target, text: 'Hai! Boleh saya bantu?', aiGenerated: true })
    expect(r.whatsapp_message_id).toBe('aWdf_out')
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'page-1', recipientId: 'igsid-1', message: { text: 'Hai! Boleh saya bantu?' } }))
    expect(db.tables.messages[0]).toMatchObject({ sender_type: 'bot', content_text: 'Hai! Boleh saya bantu?', ai_generated: true, message_id: 'aWdf_out' })
  })

  it('Flow buttons become quick replies', async () => {
    h.db = seed()
    h.send.mockResolvedValue('m')
    await engineSendInteractiveButtons({ ...target, bodyText: 'Pilih', buttons: [{ id: 'yes', title: 'Ya' }] })
    expect(h.send.mock.calls[0][0].message.quick_replies).toEqual([{ content_type: 'text', title: 'Ya', payload: 'yes' }])
  })

  it('automation text goes to Instagram', async () => {
    h.db = seed()
    h.send.mockResolvedValue('m2')
    const r = await automationSendText({ ...target, text: 'Auto reply' })
    expect(r.whatsapp_message_id).toBe('m2')
  })
})
