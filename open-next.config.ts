import { defineCloudflareConfig } from '@opennextjs/cloudflare';

// Cloudflare Workers deploy via the OpenNext adapter.
// See docs/cloudflare.md. No incremental cache is configured: every page
// in this app is dynamic (`Cache-Control: private, no-store`), so there is
// nothing for an R2/KV cache to hold.
export default defineCloudflareConfig();
