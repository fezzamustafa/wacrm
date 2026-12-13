import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  after: [] as (() => Promise<void>)[],
  process: vi.fn(),
  rows: [] as { verify_token: string }[],
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void>) => h.after.push(cb),
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) },
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ not: async () => ({ data: h.rows, error: null }) }),
    }),
  }),
}))
vi.mock('@/lib/social/inbound', () => ({ processSocialEvent: h.process }))

import { encrypt } from '@/lib/whatsapp/encryption'
import { GET, POST } from './route'

function sign(body: string) {
  return 'sha256=' + crypto.createHmac('sha256', 'test-meta-app-secret').update(body).digest('hex')
}

function post(body: string, signature: string | null) {
  return new Request('https://app.test/api/meta/webhook', {
    method: 'POST',
    body,
    headers: signature ? { 'x-hub-signature-256': signature } : {},
  })
}

beforeEach(() => {
  h.after.length = 0
  h.rows = [{ verify_token: encrypt('secret-verify') }]
})

describe('GET /api/meta/webhook', () => {
  it('echoes the challenge for the saved verify token', async () => {
    const res = (await GET(
      new Request('https://app.test/api/meta/webhook?hub.mode=subscribe&hub.challenge=123&hub.verify_token=secret-verify'),
    )) as Response
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('123')
  })

  it('rejects a wrong verify token', async () => {
    const res = (await GET(
      new Request('https://app.test/api/meta/webhook?hub.mode=subscribe&hub.challenge=1&hub.verify_token=nope'),
    )) as unknown as { status: number }
    expect(res.status).toBe(403)
  })
})

describe('POST /api/meta/webhook', () => {
  const body = JSON.stringify({
    object: 'page',
    entry: [{ id: 'page-1', messaging: [{ sender: { id: 'psid' }, timestamp: 1, message: { mid: 'm_1', text: 'hi' } }] }],
  })

  it('rejects an unsigned or badly signed request', async () => {
    expect(((await POST(post(body, null))) as unknown as { status: number }).status).toBe(401)
    expect(((await POST(post(body, 'sha256=deadbeef'))) as unknown as { status: number }).status).toBe(401)
    expect(h.after).toHaveLength(0)
  })

  it('acks a signed delivery and processes it after the response', async () => {
    const res = (await POST(post(body, sign(body)))) as unknown as { status: number }
    expect(res.status).toBe(200)
    expect(h.after).toHaveLength(1)
    await h.after[0]()
    expect(h.process).toHaveBeenCalledTimes(1)
    expect(h.process.mock.calls[0][1]).toMatchObject({ channel: 'messenger', mid: 'm_1' })
  })

  it('acks but ignores payloads with no messaging events', async () => {
    const empty = JSON.stringify({ object: 'page', entry: [{ id: 'p', changes: [] }] })
    const res = (await POST(post(empty, sign(empty)))) as unknown as { status: number }
    expect(res.status).toBe(200)
    expect(h.after).toHaveLength(0)
  })
})
