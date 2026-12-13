import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ socialSend: vi.fn() }))
vi.mock('@/lib/social/inbox-send', () => ({ sendSocialInboxMessage: h.socialSend }))

import { createFakeDb } from '@/lib/social/test-db'
import { SocialSendError } from '@/lib/social/send'
import { sendMessageToConversation, SendMessageError } from './send-message'

// The fork's Messenger / Instagram hand-off inside the WhatsApp send core.

function dbWith(conversation: Record<string, unknown>) {
  return createFakeDb({ conversations: [conversation], whatsapp_config: [] })
}

describe('sendMessageToConversation → social channels', () => {
  it('hands a Messenger conversation to the social sender and never loads whatsapp_config', async () => {
    const contact = { id: 'c1', phone: '', messenger_psid: 'psid-1' }
    const db = dbWith({ id: 'cv-1', account_id: 'acc-1', channel: 'messenger', contact })
    const fromSpy = vi.spyOn(db, 'from')
    h.socialSend.mockResolvedValue({ messageId: 'row-1', whatsappMessageId: 'm_1' })

    const result = await sendMessageToConversation(db as never, 'acc-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Terima kasih!',
    })

    expect(result).toEqual({ messageId: 'row-1', whatsappMessageId: 'm_1' })
    expect(h.socialSend).toHaveBeenCalledWith(db, 'acc-1', 'messenger', contact, expect.objectContaining({ contentText: 'Terima kasih!' }))
    expect(fromSpy.mock.calls.map((c) => c[0])).not.toContain('whatsapp_config')
  })

  it('maps a SocialSendError to SendMessageError with the same status', async () => {
    const db = dbWith({ id: 'cv-1', account_id: 'acc-1', channel: 'instagram', contact: { id: 'c1', phone: '', instagram_igsid: 'i' } })
    h.socialSend.mockRejectedValue(new SocialSendError('meta_error', 'More than 24 hours', 502))
    const err = await sendMessageToConversation(db as never, 'acc-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'x',
    }).catch((e) => e)
    expect(err).toBeInstanceOf(SendMessageError)
    expect(err).toMatchObject({ code: 'meta_error', status: 502, message: 'More than 24 hours' })
  })

  it('leaves WhatsApp conversations on the WhatsApp path', async () => {
    const db = dbWith({ id: 'cv-1', account_id: 'acc-1', channel: 'whatsapp', contact: { id: 'c1', phone: '60123456789' } })
    const err = await sendMessageToConversation(db as never, 'acc-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'x',
    }).catch((e) => e)
    expect(h.socialSend).not.toHaveBeenCalled()
    // No whatsapp_config row in the fake → the WhatsApp path's own error.
    expect(err).toMatchObject({ code: 'whatsapp_not_configured' })
  })
})
