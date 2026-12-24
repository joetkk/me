# TeamBingo payment confirmation Worker (deployment candidate)

The existing GitHub Pages site remains unchanged. This Worker accepts authenticated Stripe Checkout events and sends the published Resend purchase-confirmation template. It does not generate or send the personalized PDF, initiate payment, or replace Stripe's own receipt. Use a separate fulfillment workflow for PDF delivery.

## Validate locally

Run `node --test worker.test.mjs` using Node.js 24+. Tests use an in-memory SQLite D1 adapter and a mocked Resend API; they do not send real email.

## Required test deployment (do not deploy until approved)

1. Create a free Cloudflare Worker named `teambingo-mail` from this source. Create a D1 database for the test ledger, execute `schema.sql`, and bind it as `ORDERS`. Keep the test and live databases, Workers and webhook secrets separate.
2. Set nonsecret variables `MODE=test`, `STRIPE_PAYMENT_LINK_ID=plink_...` (the actual TeamBingo test-mode Payment Link ID, not the checkout URL), and `TEST_RECIPIENT=delivered@resend.dev` (or your own test inbox). Price/currency are fixed at MYR 29.00 for this product.
3. Create a Resend sending-only API key restricted to the verified wehost.com.my domain, and save it directly as the encrypted Worker secret `RESEND_API_KEY`. Do not put it in source, chat, logs or an ordinary text variable.
4. In Stripe test mode create a webhook destination `https://<worker-host>/stripe/webhook` for `checkout.session.completed` and `checkout.session.async_payment_succeeded`. Save its signing secret directly as encrypted Worker secret `STRIPE_WEBHOOK_SECRET`. Use snapshot events. Confirm the actual link ID and ensure the sandbox checkout is configured for MYR 29.
5. Check `GET /health`, and verify unsigned POST requests receive 400 once all bindings are configured. Make a sandbox checkout, verify Stripe webhook success and Resend delivery to the chosen test recipient; replay the event and verify that only one email was sent. No real payment.
6. Only after approving test results, deploy a separate live Worker with `MODE=live`, a verified live payment-link ID, a separate live D1 database and appropriate secrets. Connect the confirmed live Payment Link to the public website after review. Do not use test-mode credentials or automatically deploy this draft.

The ledger records session ID, processing status, timing and Resend email ID (no customer addresses). It uses a lease and Resend's idempotency key. If the first delivery remains ambiguous beyond 23 hours, the system refuses automatic resends; review Resend logs before any manual recovery. Permanent provider errors require operator review. An accepted Resend request is not proof of delivery: check the Resend Emails dashboard.

## References

- https://resend.com/setup.md
- https://resend.com/docs/api-reference/emails/send-email.md
- https://resend.com/docs/dashboard/emails/idempotency-keys.md
- https://docs.stripe.com/checkout/fulfillment
- https://docs.stripe.com/webhooks
- https://developers.cloudflare.com/workers/configuration/secrets/
- https://developers.cloudflare.com/d1/worker-api/prepared-statements/
