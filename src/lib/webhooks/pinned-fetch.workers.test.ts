import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('undici', () => {
  throw new Error('undici must not be loaded on the Workers runtime');
});

import {
  isBlockedDestinationError,
  isWorkersRuntime,
  pinnedFetch,
} from './pinned-fetch';

describe('pinnedFetch on Cloudflare Workers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects the runtime from navigator.userAgent', () => {
    expect(isWorkersRuntime()).toBe(false);
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    expect(isWorkersRuntime()).toBe(true);
  });

  it('refuses private destinations without touching the network', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const err = await pinnedFetch('http://127.0.0.1:8080/hook', {
      redirect: 'manual',
    }).catch((e: unknown) => e);
    expect(isBlockedDestinationError(err)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses the platform fetch for public destinations', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const fetchSpy = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);
    const res = await pinnedFetch('https://93.184.216.34/hook', {
      method: 'POST',
      body: '{}',
      redirect: 'manual',
    });
    expect(await res.text()).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://93.184.216.34/hook',
      expect.objectContaining({ method: 'POST', redirect: 'manual' })
    );
  });
});
