// Drains due automation Wait steps. Schedule lives in netlify.toml.
import { callCron } from '../lib/cron.mts';

async function handler(): Promise<void> {
  await callCron('/api/automations/cron');
}

export default handler;
