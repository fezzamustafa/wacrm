import { describe, expect, it, vi } from 'vitest'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { explainSocialSendError, lookupPage, sendSocialApiMessage, subscribePageToApp } from './graph'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('lookupPage', () => {
  it('returns the Page token and the linked Instagram account', async () => {
    const f = vi.fn().mockResolvedValue(
      json({ id: '111', name: 'Richworks', access_token: 'PAGE', instagram_business_account: { id: '1784', username: 'richworks' } }),
    )
    const page = await lookupPage({ pageId: '111', token: 'SYSTEM_USER' }, f)
    expect(page).toEqual({
      pageId: '111',
      pageName: 'Richworks',
      pageAccessToken: 'PAGE',
      instagram: { id: '1784', username: 'richworks', name: null },
    })
    expect(f.mock.calls[0][1].headers.Authorization).toBe('Bearer SYSTEM_USER')
  })

  it('falls back to the pasted token when Meta returns no access_token', async () => {
    const f = vi.fn().mockResolvedValue(json({ id: '111', name: 'P' }))
    expect((await lookupPage({ pageId: '111', token: 'PAGE_TOKEN' }, f)).pageAccessToken).toBe('PAGE_TOKEN')
  })

  it('falls back to /me/accounts when /{page-id} needs pages_read_engagement', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(json({ error: { message: 'requires pages_read_engagement', code: 100 } }, 400))
      .mockResolvedValueOnce(
        json({ data: [{ id: '222', name: 'Other' }, { id: '111', name: 'Richworks', access_token: 'PAGE', instagram_business_account: { id: '1784' } }] }),
      )
    const page = await lookupPage({ pageId: '111', token: 'USER' }, f)
    expect(page).toMatchObject({ pageId: '111', pageAccessToken: 'PAGE', instagram: { id: '1784' } })
    expect(f.mock.calls[1][0]).toContain('/me/accounts')
  })

  it('throws a MetaApiError with Meta\'s code', async () => {
    const f = vi.fn().mockResolvedValue(json({ error: { message: 'bad token', code: 190 } }, 400))
    await expect(lookupPage({ pageId: '1', token: 't' }, f)).rejects.toMatchObject({ code: 190 })
  })
})

describe('subscribe + send', () => {
  it('subscribes the Page to message webhooks', async () => {
    const f = vi.fn().mockResolvedValue(json({ success: true }))
    await subscribePageToApp({ pageId: '111', pageAccessToken: 'PAGE' }, f)
    expect(f.mock.calls[0][0]).toMatch(/\/111\/subscribed_apps$/)
    expect(f.mock.calls[0][1].body).toContain('subscribed_fields=messages%2Cmessaging_postbacks')
  })

  it('posts a RESPONSE message and returns the mid', async () => {
    const f = vi.fn().mockResolvedValue(json({ recipient_id: 'psid', message_id: 'm_1' }))
    const mid = await sendSocialApiMessage({ pageId: '111', pageAccessToken: 'PAGE', recipientId: 'psid', message: { text: 'hi' } }, f)
    expect(mid).toBe('m_1')
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ recipient: { id: 'psid' }, messaging_type: 'RESPONSE', message: { text: 'hi' } })
  })
})

describe('explainSocialSendError', () => {
  it('explains common failures and passes on unknown ones', () => {
    expect(explainSocialSendError(new MetaApiError('x', { code: 10, subcode: 2018278, httpStatus: 400 }))).toMatch(/24 hours/)
    expect(explainSocialSendError(new MetaApiError('x', { code: 190, httpStatus: 401 }))).toMatch(/Reconnect/)
    expect(explainSocialSendError(new MetaApiError('x', { code: 1, httpStatus: 500 }))).toBeNull()
    expect(explainSocialSendError(new Error('x'))).toBeNull()
  })
})
