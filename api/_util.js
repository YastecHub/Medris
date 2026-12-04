// ---------- R2 (Cloudflare) object storage ----------
// Public, high-traffic images only (product photos, avatars, vendor logos,
// homepage carousel) -- chat/support attachments and vendor verification
// docs stay on Supabase Storage's private signed-URL system, deliberately.
// Moving those to a public R2 bucket would make private files permanently,
// publicly guessable-URL accessible with no expiry -- a real security
// regression for a small bandwidth saving that isn't worth it.
function getR2Client() {
  const { S3Client } = require("@aws-sdk/client-s3");
  return new S3Client({
    region: "auto",
    endpoint: `https://${env("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env("R2_ACCESS_KEY_ID"),
      secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
    },
  });
}
function r2PublicUrl(key) {
  return `${env("R2_PUBLIC_URL").replace(/\/$/, "")}/${key}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data || "{}"));
    req.on("error", reject);
  });
}

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not configured on this deployment.`);
  return v;
}

// ---------- the backend ----------
// Paystack payments are settled in one place, the backend on Heroku (PaystackWebhookService): the webhook and
// "verify" functions here only pass requests on to it. BACKEND_URL can point them elsewhere (a test backend).
const DEFAULT_BACKEND_URL = "https://levromart-5212f03a7e44.herokuapp.com";
function backendUrl() {
  return String(process.env.BACKEND_URL || DEFAULT_BACKEND_URL).replace(/\/$/, "");
}

// The request body exactly as sent (bytes), for a signature that must be checked on the raw body.
function readRawBytes(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Answers with the backend's answer: same status, same JSON (or an empty body).
async function passOn(answer, res) {
  const text = await answer.text();
  res.status(answer.status);
  if (!text) { res.end(); return; }
  res.setHeader("Content-Type", answer.headers.get("content-type") || "application/json");
  res.end(text);
}

// ---------- ESCROW PAYOUTS ----------
// Paystack "transfer recipient" for a vendor's bank account -- separate
// concept from the old subaccount split, created lazily on first payout
// and cached on the vendor row so it's only ever created once.
async function getOrCreateTransferRecipient(vendor) {
  if (vendor.transfer_recipient_code) return vendor.transfer_recipient_code;

  const SUPABASE_URL = env("SUPABASE_URL");
  const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
  const PAYSTACK_SECRET_KEY = env("PAYSTACK_SECRET_KEY");

  const res = await fetch("https://api.paystack.co/transferrecipient", {
    method: "POST",
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "nuban",
      name: vendor.account_name,
      account_number: vendor.account_number,
      bank_code: vendor.bank_code,
      currency: "NGN",
    }),
  });
  const json = await res.json();
  if (!res.ok || !json.status) throw new Error(json.message || "Could not register the vendor's bank account for payout.");
  const recipientCode = json.data.recipient_code;

  await fetch(`${SUPABASE_URL}/rest/v1/vendors?id=eq.${vendor.id}`, {
    method: "PATCH",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ transfer_recipient_code: recipientCode }),
  });
  return recipientCode;
}

// Actually moves held escrow money to the vendor's bank account and marks
// the order released. Called both when a buyer confirms receipt
// (release-payout.js) and by the daily auto-release cron
// (auto-release-payouts.js) -- identical money-moving logic, only who/what
// triggered it differs. Commission is simply left out of the transfer
// amount (kept in the platform's Paystack balance) -- the deposit, if any,
// passes through to the vendor in full, uncommissioned.
async function releaseOrderPayout(orderId) {
  const SUPABASE_URL = env("SUPABASE_URL");
  const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
  const PAYSTACK_SECRET_KEY = env("PAYSTACK_SECRET_KEY");
  const svcAuth = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  const svcHeaders = { ...svcAuth, "Content-Type": "application/json", Prefer: "return=minimal" };

  const orderRes = await fetch(
    `${SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}&select=id,payout_status,vendor:vendors(id,commission_pct,bank_code,account_number,account_name,transfer_recipient_code)`,
    { headers: svcAuth }
  );
  const [order] = await orderRes.json();
  if (!order) throw new Error("order not found");
  if (order.payout_status !== "held") return { transferred: false, reason: `payout_status is ${order.payout_status}, nothing to release` };

  const paymentsRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?order_id=eq.${orderId}&status=eq.paid&select=payment_type,amount`, { headers: svcAuth });
  const payments = await paymentsRes.json();
  const feeAmount = (payments || []).filter((p) => p.payment_type === "sale_price" || p.payment_type === "rental_fee").reduce((s, p) => s + Number(p.amount), 0);
  const depositAmount = (payments || []).filter((p) => p.payment_type === "deposit").reduce((s, p) => s + Number(p.amount), 0);
  if (feeAmount <= 0) return { transferred: false, reason: "no paid fee found for this order" };

  if (!order.vendor?.bank_code || !order.vendor?.account_number) {
    throw new Error("Vendor has no payout bank account on file yet.");
  }
  const commissionPct = Number(order.vendor.commission_pct ?? 3);
  const payoutAmount = feeAmount * (1 - commissionPct / 100) + depositAmount;
  const recipientCode = await getOrCreateTransferRecipient(order.vendor);

  const transferRes = await fetch("https://api.paystack.co/transfer", {
    method: "POST",
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "balance",
      amount: Math.round(payoutAmount * 100),
      recipient: recipientCode,
      reason: "Levromart order payout",
      reference: `payout_${orderId}_${Date.now()}`,
    }),
  });
  const transferJson = await transferRes.json();
  if (!transferRes.ok || !transferJson.status) {
    // Newer Paystack business accounts sometimes require a one-time OTP
    // approval on transfers as a fraud check -- if that's what's happening,
    // Paystack's message will say so, and it needs disabling from their
    // dashboard/support before payouts can be fully automatic.
    throw new Error(transferJson.message || "Paystack transfer failed");
  }

  await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}`, {
    method: "PATCH", headers: svcHeaders,
    body: JSON.stringify({
      payout_status: "released",
      payout_released_at: new Date().toISOString(),
      payout_transfer_code: transferJson.data?.transfer_code || transferJson.data?.reference || null,
      status: "completed",
    }),
  });

  return { transferred: true, amount: payoutAmount };
}

// Admin-only path for a dispute where the vendor genuinely never delivered
// -- refunds the buyer's original charge in full via Paystack. For a
// "held" order (escrow, vendor has no subaccount) the vendor was never
// paid, so this comes straight out of money still sitting on the
// platform's balance -- clean. For a "released" order (split payment,
// vendor's cut already settled automatically) Paystack still lets the
// refund go through, but it comes out of the platform's OWN balance since
// a split can't be pulled back from the vendor's side -- the caller is
// expected to have warned about that (see adminRefundOrder in the client).
async function refundOrderPayout(orderId) {
  const SUPABASE_URL = env("SUPABASE_URL");
  const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
  const PAYSTACK_SECRET_KEY = env("PAYSTACK_SECRET_KEY");
  const svcAuth = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  const svcHeaders = { ...svcAuth, "Content-Type": "application/json", Prefer: "return=minimal" };

  const orderRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}&select=id,status,payout_status`, { headers: svcAuth });
  const [order] = await orderRes.json();
  if (!order) throw new Error("order not found");
  // payout_status is only set once the order reaches "handed_over" (held or
  // released, per transition_order_status); for an order cancelled before
  // that, it's still null here -- that's fine, there's just nothing to claw
  // back from the vendor's side yet. Only block re-refunding an order that's
  // already been refunded.
  if (order.payout_status === "refunded") throw new Error(`Can't refund, this order was already refunded.`);

  const paymentsRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?order_id=eq.${orderId}&status=eq.paid&select=provider_reference&limit=1`, { headers: svcAuth });
  const [payment] = await paymentsRes.json();
  if (!payment) throw new Error("No paid payment found for this order.");

  // Paid through the app's checkout (references "lvm_ord_..."): the backend's refund queue gives that money back, once,
  // and checks the vendor's payout first. Never refund it from here too, or the customer could be refunded twice.
  const newCheckoutRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?order_id=eq.${orderId}&status=eq.paid&provider_reference=like.lvm_ord_*&select=id&limit=1`, { headers: svcAuth });
  const [newCheckout] = await newCheckoutRes.json();
  if (newCheckout) {
    // a cancelled order's refund is queued by the database by itself (migration 0008)
    if (order.status === "cancelled") return { refunded: true, queued: true };
    throw new Error("This order was paid through the app's checkout. Refund it from Admin → Payments → Refunds, which checks the vendor's payout and refunds only once.");
  }

  const refundRes = await fetch("https://api.paystack.co/refund", {
    method: "POST",
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ transaction: payment.provider_reference }),
  });
  const refundJson = await refundRes.json();
  if (!refundRes.ok || !refundJson.status) {
    throw new Error(refundJson.message || "Paystack refund failed");
  }

  await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${orderId}`, {
    method: "PATCH", headers: svcHeaders,
    body: JSON.stringify({ payout_status: "refunded", status: "cancelled" }),
  });

  return { refunded: true };
}

const MEDRIS_LOGO_URL = "https://levromart.vercel.app/icon-512.png";

// One shared, inline-styled layout for every transactional email — a
// teal header with the Levromart mark, a white content card, and a footer.
// Inline styles only: most email clients strip <style> blocks.
function emailShell({ preheader, heading, bodyHtml, ctaLabel, ctaUrl }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>Levromart</title></head>
  <body style="margin:0;padding:0;background:#eaf3ee;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
    <span style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader || ""}</span>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eaf3ee;padding:28px 12px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
          <tr><td style="background:#0d8a5f;background-image:linear-gradient(135deg,#0b7a55 0%,#16a06a 60%,#2fc58a 100%);border-radius:22px 22px 0 0;padding:34px 28px 54px;text-align:center;">
            <table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr><td style="background:#ffffff;border-radius:20px;padding:10px;box-shadow:0 8px 22px rgba(0,60,40,0.28);">
              <img src="${MEDRIS_LOGO_URL}" width="60" height="60" alt="Levromart" style="display:block;border-radius:14px;">
            </td></tr></table>
            <div style="margin-top:14px;color:#ffffff;font-size:24px;font-weight:800;letter-spacing:-0.02em;">Levromart</div>
            <div style="margin-top:4px;color:#d7f5e7;font-size:13px;letter-spacing:0.04em;">Shop. Sell. Pay safely.</div>
          </td></tr>
          <tr><td style="background:#ffffff;border-radius:0 0 22px 22px;padding:0 0 6px;box-shadow:0 10px 34px rgba(7,70,50,0.12);">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:-30px;"><tr><td style="padding:0 18px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:18px;border:1px solid #e3efe9;"><tr><td style="padding:30px 26px 12px;">
                <h1 style="margin:0 0 16px;font-size:23px;line-height:1.25;color:#10231c;font-weight:800;letter-spacing:-0.01em;">${heading}</h1>
                <div style="font-size:15px;line-height:1.65;color:#3a4a45;">${bodyHtml}</div>
                ${ctaUrl ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 8px;"><tr><td style="border-radius:999px;background:#16a06a;background-image:linear-gradient(135deg,#16a06a,#0b7a55);box-shadow:0 8px 18px rgba(11,122,85,0.35);"><a href="${ctaUrl}" style="display:inline-block;padding:14px 30px;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;border-radius:999px;">${ctaLabel || "Open Levromart"}</a></td></tr></table><p style="margin:10px 0 0;font-size:12px;color:#8aa098;word-break:break-all;">Button not working? Paste this link in your browser:<br><a href="${ctaUrl}" style="color:#0b7a55;">${ctaUrl}</a></p>` : ""}
              </td></tr></table>
            </td></tr></table>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:22px 28px 26px;text-align:center;">
              <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#0b7a55;">Levromart</p>
              <p style="margin:0;font-size:12px;line-height:1.6;color:#7a9089;">A marketplace for students and shoppers in Lagos: products, services and packages, paid for safely in the app.<br>You are getting this email because of activity on your Levromart account.</p>
            </td></tr></table>
          </td></tr>
        </table>
        <p style="margin:16px 0 0;font-size:11px;color:#8aa098;">&copy; Levromart. All rights reserved.</p>
      </td></tr>
    </table>
  </body></html>`;
}

async function sendResendEmail(resendKey, { to, subject, html }) {
  // onboarding@resend.dev is Resend's shared, pre-verified sender — works
  // immediately with no setup, but reads as a resend.dev address to the
  // recipient. Once you verify your own domain in Resend, set EMAIL_FROM
  // in Vercel (e.g. "Levromart <orders@yourdomain.com>") to use it instead.
  const from = process.env.EMAIL_FROM || "Levromart <onboarding@resend.dev>";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, subject, html }),
  });
  if (res.ok) return { ok: true };
  let errBody;
  try { errBody = await res.json(); } catch (e) { errBody = await res.text().catch(() => ""); }
  return { ok: false, status: res.status, error: (errBody && errBody.message) || JSON.stringify(errBody) };
}

// Generic email for any row in the `notifications` table — used by
// api/notify-email.js so every in-app notification (new order, buyer
// request, review, dispute update, etc.) also reaches an inbox, without
// needing a bespoke template per notification type. Returns the full
// {ok, status, error} result (not just a boolean) so the caller can log
// *why* a send failed instead of just that it failed.
async function sendNotificationEmail(resendKey, { to, name, title, body, link }) {
  if (!resendKey) return { ok: false, error: "RESEND_API_KEY not configured" };
  if (!to) return { ok: false, error: "no recipient email" };
  return sendResendEmail(resendKey, {
    to,
    subject: title,
    html: emailShell({
      preheader: body || title,
      heading: esc(title),
      bodyHtml: `<p style="margin:0 0 6px;font-size:14px;color:#3a4a45;">Hi ${esc(name || "there")},</p>${body ? `<p style="margin:0 0 6px;font-size:14px;color:#3a4a45;">${esc(body)}</p>` : ""}`,
      ctaLabel: "Open in Levromart", ctaUrl: link,
    }),
  });
}
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

module.exports = { readBody, env, backendUrl, readRawBytes, passOn, sendNotificationEmail, releaseOrderPayout, refundOrderPayout, esc, getR2Client, r2PublicUrl };
