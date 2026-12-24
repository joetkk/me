const encoder = new TextEncoder();
const TYPES = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const json = (status, result) => Response.json({ result }, {
  status, headers: { "Cache-Control": "no-store" }
});

// Stripe signs the exact request bytes. Reject stale or malformed signatures.
export async function verifyStripe(raw, signature, secret, now = Date.now()) {
  if (!signature || !secret || signature.length > 4096) return false;
  const parts = signature.split(",").map(x => x.trim());
  const times = parts.filter(x => /^t=\d{1,12}$/.test(x));
  if (times.length !== 1) return false;
  const timestamp = Number(times[0].slice(2));
  if (Math.abs(Math.floor(now / 1000) - timestamp) > 300) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const prefix = encoder.encode(timestamp + ".");
  const signed = new Uint8Array(prefix.length + raw.byteLength);
  signed.set(prefix); signed.set(new Uint8Array(raw), prefix.length);
  for (const part of parts) {
    if (!/^v1=[a-fA-F0-9]{64}$/.test(part)) continue;
    const bytes = Uint8Array.from(part.slice(3).match(/../g), x => parseInt(x, 16));
    if (await crypto.subtle.verify("HMAC", key, bytes, signed)) return true;
  }
  return false;
}

export function eligible(event, env) {
  const session = event?.data?.object;
  return TYPES.has(event?.type) && session?.object === "checkout.session" &&
    event.livemode === (env.MODE === "live") &&
    session.livemode === event.livemode &&
    session.mode === "payment" && session.payment_status === "paid" &&
    session.payment_link === env.STRIPE_PAYMENT_LINK_ID &&
    session.amount_total === 2900 && session.currency === "myr" &&
    /^cs_(test|live)_[A-Za-z0-9]+$/.test(session.id || "");
}
const configured = env => ["test", "live"].includes(env.MODE) &&
  /^plink_[A-Za-z0-9]+$/.test(env.STRIPE_PAYMENT_LINK_ID || "") &&
  env.STRIPE_WEBHOOK_SECRET && env.RESEND_API_KEY && env.ORDERS &&
  (env.MODE === "live" || env.TEST_RECIPIENT);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json(200, "ok");
    if (url.pathname !== "/stripe/webhook") return json(404, "not_found");
    if (request.method !== "POST") return json(405, "method_not_allowed");
    if (!configured(env)) return json(503, "not_configured");
    if (Number(request.headers.get("content-length")) > 262144) return json(413, "too_large");
    try {
      const raw = await request.arrayBuffer();
      if (raw.byteLength > 262144) return json(413, "too_large");
      if (!(await verifyStripe(raw, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET)))
        return json(400, "invalid_signature");
      let event;
      try { event = JSON.parse(new TextDecoder().decode(raw)); }
      catch { return json(400, "invalid_json"); }
      if (!eligible(event, env)) return json(200, "ignored");
      const session = event.data.object;
      const email = env.MODE === "test" ? env.TEST_RECIPIENT : session.customer_details?.email;
      if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return json(422, "recipient_missing");
      const order = session.id;
      const now = Math.floor(Date.now() / 1000);
      // Atomic lease and persistent ledger. No recipient or payment details stored.
      await env.ORDERS.prepare("INSERT OR IGNORE INTO confirmations (session_id, first_attempt, status, lease_until) VALUES (?, ?, 'pending', 0)")
        .bind(order, now).run();
      const claimed = await env.ORDERS.prepare(
        "UPDATE confirmations SET lease_until = ? WHERE session_id = ? AND status = 'pending' AND lease_until <= ? AND first_attempt > ? RETURNING session_id"
      ).bind(now + 120, order, now, now - 23 * 3600).first();
      if (!claimed) {
        const row = await env.ORDERS.prepare("SELECT status, first_attempt FROM confirmations WHERE session_id = ?").bind(order).first();
        if (row?.status === "sent") return json(200, "already_sent");
        // After Resend's deduplication window, never blindly resend ambiguous requests.
        return json(503, row?.first_attempt <= now - 23 * 3600 ? "review_required" : "retry_later");
      }
      const body = {
        from: "TeamBingo by WeHost <noreply@wehost.com.my>",
        to: [email],
        subject: env.MODE === "test" ? "[TEST] Your TeamBingo purchase is confirmed" : "Your TeamBingo purchase is confirmed",
        template: { id: "11aee75f-dadc-48a3-af4f-4575e59c58f9" }
      };
      let sent;
      try {
        sent = await fetch("https://api.resend.com/emails", {
          method: "POST", headers: { Authorization: "Bearer " + env.RESEND_API_KEY,
            "Content-Type": "application/json", "Idempotency-Key": "teambingo-confirmation/" + order },
          body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
        });
      } catch {
        return json(503, "email_retry");
      }
      if (!sent.ok) {
        // Retry transient errors via Stripe; permanent 4xx require operator review.
        if (sent.status >= 400 && sent.status < 500 && ![408, 409, 429].includes(sent.status)) {
          await env.ORDERS.prepare("UPDATE confirmations SET status = 'review' WHERE session_id = ?").bind(order).run();
        }
        return json(503, "email_retry_or_review");
      }
      const result = await sent.json();
      if (typeof result.id !== "string" || !result.id) return json(503, "email_retry");
      await env.ORDERS.prepare("UPDATE confirmations SET status = 'sent', email_id = ?, lease_until = 0 WHERE session_id = ?")
        .bind(result.id, order).run();
      return json(200, "sent");
    } catch {
      // Never log event payloads, customer data, secrets or downstream response bodies.
      return json(503, "retry_later");
    }
  }
};
