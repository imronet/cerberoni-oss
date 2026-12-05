# The Sentinel · Cloudflare Email Worker

[Español](README.md) · **English**

1. Apply Treasury migration 05 in Supabase and keep the `treasury` schema outside PostgREST. Set `SUPABASE_SERVICE_ROLE_KEY` and `TREASURY_SENTINEL_EMAIL_HMAC_SECRET` in Vercel. Redeploy the app to load the settings. [Treasury guide](../../docs/en/treasury.md)
2. Run `pnpm install --frozen-lockfile` from this directory. Update `CERBERONI_WEBHOOK_URL` in `wrangler.toml` if you use another domain. Set Cloudflare to use the same secret as Vercel, then deploy the Worker.

   ```sh
   pnpm exec wrangler secret put SENTINEL_HMAC_SECRET
   pnpm exec wrangler deploy
   ```

3. In Cloudflare Email Routing, create a dedicated alert address and choose **Send to a Worker** as the action. Verify the forwarding address in Gmail first. If verification needs a code, temporarily route the address to a mailbox you control, then switch the route to the Worker.
4. Create Gmail filters for the senders and subjects of purchase, payment, withdrawal, or transfer alerts. Forward only transaction alerts and exclude authentication and account recovery messages. Send a synthetic alert and confirm it shows up in The Sentinel in the Ledger.

In Cloudflare Workers Builds, set the root directory to `workers/treasury-email-sentinel`, the build command to `pnpm exec tsc --noEmit`, and the deploy command to `pnpm exec wrangler deploy`. The Worker installs its dependencies with `pnpm install --frozen-lockfile` and its own `pnpm-lock.yaml`.

The Worker accepts raw HTML bank emails up to 10 MB, strips attachments, styles, and base64 images first, and bounds forwarded plain text to 4,000 characters. Cloudflare and Vercel prune bank security/support/promo footers before running Anti-OTP (with contextual `token`/`pin` rules) and drop declined transactions (`dropped_declined`) and amount-less operational notices (`dropped_non_transactional`) early. Messages with authentication codes remain blocked.

Workers Logs stores one structured outcome per processed message. Automatic invocation logs are disabled because email metadata can contain envelope addresses. Filter by `outcome` to see drops, configuration or network errors, and deliveries. Responses outside the HTTP 2xx range are reported to Email Routing with the status code, including redirects. Successful responses record a known webhook status when available.
