import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { lookupPage, subscribePageToApp } from '@/lib/social/graph'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { isSocialChannel, type SocialChannelRow } from '@/lib/social/types'

// ============================================================
// Settings → Messenger & Instagram (migration 071).
//
//   GET     connected channels (no tokens) + the webhook verify token
//   POST    { page_id, access_token } — looks the Page up, finds the
//           linked Instagram account, subscribes the Page to this app's
//           webhooks, and saves one row per channel
//   DELETE  ?channel=messenger|instagram (omit for both)
//
// social_channels is server-only (no RLS policies), so this route uses
// the service role after an admin role check.
// ============================================================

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

const META_ID_RE = /^\d{5,30}$/

function publicRow(row: SocialChannelRow) {
  return {
    channel: row.channel,
    external_id: row.external_id,
    page_id: row.page_id,
    name: row.name,
    username: row.username,
    status: row.status,
    connected_at: row.connected_at,
  }
}

async function loadRows(accountId: string): Promise<SocialChannelRow[]> {
  const { data, error } = await supabaseAdmin()
    .from('social_channels')
    .select('*')
    .eq('account_id', accountId)
    .order('channel')
  if (error) throw new Error(error.message)
  return (data as SocialChannelRow[]) ?? []
}

function readVerifyToken(rows: SocialChannelRow[]): string | null {
  for (const r of rows) {
    if (!r.verify_token) continue
    try {
      return decrypt(r.verify_token)
    } catch {
      // try the next row
    }
  }
  return null
}

export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const rows = await loadRows(accountId)
    return NextResponse.json({
      channels: rows.map(publicRow),
      verify_token: readVerifyToken(rows),
      webhook_path: '/api/meta/webhook',
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`social-config:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const body = (await request.json().catch(() => ({}))) as {
      page_id?: unknown
      access_token?: unknown
    }
    const pageId = typeof body.page_id === 'string' ? body.page_id.trim() : ''
    const token = typeof body.access_token === 'string' ? body.access_token.trim() : ''
    if (!META_ID_RE.test(pageId)) {
      return NextResponse.json(
        { error: 'Page ID must be the numeric id from your Facebook Page (About → Page transparency, or Meta Business Suite → Settings).', field: 'page_id' },
        { status: 400 },
      )
    }
    if (token.length < 20) {
      return NextResponse.json(
        { error: 'Paste a Page access token or a system user token that has access to this Page.', field: 'access_token' },
        { status: 400 },
      )
    }

    let page
    try {
      page = await lookupPage({ pageId, token })
      await subscribePageToApp({ pageId: page.pageId, pageAccessToken: page.pageAccessToken })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const code = err instanceof MetaApiError ? err.code : null
      console.error('[social/config] Meta call failed:', message)
      const hint =
        code === 190
          ? 'The token is invalid or expired. Generate a new one.'
          : code === 100 || code === 803
            ? 'Meta cannot find this Page with this token. Check the Page ID and that the token has access to the Page.'
            : code === 200 || code === 10
              ? 'The token is missing permissions. It needs pages_messaging, pages_manage_metadata, pages_show_list (and instagram_basic + instagram_manage_messages for Instagram).'
              : null
      return NextResponse.json(
        { error: hint ? `${hint} (Meta: ${message})` : `Meta error: ${message}` },
        { status: 400 },
      )
    }

    const db = supabaseAdmin()
    const existing = await loadRows(accountId)
    const verifyToken = readVerifyToken(existing) ?? randomBytes(18).toString('base64url')
    const now = new Date().toISOString()
    const common = {
      account_id: accountId,
      user_id: userId,
      page_id: page.pageId,
      access_token: encrypt(page.pageAccessToken),
      verify_token: encrypt(verifyToken),
      status: 'connected',
      connected_at: now,
      updated_at: now,
    }

    const upserts: Record<string, unknown>[] = [
      { ...common, channel: 'messenger', external_id: page.pageId, name: page.pageName, username: null },
    ]
    if (page.instagram) {
      upserts.push({
        ...common,
        channel: 'instagram',
        external_id: page.instagram.id,
        name: page.instagram.name ?? page.instagram.username,
        username: page.instagram.username,
      })
    }

    for (const row of upserts) {
      // A Page already connected to ANOTHER CRM account must not be stolen.
      const { data: claimed } = await db
        .from('social_channels')
        .select('account_id')
        .eq('channel', row.channel as string)
        .eq('external_id', row.external_id as string)
        .maybeSingle()
      if (claimed && (claimed as { account_id: string }).account_id !== accountId) {
        return NextResponse.json(
          { error: `This ${row.channel === 'messenger' ? 'Page' : 'Instagram account'} is already connected to another workspace.` },
          { status: 409 },
        )
      }
      const { error } = await db
        .from('social_channels')
        .upsert(row, { onConflict: 'account_id,channel' })
      if (error) {
        console.error('[social/config] save failed:', error.message)
        return NextResponse.json({ error: 'Could not save the channel.' }, { status: 500 })
      }
    }

    // Page has no Instagram account any more → drop a stale IG row.
    if (!page.instagram) {
      await db.from('social_channels').delete().eq('account_id', accountId).eq('channel', 'instagram')
    }

    const rows = await loadRows(accountId)
    return NextResponse.json({
      channels: rows.map(publicRow),
      verify_token: verifyToken,
      webhook_path: '/api/meta/webhook',
      instagram_linked: !!page.instagram,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    const channel = new URL(request.url).searchParams.get('channel')
    let q = supabaseAdmin().from('social_channels').delete().eq('account_id', accountId)
    if (channel) {
      if (!isSocialChannel(channel)) {
        return NextResponse.json({ error: 'Unknown channel' }, { status: 400 })
      }
      q = q.eq('channel', channel)
    }
    const { error } = await q
    if (error) return NextResponse.json({ error: 'Could not disconnect.' }, { status: 500 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
