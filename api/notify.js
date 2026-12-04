// POST { notificationId }, header x-webhook-secret -> { email, push }
// Called by a single Postgres trigger (net.http_post) every time a row is
// inserted into `notifications` — see migration medris_035/036/046/065.
// This is what makes every in-app notification also become an email and a
// push, without each client action having to remember to trigger either.
// Merged from the old separate notify-email.js / notify-push.js into one
// function that fires both channels per call (Vercel's Hobby plan caps
// deployments at 12 serverless functions, and the DB only needs to make
// one webhook call per notification now instead of two).

const webpush = require("web-push");
const crypto = require("crypto");
const { readBody, env, sendNotificationEmail } = require("./_util");

// Per-call, per-callee token (HMAC with the service key, never sent anywhere else).
function callToken(secret, callId, calleeId) {
  return crypto.createHmac("sha256", secret).update(`call:${callId}:${calleeId}`).digest("hex");
}

const VAPID_PUBLIC_KEY = "BCfvxYgwU6NRT9TtInaGpIgY8wzYWmnezuwOIJznEdBuN4QFb-AvjzY11CEFMYscEHkFWkJzzVxS47Ju6zmscMA";

// A sticker comment is stored as ::s:still/2b50::; in a notification it reads as the emoji itself.
const cleanBody = (b) => String(b == null ? "" : b).replace(/::s:(?:still\/|3d\/)?([0-9a-f-]+)::/gi, (_m, hex) => { try { return String.fromCodePoint(...hex.split("-").map((h) => parseInt(h, 16))); } catch (_) { return "sticker"; } });
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  try {
    const body = JSON.parse(await readBody(req));

    // "Decline" button on an incoming-call notification, pressed while the app is
    // closed. The service worker has no login, so it sends the one-time token that
    // was minted for this exact call + callee when the push was created.
    // "Send a test call alert to my phone" from Settings: proves the whole push path for this user.
    if (body.action === "test-push") {
      const SUPABASE_URL = env("SUPABASE_URL");
      const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
      const svc = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
      const me = await (await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${String(body.accessToken || "")}` } })).json();
      if (!me || !me.id) { res.status(401).json({ error: "Please log in again." }); return; }
      const out = await sendPush(SUPABASE_URL, svc, {
        id: "test", user_id: me.id, type: "incoming_call", title: "Test call from Levromart",
        body: "If you can see this with the app closed, call alerts work on this phone.",
        target_view: "home", target_params: { callerName: "Levromart" }
      });
      res.status(200).json(out);
      return;
    }

    if (body.action === "decline-call") {
      const SUPABASE_URL = env("SUPABASE_URL");
      const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
      const svc = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };
      const callId = String(body.callId || "");
      if (!/^[0-9a-f-]{36}$/i.test(callId)) { res.status(400).json({ error: "bad call id" }); return; }
      const [call] = await (await fetch(`${SUPABASE_URL}/rest/v1/voice_calls?id=eq.${callId}&select=id,callee_id,status`, { headers: svc })).json();
      if (!call || !callToken(SERVICE_KEY, call.id, call.callee_id) || callToken(SERVICE_KEY, call.id, call.callee_id) !== String(body.token || "")) {
        res.status(401).json({ error: "Unauthorized" }); return;
      }
      if (call.status === "ringing") {
        await fetch(`${SUPABASE_URL}/rest/v1/voice_calls?id=eq.${callId}&status=eq.ringing`, {
          method: "PATCH", headers: { ...svc, Prefer: "return=minimal" },
          body: JSON.stringify({ status: "declined", ended_at: new Date().toISOString() }),
        });
      }
      res.status(200).json({ ok: true });
      return;
    }

    if (req.headers["x-webhook-secret"] !== env("EMAIL_WEBHOOK_SECRET")) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    // PAUSED for now (it was overloading Vercel): the "Orders need your attention" and "order is still waiting" pushes.
    // Everything else (messages, calls, order updates, a person's own "Order reminder") works as before.
    // Switch them back on by setting the Vercel variable ORDER_REMINDER_PUSH to "on".
    const orderReminderPushOn = process.env.ORDER_REMINDER_PUSH === "on";

    // Batched 30-second reminders from the database job: push only (no inbox row, no email).
    if (Array.isArray(body.reminders)) {
      const SU = env("SUPABASE_URL");
      const SK = env("SUPABASE_SERVICE_ROLE_KEY");
      const sh = { apikey: SK, Authorization: `Bearer ${SK}` };
      let sent = 0;
      for (const r of body.reminders.slice(0, 500)) {
        if (!r || !r.user_id) continue;
        if (r.kind === "orders" && !orderReminderPushOn) continue;
        const out = await sendPush(SU, sh, {
          id: `reminder-${r.kind || "x"}-${r.user_id}`,
          user_id: r.user_id,
          type: r.kind === "orders" ? "order_reminder" : "new_message",
          title: String(r.title || "Levromart"),
          body: String(r.body || ""),
          target_view: r.view || "home",
          target_params: r.params || {},
          reminder: true,
        }).catch(() => ({ sent: 0 }));
        sent += out.sent || 0;
      }
      res.status(200).json({ reminders: body.reminders.length, sent });
      return;
    }

    const { notificationId } = body;

    if (!notificationId) {
      res.status(400).json({ error: "notificationId required" });
      return;
    }

    const SUPABASE_URL = env("SUPABASE_URL");
    const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");

    const svcHeaders = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`
    };

    const nRes = await fetch(
      `${SUPABASE_URL}/rest/v1/notifications?id=eq.${notificationId}&select=*`,
      { headers: svcHeaders }
    );

    const [n] = await nRes.json();

    if (!n) {
      res.status(200).json({
        email: {
          sent: false,
          reason: "notification not found"
        },
        push: {
          sent: 0
        }
      });
      return;
    }

    // Automatic order nudges (not the "Order reminder" a person sends themselves): push stays paused to protect
    // Vercel, but the reminder still reaches the person's inbox, at most once per order per 6 hours so a stuck
    // order does not fill it (the nudges themselves repeat every 30 minutes).
    if (n.type === "order_reminder" && n.title !== "Order reminder" && !orderReminderPushOn) {
      const email = await sendReminderEmailOncePerWindow(SUPABASE_URL, svcHeaders, n).catch((e) => ({ sent: false, reason: String((e && e.message) || e) }));
      res.status(200).json({ email, push: { sent: 0 }, note: "order reminder push paused" });
      return;
    }

    // The caller's app asks for the call alert to be repeated while it is still ringing.
    if (body.ringAgain) {
      const callId = n.type === "incoming_call" && n.target_params && n.target_params.callId;
      const [call] = callId ? await (await fetch(`${SUPABASE_URL}/rest/v1/voice_calls?id=eq.${callId}&select=status,created_at`, { headers: svcHeaders })).json() : [];
      if (!call || call.status !== "ringing" || Date.now() - new Date(call.created_at).getTime() > 50000) {
        res.status(200).json({ push: { sent: 0 }, skipped: "not ringing" });
        return;
      }
      res.status(200).json({ push: await sendPush(SUPABASE_URL, svcHeaders, n) });
      return;
    }

    // Calls are time-critical and pointless in an inbox: push only, no email.
    // Points alerts are frequent, so they are push + in-app only as well.
    const callType = n.type === "incoming_call" || n.type === "missed_call" || n.type === "points" || n.type === "rank_change";
    const [email, push, whatsapp] = await Promise.all([
      callType ? Promise.resolve({ sent: false, reason: "not emailed" }) : sendEmail(SUPABASE_URL, svcHeaders, n),
      sendPush(SUPABASE_URL, svcHeaders, n),
      sendWhatsApp(SUPABASE_URL, svcHeaders, n).catch((e) => ({ sent: false, reason: String(e && e.message || e) })),
    ]);

    res.status(200).json({ email, push, whatsapp });
  } catch (err) {
    res.status(500).json({
      error: err.message || "Server error"
    });
  }
};

