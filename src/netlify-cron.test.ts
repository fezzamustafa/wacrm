import { afterEach, describe, expect, it, vi } from 'vitest';
import { callCron } from '../netlify/lib/cron.mts';

describe('Netlify scheduled cron helper', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('calls the route on the site URL with the cron secret', async () => {
    vi.stubEnv('URL', 'https://wacrm.netlify.app');
    vi.stubEnv('AUTOMATION_CRON_SECRET', 's3cret');
    const fetchSpy = vi.fn(async () => new Response('{"processed":0}'));
    vi.stubGlobal('fetch', fetchSpy);

    await callCron('/api/automations/cron');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe(
      'https://wacrm.netlify.app/api/automations/cron'
    );
    expect(init.headers).toEqual({ 'x-cron-secret': 's3cret' });
  });

  it('does nothing without the secret', async () => {
    vi.stubEnv('URL', 'https://wacrm.netlify.app');
    vi.stubEnv('AUTOMATION_CRON_SECRET', '');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await callCron('/api/flows/cron');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never throws when the route fails', async () => {
    vi.stubEnv('URL', 'https://wacrm.netlify.app');
    vi.stubEnv('AUTOMATION_CRON_SECRET', 's3cret');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      })
    );

    await expect(callCron('/api/flows/cron')).resolves.toBeUndefined();
  });
});
