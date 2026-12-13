// Shared helper for the Netlify scheduled functions. Calls one of the
// app's cron routes on the production URL with AUTOMATION_CRON_SECRET,
// exactly like an external pinger would. No imports: keeps the function
// bundle tiny and cold starts cheap.

const TIMEOUT_MS = 25_000; // scheduled functions are cut off at 30s

export async function callCron(path: string): Promise<void> {
  const secret = process.env.AUTOMATION_CRON_SECRET;
  const base = process.env.URL; // set by Netlify: the site's main URL
  if (!secret || !base) {
    console.warn(
      `[cron] skipping ${path}: AUTOMATION_CRON_SECRET or URL is not set`
    );
    return;
  }
  try {
    const res = await fetch(new URL(path, base), {
      headers: { 'x-cron-secret': secret },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.text();
    if (!res.ok) console.error(`[cron] ${path} -> ${res.status} ${body}`);
    else console.log(`[cron] ${path} -> ${body}`);
  } catch (err) {
    console.error(`[cron] ${path} failed`, err);
  }
}
