// Sweeps abandoned flow runs (24h default timeout). Schedule lives in netlify.toml.
import { callCron } from '../lib/cron.mts';

async function handler(): Promise<void> {
  await callCron('/api/flows/cron');
}

export default handler;