// WhatsApp alerts: a new order, and the "remind vendor / remind customer" buttons. On by default for shops (and for
// customers who gave a WhatsApp number); sends nothing until the engineer sets the Vercel variables below.
// Uses the WhatsApp Business Cloud API with ONE approved utility template whose body is "Levromart: {{1}}", so the
// wording per situation (pending / confirmed / on its way / new order) is decided here in code and needs no new approval.
//   Either Twilio (preferred when all four are set): TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN (secret), TWILIO_WHATSAPP_FROM (the WhatsApp sender number),
//   TWILIO_WHATSAPP_CONTENT_SID (the approved template, body "Levromart: {{1}}"); or Meta directly:
//   WHATSAPP_TOKEN     permanent access token (secret - Vercel variable only, never in code)
//   WHATSAPP_PHONE_ID  the sending phone number id from the WhatsApp Business account
//   WHATSAPP_TEMPLATE  name of the approved template (default "levromart_alert", language en)
function whatsappTextFor(n) {
  // A call: the same moment the call alert goes out, a short WhatsApp "beep" so the person notices (no real call is made).
  if (n.type === "incoming_call") return `${String(n.body || "Someone is calling you.").replace(/\s+is calling you\.?$/i, "")} is trying to reach you on Levromart. Open the app to answer.`;
  if (n.type === "new_order") return "You have a new order. Open Levromart to accept or decline it.";
  if (n.type === "order_followup") return String(n.body || "").trim();
  if (n.type === "order_reminder_customer" || (n.type === "order_reminder" && n.title === "Order reminder")) return String(n.body || "").trim();
  return "";
}
async function sendWhatsApp(SUPABASE_URL, svcHeaders, n) {
  const text = whatsappTextFor(n).replace(/\s+/g, " ").slice(0, 600);
  if (!text) return { sent: false, reason: "not a WhatsApp alert" };
  const token = process.env.WHATSAPP_TOKEN || "";
  const phoneId = process.env.WHATSAPP_PHONE_ID || "";
  const twilioSid = process.env.TWILIO_ACCOUNT_SID || "";
  const twilioAuth = process.env.TWILIO_AUTH_TOKEN || "";
  const twilioFrom = (process.env.TWILIO_WHATSAPP_FROM || "").replace(/\D/g, "");
  const useTwilio = !!(twilioSid && twilioAuth && twilioFrom);
  if (!useTwilio && (!token || !phoneId)) return { sent: false, reason: "WhatsApp not configured" };
  // A shop's number (unless it turned alerts off), otherwise the customer's own number.
  let raw = "";
  const [v] = await (await fetch(`${SUPABASE_URL}/rest/v1/vendors?user_id=eq.${n.user_id}&deleted_at=is.null&select=whatsapp_number,whatsapp_alerts`, { headers: svcHeaders })).json();
  if (v) {
    if (v.whatsapp_alerts === false) return { sent: false, reason: "shop turned alerts off" };
    raw = v.whatsapp_number || "";
  }
  if (!raw) {
    const [u] = await (await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${n.user_id}&select=whatsapp_number`, { headers: svcHeaders })).json();
    raw = (u && u.whatsapp_number) || "";
  }
  let digits = String(raw).replace(/\D/g, "");
  if (!digits) return { sent: false, reason: "no WhatsApp number" };
  if (digits.startsWith("0")) digits = "234" + digits.slice(1);
  if (!/^[1-9]\d{9,14}$/.test(digits)) return { sent: false, reason: "invalid number" };
  if (useTwilio) {
    // Twilio WhatsApp: a business-started message must use an approved template (Content SID, body "Levromart: {{1}}").
    const form = new URLSearchParams({ To: `whatsapp:+${digits}`, From: `whatsapp:+${twilioFrom}` });
    const contentSid = process.env.TWILIO_WHATSAPP_CONTENT_SID || "";
    if (contentSid) { form.set("ContentSid", contentSid); form.set("ContentVariables", JSON.stringify({ "1": text })); }
    else form.set("Body", `Levromart: ${text}`);
    const tr = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioSid)}/Messages.json`, {
      method: "POST",
      headers: { Authorization: "Basic " + Buffer.from(`${twilioSid}:${twilioAuth}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    return tr.ok ? { sent: true, via: "twilio" } : { sent: false, reason: `Twilio responded ${tr.status}` };
  }
  const r = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", to: digits, type: "template",
      template: { name: process.env.WHATSAPP_TEMPLATE || "levromart_alert", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text }] }] },
    }),
  });
  return r.ok ? { sent: true } : { sent: false, reason: `WhatsApp responded ${r.status}` };
}

// Order reminder emails: the first reminder for an order in each 6-hour window is emailed, the rest are skipped.
const REMINDER_EMAIL_WINDOW_MS = 6 * 60 * 60 * 1000;
async function sendReminderEmailOncePerWindow(SUPABASE_URL, svcHeaders, n) {
  const orderId = n.target_params && n.target_params.orderId;
  const createdMs = new Date(n.created_at || Date.now()).getTime();
  if (orderId && /^[0-9a-f-]{36}$/i.test(String(orderId))) {
    const windowStart = new Date(Math.floor(createdMs / REMINDER_EMAIL_WINDOW_MS) * REMINDER_EMAIL_WINDOW_MS).toISOString();
    const q = `${SUPABASE_URL}/rest/v1/notifications?user_id=eq.${n.user_id}&type=eq.order_reminder` +
      `&title=neq.${encodeURIComponent("Order reminder")}&target_params->>orderId=eq.${orderId}` +
      `&created_at=gte.${encodeURIComponent(windowStart)}&created_at=lt.${encodeURIComponent(new Date(createdMs).toISOString())}&select=id&limit=1`;
    const earlier = await (await fetch(q, { headers: svcHeaders })).json();
    if (Array.isArray(earlier) && earlier.length) return { sent: false, reason: "already emailed in this 6-hour window" };
  }
  return sendEmail(SUPABASE_URL, svcHeaders, n);
}

async function sendEmail(SUPABASE_URL, svcHeaders, n) {
  const uRes = await fetch(
    `${SUPABASE_URL}/rest/v1/users?id=eq.${n.user_id}&select=email,name`,
    { headers: svcHeaders }
  );

  const [u] = await uRes.json();

  if (!u?.email) {
    return {
      sent: false,
      reason: "no email on file"
    };
  }

  const RESEND_API_KEY = process.env.RESEND_API_KEY || "";

  if (!RESEND_API_KEY) {
    return {
      sent: false,
      reason: "RESEND_API_KEY not configured"
    };
  }

  const origin = "https://levromart.vercel.app";

  const link =
    `${origin}/?nview=${encodeURIComponent(n.target_view || "home")}` +
    `&nparams=${encodeURIComponent(JSON.stringify(n.target_params || {}))}`;

  const result = await sendNotificationEmail(RESEND_API_KEY, {
    to: u.email,
    name: u.name,
    title: n.title,
    body: cleanBody(n.body),
    link
  });

  return {
    sent: result.ok,
    status: result.status,
    error: result.error
  };
}

// Which picture goes on the notification: the person (or shop) it is about, like WhatsApp,
// otherwise a Levromart icon for the kind of event. The small status-bar badge stays the app mark.
const TYPE_ICON = [
  [/payment|paid|payout|refund|commission/, "payment"],
  [/order|offer|request|reminder/, "order"],
  [/follow/, "follow"],
  [/wishlist|favou?rite|like/, "heart"],
  [/review|comment|rating|points|rank_change/, "review"],
  [/admin|vendor_(approved|application|deleted|renamed)|dispute/, "admin"],
  [/message/, "message"],
];
const pushKind = (e) => /fcm\.googleapis|android/.test(String(e)) ? "android" : /push\.apple/.test(String(e)) ? "apple" : /mozilla/.test(String(e)) ? "firefox" : "other";
const isHttps = (u) => /^https:\/\//.test(String(u || ""));
// The picture is composed on the fly by /api/notif-icon (person/shop photo or initials, or an event icon,
// with the small Levromart mark at the bottom-right, like WhatsApp and Instagram).
const ICON_ORIGIN = "https://levromart.com";
const composeIcon = ({ u, n, k }) => `${ICON_ORIGIN}/api/notif-icon?` + [u && `u=${encodeURIComponent(u)}`, n && `n=${encodeURIComponent(String(n).slice(0, 60))}`, k && `k=${k}`].filter(Boolean).join("&");
async function pickNotificationIcon(SUPABASE_URL, svcHeaders, n) {
  const tp = n.target_params || {};
  const person = tp.callerAvatar || tp.senderAvatar;
  if (isHttps(person)) return composeIcon({ u: person, n: tp.callerName || tp.senderName || n.actor_name });
  if (tp.callerName || tp.senderName) return composeIcon({ n: tp.callerName || tp.senderName });
  if (n.vendor_id) {
    try {
      const [v] = await (await fetch(`${SUPABASE_URL}/rest/v1/vendors?id=eq.${n.vendor_id}&select=logo_url,business_name,user_id`, { headers: svcHeaders })).json();
      if (v && v.user_id !== n.user_id && (isHttps(v.logo_url) || v.business_name)) return composeIcon({ u: isHttps(v.logo_url) ? v.logo_url : "", n: v.business_name });
    } catch (_) {}
  }
  if (isHttps(n.actor_avatar_url) || n.actor_name) return composeIcon({ u: isHttps(n.actor_avatar_url) ? n.actor_avatar_url : "", n: n.actor_name });
  const type = String(n.type || "").toLowerCase();
  const hit = TYPE_ICON.find(([re]) => re.test(type));
  return hit ? composeIcon({ k: hit[1] }) : "/levromart-notification-icon.png";
}

async function sendPush(SUPABASE_URL, svcHeaders, n) {
  // Always send the push. Whether to show it is decided on the phone: the service worker (src/service-worker/sw.js) shows nothing when
  // the app is open and on screen. Skipping the push here because the app "looked open" in the last 45 seconds used to drop alerts that
  // arrived just after the app was closed or swiped away (no "closed" signal reaches the server in that case).
  const subsRes = await fetch(
    `${SUPABASE_URL}/rest/v1/push_subscriptions?user_id=eq.${n.user_id}&select=*`,
    { headers: svcHeaders }
  );

  let subs = await subsRes.json();
  // a business account's alerts also reach its owner's phone, marked with the business's name
  let businessName = null;
  try {
    const lr = await fetch(`${SUPABASE_URL}/rest/v1/business_links?business_user_id=eq.${n.user_id}&select=owner_id,label&limit=1`, { headers: svcHeaders });
    const link = lr.ok ? (await lr.json())[0] : null;
    if (link && link.owner_id) {
      const vr = await fetch(`${SUPABASE_URL}/rest/v1/vendors?user_id=eq.${n.user_id}&select=business_name&limit=1`, { headers: svcHeaders });
      const vrow = vr.ok ? (await vr.json())[0] : null;
      businessName = (vrow && vrow.business_name) || link.label || "Your business";
      const or = await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?user_id=eq.${link.owner_id}&select=*`, { headers: svcHeaders });
      const osubs = or.ok ? await or.json() : [];
      const have = new Set((Array.isArray(subs) ? subs : []).map((x) => x.endpoint));
      subs = [...(Array.isArray(subs) ? subs : []), ...(Array.isArray(osubs) ? osubs : []).filter((x) => !have.has(x.endpoint))];
    }
  } catch (_) { /* its own devices still get it */ }
  if (n.reminder && Array.isArray(subs) && subs.length > 1) {
    // Reminders repeat often: one per push service (newest first) so a phone with the app and a browser tab doesn't buzz twice.
    const seen = new Set();
    subs = subs.slice().sort((x, y) => String(y.created_at || "").localeCompare(String(x.created_at || ""))).filter((s2) => { const k = pushKind(s2.endpoint); if (seen.has(k)) return false; seen.add(k); return true; });
  }

  if (!subs || subs.length === 0) {
    return {
      sent: 0,
      reason: "no push subscriptions"
    };
  }

  const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";

  if (!VAPID_PRIVATE_KEY) {
    return {
      sent: 0,
      reason: "VAPID_PRIVATE_KEY not configured"
    };
  }

  webpush.setVapidDetails(
    "mailto:support@levromart.app",
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );

  const origin = "https://levromart.vercel.app";

  const url =
    `${origin}/?nview=${encodeURIComponent(n.target_view || "home")}` +
    `&nparams=${encodeURIComponent(JSON.stringify(n.target_params || {}))}`;

  // Keep both the classic service-worker payload and the iOS 18.4+
  // Declarative Web Push shape. This makes the notification user-visible
  // even if the Home Screen web app is closed and the service worker cannot
  // be started in time. Older browsers simply use the classic fields.
  // An incoming call stays on screen until it is tapped (or the caller gives up),
  // and the push expires after 45s so a stale "ringing" never shows up late.
  const isIncomingCall = n.type === "incoming_call";
  const callId = isIncomingCall ? (n.target_params && n.target_params.callId) : null;
  const iconUrl = await pickNotificationIcon(SUPABASE_URL, svcHeaders, n);
  const callActions = isIncomingCall ? [
    { action: "answer", title: "Answer" },
    { action: "decline", title: "Decline" }
  ] : undefined;
  const declineToken = callId ? callToken(env("SUPABASE_SERVICE_ROLE_KEY"), callId, n.user_id) : undefined;
  const payload = JSON.stringify({
    actions: callActions,
    call: callId ? { id: callId, token: declineToken } : undefined,
    title: businessName ? `${businessName}: ${n.title}` : n.title,
    body: cleanBody(n.body),
    url,
    target_view: n.target_view || "home",
    target_params: n.target_params || {},
    requireInteraction: isIncomingCall,
    reminder: !!n.reminder,
    tag: isIncomingCall ? "levromart-incoming-call" : `levromart-${n.id}`,
    icon: iconUrl,
    badge: '/levromart-badge.png',
    silent: false,
    web_push: 8030,
    notification: {
      title: businessName ? `${businessName}: ${n.title}` : n.title,
      body: cleanBody(n.body),
      icon: iconUrl,
      badge: '/levromart-badge.png',
      silent: false,
      tag: isIncomingCall ? "levromart-incoming-call" : `levromart-${n.id}`,
      renotify: true,
      requireInteraction: isIncomingCall,
      actions: callActions,
      navigate: url
    }
  });

  let sent = 0;
  const results = [];

  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: s.endpoint,
            keys: {
              p256dh: s.p256dh,
              auth: s.auth_key
            }
          },
          payload,
          { urgency: 'high', TTL: isIncomingCall ? 45 : (n.reminder ? 60 : 86400) }
        );

        sent++;
        results.push({ kind: pushKind(s.endpoint), ok: true });
      } catch (err) {
        results.push({ kind: pushKind(s.endpoint), ok: false, status: err.statusCode || 0 });
        // 404/410 = the browser unsubscribed or the subscription expired.
        // Clean it up.
        if (err.statusCode === 404 || err.statusCode === 410) {
          await fetch(
            `${SUPABASE_URL}/rest/v1/push_subscriptions?id=eq.${s.id}`,
            {
              method: "DELETE",
              headers: svcHeaders
            }
          );
        }
      }
    })
  );

  return { sent, results };
}
