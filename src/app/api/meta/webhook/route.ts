import { NextResponse, after } from 'next/server'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  verifyMetaWebhookSignature,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { parseSocialWebhook } from '@/lib/social/webhook-parse'
import { processSocialEvent } from '@/lib/social/inbound'
import type { SocialChannelRow } from '@/lib/social/types'

// ============================================================
// Facebook Messenger + Instagram DM webhook (migration 071).
//
// Separate from /api/whatsapp/webhook on purpose: Meta lets each
// webhook object (whatsapp_business_account, page, instagram) have its
// own callback URL, so the WhatsApp route stays untouched. Both the
// "Page" and the "Instagram" webhook in the Meta app point here.
//
// Same security model as the WhatsApp route: GET verifies against the
// verify token saved in Settings → Messenger & Instagram; POST checks
// the x-hub-signature-256 HMAC with META_APP_SECRET, acks fast, and
// processes in `after()`.
// ============================================================

export const maxDuration = 60

let _admin: SupabaseClient | null = null
function supabaseAdmin(): SupabaseClient {
  if (!_admin) {
    _admin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _admin
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const mode = searchParams.get('hub.mode')
  const challenge = searchParams.get('hub.challenge')
  const verifyToken = searchParams.get('hub.verify_token')

  if (mode !== 'subscribe' || !challenge || !verifyToken) {
    return NextResponse.json({ error: 'Missing verification parameters' }, { status: 400 })
  }

  const { data: rows, error } = await supabaseAdmin()
    .from('social_channels')
    .select('verify_token')
    .not('verify_token', 'is', null)
  if (error || !rows) {
    console.error('[meta webhook] verify lookup failed:', error?.message)
    return NextResponse.json({ error: 'Verification failed' }, { status: 403 })
  }

  for (const row of rows as { verify_token: string }[]) {
    try {
      if (verifyTokenMatches(decrypt(row.verify_token), verifyToken)) {
        return new Response(challenge, {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        })
      }
    } catch {
      // unreadable row — keep checking
    }
  }
  return NextResponse.json({ error: 'Verification token mismatch' }, { status: 403 })
}

export async function POST(request: Request) {
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }
  const signer = verifyMetaWebhookSignature(rawBody, request.headers.get('x-hub-signature-256'))
  if (!signer) {
    console.warn('[meta webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: unknown
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const events = parseSocialWebhook(body)
  // One line per delivery so "did Meta send anything?" is answerable
  // from the function log (a successful store is otherwise silent).
  const b = body as { object?: unknown; entry?: unknown[] } | null
  console.info(
    `[meta webhook] received object=${String(b?.object)} entries=${Array.isArray(b?.entry) ? b.entry.length : 0} events=${events.map((e) => `${e.channel}:${e.kind}`).join(',') || 'none'}`,
  )
  if (events.length > 0) {
    after(async () => {
      const cache = new Map<string, SocialChannelRow | null>()
      for (const ev of events) {
        try {
          await processSocialEvent(supabaseAdmin(), ev, cache)
        } catch (err) {
          console.error('[meta webhook] event processing failed:', err)
        }
      }
    })
  }

  return NextResponse.json({ status: 'received' }, { status: 200 })
}
