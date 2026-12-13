import dns from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import type { Agent } from 'undici'
import {
  isDeliverableUrl,
  isPrivateOrReservedIp,
  normalizedHostSet,
  type DeliverableUrlOptions,
} from './ssrf'

export const BLOCKED_DESTINATION_CODE = 'ERR_BLOCKED_DESTINATION'

export class BlockedDestinationError extends Error {
  readonly code = BLOCKED_DESTINATION_CODE

  constructor(host: string) {
    super(`Refusing to connect to non-public destination ${host}`)
    this.name = 'BlockedDestinationError'
  }
}

export function isBlockedDestinationError(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if ((current as { code?: unknown }).code === BLOCKED_DESTINATION_CODE) return true
    current = current.cause
  }
  return false
}

export interface PinnedFetchInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  redirect: 'manual'
  signal?: AbortSignal
}

function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function pinnedLookup(allowed: Set<string>): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '')
        return
      }
      const isAllowed = allowed.has(bareHost(hostname))
      if (
        !isAllowed &&
        (addresses.length === 0 || addresses.some((a) => isPrivateOrReservedIp(a.address)))
      ) {
        callback(new BlockedDestinationError(hostname), '')
        return
      }
      if (options.all) {
        callback(null, addresses)
        return
      }
      callback(null, addresses[0].address, addresses[0].family)
    })
  }
}

type Undici = typeof import('undici')

// Loaded lazily so the Cloudflare Workers bundle never evaluates undici:
// its socket-level Agent/connector has no equivalent on workerd.
let undiciModule: Promise<Undici> | null = null
function loadUndici(): Promise<Undici> {
  undiciModule ??= import('undici')
  return undiciModule
}

/**
 * True when running on Cloudflare Workers (OpenNext deploy). Node 21+
 * also defines `navigator`, but with a `Node.js/<version>` user agent.
 */
export function isWorkersRuntime(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    (navigator as { userAgent?: string }).userAgent === 'Cloudflare-Workers'
  )
}

function createPinnedAgent(
  { Agent, buildConnector }: Undici,
  allowed: Set<string>,
): Agent {
  const connector = buildConnector({ lookup: pinnedLookup(allowed) })
  return new Agent({
    connect: (options, callback) => {
      const host = bareHost(options.hostname)
      if (isIP(host) && !allowed.has(host) && isPrivateOrReservedIp(host)) {
        callback(new BlockedDestinationError(host), null)
        return
      }
      connector(options, callback)
    },
  })
}

const agents = new Map<string, Agent>()

function agentFor(undici: Undici, options: DeliverableUrlOptions): Agent {
  const allowed = normalizedHostSet(options.allowPrivateHosts)
  const key = [...allowed].sort().join(',')
  let agent = agents.get(key)
  if (!agent) {
    agent = createPinnedAgent(undici, allowed)
    agents.set(key, agent)
  }
  return agent
}

export async function pinnedFetch(
  url: string,
  init: PinnedFetchInit,
  options: DeliverableUrlOptions = {},
): Promise<Response> {
  if (isWorkersRuntime()) return workersFetch(url, init, options)
  const undici = await loadUndici()
  const res = await undici.fetch(url, { ...init, dispatcher: agentFor(undici, options) })
  return res as unknown as Response
}

/**
 * Workers path. There is no socket-level hook to pin the resolved address,
 * so re-run the SSRF check (DNS over HTTPS via node:dns) right before the
 * request and then use the platform fetch. The residual DNS-rebinding
 * window is far less useful on Workers than on a VM: a Worker's fetch
 * leaves from Cloudflare's edge, which has no private network, loopback
 * service or cloud metadata endpoint to reach, and fetch to a bare IP
 * address is refused by the platform.
 */
async function workersFetch(
  url: string,
  init: PinnedFetchInit,
  options: DeliverableUrlOptions,
): Promise<Response> {
  if (!(await isDeliverableUrl(url, options))) {
    let host = url
    try {
      host = new URL(url).hostname
    } catch {
      // keep the raw value for the error message
    }
    throw new BlockedDestinationError(host)
  }
  return fetch(url, init)
}
