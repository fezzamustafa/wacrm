import { describe, expect, it, vi } from 'vitest'
import { encrypt } from '@/lib/whatsapp/encryption'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { createFakeDb } from './test-db'
import {
  deliverSocialOutbound,
  engineSendSocialIfNeeded,
  socialChannelFor,
  SocialSendError,
} from './send'

const channelRow = (over: Record<string, unknown> = {}) => ({
  id: 'ch-1',
  account_id: 'acc-1',
  user_id: 'u-1',
  channel: 'messenger',
  external_id: 'page-1',
  page_id: 'page-1',
  access_token: encrypt('PAGE_TOKEN'),
  status: 'connected',
  ...over,
})

describe('socialChannelFor', () => {
  it('trusts conversations.channel', () => {
    expect(socialChannelFor({ channel: 'instagram' }, null)).toBe('instagram')
    expect(socialChannelFor({ channel: 'whatsapp' }, { id: 'c', phone: '', messenger_psid: null })).toBeNull()
  })
  it('falls back to contact identity for a phone-less contact', () => {
    expect(socialChannelFor({}, { id: 'c', phone: '', messenger_psid: 'p' })).toBe('messenger')
    expect(socialChannelFor(null, { id: 'c', phone: '', instagram_igsid: 'i' })).toBe('instagram')
  })
  it('keeps WhatsApp contacts on WhatsApp even if they have a PSID', () => {
    expect(socialChannelFor({}, { id: 'c', phone: '60123456789', messenger_psid: 'p' })).toBeNull()
    expect(socialChannelFor({}, { id: 'c', phone: '', wa_user_id: 'MY.1', messenger_psid: 'p' })).toBeNull()
  })
})

describe('deliverSocialOutbound', () => {
  it('sends through the Page with the decrypted token', async () => {
    const db = createFakeDb({ social_channels: [channelRow()] })
    const send = vi.fn().mockResolvedValue('m_out')
    const mid = await deliverSocialOutbound(
      db as never,
      {
        accountId: 'acc-1',
        channel: 'messenger',
        contact: { id: 'c1', messenger_psid: 'psid-1' },
        outbound: { kind: 'text', text: 'hello' },
      },
      { send },
    )
    expect(mid).toBe('m_out')
    expect(send).toHaveBeenCalledWith({
      pageId: 'page-1',
      pageAccessToken: 'PAGE_TOKEN',
      recipientId: 'psid-1',
      message: { text: 'hello' },
    })
  })

  it('signs private media links before Meta fetches them', async () => {
    const db = createFakeDb({ social_channels: [channelRow({ channel: 'instagram', external_id: 'ig-1' })] })
    const send = vi.fn().mockResolvedValue('m')
    const signLink = vi.fn().mockResolvedValue('https://signed/x.jpg')
    await deliverSocialOutbound(
      db as never,
      {
        accountId: 'acc-1',
        channel: 'instagram',
        contact: { id: 'c1', instagram_igsid: 'ig-user' },
        outbound: { kind: 'media', mediaKind: 'image', url: 'https://supabase/private/x.jpg' },
      },
      { send, signLink },
    )
    expect(signLink).toHaveBeenCalledWith('https://supabase/private/x.jpg', 'acc-1')
    expect(send.mock.calls[0][0].message.attachment.payload.url).toBe('https://signed/x.jpg')
  })

  it('fails clearly when the channel is not connected', async () => {
    const db = createFakeDb({ social_channels: [] })
    await expect(
      deliverSocialOutbound(db as never, {
        accountId: 'acc-1',
        channel: 'messenger',
        contact: { id: 'c1', messenger_psid: 'p' },
        outbound: { kind: 'text', text: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'channel_not_configured' })
  })

  it('reads the channel through channelDb when the caller db is RLS-scoped', async () => {
    const userDb = createFakeDb({ social_channels: [] })
    const adminDb = createFakeDb({ social_channels: [channelRow()] })
    const send = vi.fn().mockResolvedValue('mid.1')
    const mid = await deliverSocialOutbound(
      userDb as never,
      { accountId: 'acc-1', channel: 'messenger', contact: { id: 'c', messenger_psid: 'p' }, outbound: { kind: 'text', text: 'x' } },
      { send, channelDb: adminDb as never },
    )
    expect(mid).toBe('mid.1')
    expect(send).toHaveBeenCalledOnce()
  })

  it('explains the 24-hour window error', async () => {
    const db = createFakeDb({ social_channels: [channelRow()] })
    const send = vi.fn().mockRejectedValue(
      new MetaApiError('outside window', { code: 10, subcode: 2018278, httpStatus: 400 }),
    )
    const err = await deliverSocialOutbound(
      db as never,
      { accountId: 'acc-1', channel: 'messenger', contact: { id: 'c', messenger_psid: 'p' }, outbound: { kind: 'text', text: 'x' } },
      { send },
    ).catch((e) => e)
    expect(err).toBeInstanceOf(SocialSendError)
    expect(err.message).toMatch(/24 hours/)
  })
})

describe('engineSendSocialIfNeeded', () => {
  it('returns null for a WhatsApp conversation without touching contacts', async () => {
    const db = createFakeDb({ conversations: [{ id: 'conv-1', account_id: 'acc-1', channel: 'whatsapp' }] })
    const fromSpy = vi.spyOn(db, 'from')
    const out = await engineSendSocialIfNeeded(
      db as never,
      { accountId: 'acc-1', conversationId: 'conv-1', contactId: 'c1' },
      { kind: 'text', text: 'x' },
      () => ({ row: {}, lastMessageText: 'x' }),
    )
    expect(out).toBeNull()
    expect(fromSpy.mock.calls.map((c) => c[0])).toEqual(['conversations'])
  })

  it('does not build a lazy outbound for WhatsApp', async () => {
    const db = createFakeDb({ conversations: [{ id: 'conv-1', account_id: 'acc-1', channel: 'whatsapp' }] })
    const build = vi.fn()
    await engineSendSocialIfNeeded(db as never, { accountId: 'acc-1', conversationId: 'conv-1', contactId: 'c1' }, build, () => ({ row: {}, lastMessageText: '' }))
    expect(build).not.toHaveBeenCalled()
  })
})
