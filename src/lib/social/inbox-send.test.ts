import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/whatsapp/template-body', () => ({
  resolveTemplateRow: vi.fn().mockResolvedValue({ row: { body_text: 'Hi {{1}}' }, language: 'en' }),
  templateBodyParams: (p?: string[]) => p ?? [],
  templateContentText: (row: { body_text?: string } | null, params: string[]) =>
    row?.body_text ? row.body_text.replace('{{1}}', params[0] ?? '') : null,
}))

import { buildInboxOutbound } from './inbox-send'

const db = {} as never

describe('buildInboxOutbound', () => {
  it('maps text, media and interactive sends', async () => {
    expect((await buildInboxOutbound(db, 'a', { conversationId: 'c', messageType: 'text', contentText: 'hi' })).outbound).toEqual({ kind: 'text', text: 'hi' })
    expect(
      (await buildInboxOutbound(db, 'a', { conversationId: 'c', messageType: 'image', mediaUrl: 'u', contentText: 'cap' })).outbound,
    ).toEqual({ kind: 'media', mediaKind: 'image', url: 'u', caption: 'cap' })
    const inter = await buildInboxOutbound(db, 'a', {
      conversationId: 'c',
      messageType: 'interactive',
      interactivePayload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'x', title: 'X' }] },
    })
    expect(inter.outbound).toMatchObject({ kind: 'buttons', body: 'Pick' })
    expect(inter.persistedText).toBe('Pick')
  })

  it('sends a WhatsApp template as its rendered body text', async () => {
    const out = await buildInboxOutbound(db, 'a', {
      conversationId: 'c',
      messageType: 'template',
      templateName: 'welcome',
      templateParams: ['Aina'],
    })
    expect(out.outbound).toEqual({ kind: 'text', text: 'Hi Aina' })
  })
})
