import { describe, expect, it } from 'vitest'
import { channelForObject, contentTypeForAttachment, parseSocialWebhook } from './webhook-parse'

const PAGE = '111'
const IG = '17841400000000000'

function page(messaging: unknown[]) {
  return { object: 'page', entry: [{ id: PAGE, time: 1, messaging }] }
}

describe('parseSocialWebhook', () => {
  it('maps object to channel', () => {
    expect(channelForObject('page')).toBe('messenger')
    expect(channelForObject('instagram')).toBe('instagram')
    expect(channelForObject('whatsapp_business_account')).toBeNull()
  })

  it('ignores non-social payloads', () => {
    expect(parseSocialWebhook({ object: 'whatsapp_business_account', entry: [] })).toEqual([])
    expect(parseSocialWebhook(null)).toEqual([])
  })

  it('parses a Messenger text message', () => {
    const [ev] = parseSocialWebhook(
      page([
        {
          sender: { id: 'psid-1' },
          recipient: { id: PAGE },
          timestamp: 1700000000000,
          message: { mid: 'm_1', text: 'hi' },
        },
      ]),
    )
    expect(ev).toMatchObject({
      channel: 'messenger',
      externalId: PAGE,
      senderId: 'psid-1',
      kind: 'message',
      mid: 'm_1',
      text: 'hi',
      timestamp: 1700000000000,
    })
  })

  it('accepts Instagram messages delivered in the changes shape', () => {
    const [ev] = parseSocialWebhook({
      object: 'instagram',
      entry: [
        {
          id: IG,
          time: 1,
          changes: [
            {
              field: 'messages',
              value: { sender: { id: 'igsid-1' }, recipient: { id: IG }, timestamp: 5, message: { mid: 'm_c', text: 'yo' } },
            },
            { field: 'comments', value: { id: 'c1', text: 'ignored' } },
          ],
        },
      ],
    })
    expect(ev).toMatchObject({ channel: 'instagram', externalId: IG, senderId: 'igsid-1', kind: 'message', text: 'yo' })
  })

  it('treats a quick reply payload like a button id', () => {
    const [ev] = parseSocialWebhook(
      page([
        {
          sender: { id: 'psid-1' },
          timestamp: 1,
          message: { mid: 'm_2', text: 'Pricing', quick_reply: { payload: 'opt_price' } },
        },
      ]),
    )
    expect(ev.replyPayload).toBe('opt_price')
    expect(ev.text).toBe('Pricing')
  })

  it('drops echoes and messages sent by the Page itself', () => {
    const events = parseSocialWebhook(
      page([
        { sender: { id: PAGE }, timestamp: 1, message: { mid: 'm_3', text: 'from page' } },
        { sender: { id: 'psid-1' }, timestamp: 1, message: { mid: 'm_4', text: 'x', is_echo: true } },
      ]),
    )
    expect(events).toEqual([])
  })

  it('parses Instagram attachments, reactions and reads', () => {
    const events = parseSocialWebhook({
      object: 'instagram',
      entry: [
        {
          id: IG,
          messaging: [
            {
              sender: { id: 'igsid-1' },
              timestamp: 5,
              message: { mid: 'aWdf1', attachments: [{ type: 'image', payload: { url: 'https://lookaside.fbsbx.com/x' } }] },
            },
            { sender: { id: 'igsid-1' }, timestamp: 6, reaction: { mid: 'aWdf0', action: 'react', emoji: '❤️' } },
            { sender: { id: 'igsid-1' }, timestamp: 7, reaction: { mid: 'aWdf0', action: 'unreact' } },
            { sender: { id: 'igsid-1' }, timestamp: 8, read: { mid: 'aWdf9' } },
          ],
        },
      ],
    })
    expect(events.map((e) => e.kind)).toEqual(['message', 'reaction', 'reaction', 'read'])
    expect(events[0].attachments).toEqual([{ type: 'image', url: 'https://lookaside.fbsbx.com/x' }])
    expect(events[1].reaction).toEqual({ mid: 'aWdf0', emoji: '❤️' })
    expect(events[2].reaction).toEqual({ mid: 'aWdf0', emoji: null })
    expect(events[3].mids).toEqual(['aWdf9'])
    expect(events.every((e) => e.channel === 'instagram' && e.externalId === IG)).toBe(true)
  })

  it('parses postbacks with a stable synthetic mid when Meta sends none', () => {
    const [ev] = parseSocialWebhook(
      page([{ sender: { id: 'psid-1' }, timestamp: 42, postback: { title: 'Get Started', payload: 'GET_STARTED' } }]),
    )
    expect(ev).toMatchObject({ kind: 'postback', mid: 'postback:psid-1:42', replyPayload: 'GET_STARTED', text: 'Get Started' })
  })

  it('parses delivery receipts', () => {
    const [ev] = parseSocialWebhook(
      page([{ sender: { id: 'psid-1' }, timestamp: 1, delivery: { mids: ['m_a', 'm_b'], watermark: 10 } }]),
    )
    expect(ev).toMatchObject({ kind: 'delivery', mids: ['m_a', 'm_b'], watermark: 10 })
  })
})

describe('contentTypeForAttachment', () => {
  it('maps Send API types to messages.content_type', () => {
    expect(contentTypeForAttachment('image')).toBe('image')
    expect(contentTypeForAttachment('file')).toBe('document')
    expect(contentTypeForAttachment('ig_reel')).toBe('text')
  })
})
