// FUTES Yard — push-notify Edge Function
// Deploy as a Supabase Edge Function named exactly: push-notify
// (see ../../PUSH-NOTIFICATIONS.md for the full deploy order).
//
// Actions:
//   GET  ?action=public-key            -> { publicKey }   (VAPID public key only)
//   POST { action: "public-key" }      -> { publicKey }
//   POST { action: "subscribe", subscription, user_agent }   (JWT required)
//   POST { action: "unsubscribe", endpoint }                 (JWT required)
//   POST { action: "notify", message_id }                    (JWT required,
//        caller must be the message sender; recipients are computed here,
//        never trusted from the browser)
//
// Secrets: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by
// Supabase automatically. The VAPID private key is generated once and
// stored in public.push_config (RLS on, no policies = service role only).
// It is never returned to any client.
//
// Known limit: chat mute preferences live in each student's browser
// (localStorage fy_chat_prefs), so the server cannot skip muted chats.
// Blocks ARE server-side (public.blocked_users) and are respected below.

import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_ROLE_KEY") ?? "";

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ---------------- VAPID keys (generated once, stored server-side) -------- */

async function ensureVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const { data: existing } = await admin
    .from("push_config")
    .select("public_key, private_key")
    .eq("id", 1)
    .maybeSingle();
  if (existing?.public_key && existing?.private_key) {
    return { publicKey: existing.public_key, privateKey: existing.private_key };
  }
  const keys = webpush.generateVAPIDKeys();
  // ignoreDuplicates: if two first-calls race, the first stored pair wins.
  await admin.from("push_config").upsert(
    { id: 1, public_key: keys.publicKey, private_key: keys.privateKey },
    { onConflict: "id", ignoreDuplicates: true },
  );
  const { data: stored } = await admin
    .from("push_config")
    .select("public_key, private_key")
    .eq("id", 1)
    .maybeSingle();
  if (!stored?.public_key || !stored?.private_key) {
    throw new Error("push_config is not ready — run push-notifications.sql first");
  }
  return { publicKey: stored.public_key, privateKey: stored.private_key };
}

/* ---------------- Auth --------------------------------------------------- */

async function requireUser(req: Request): Promise<{ id: string } | null> {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  return { id: data.user.id };
}

async function approvedProfile(userId: string) {
  const { data } = await admin
    .from("profiles")
    .select("id, display_name, id_card_name, department, level, approved")
    .eq("id", userId)
    .maybeSingle();
  return data ?? null;
}

/* ---------------- Subscribe / unsubscribe -------------------------------- */

async function handleSubscribe(req: Request, body: any): Promise<Response> {
  const user = await requireUser(req);
  if (!user) return json({ error: "Sign in required" }, 401);
  const profile = await approvedProfile(user.id);
  if (!profile || profile.approved !== true) {
    return json({ error: "Approved students only" }, 403);
  }
  const sub = body?.subscription ?? {};
  const endpoint = String(sub.endpoint ?? "");
  const p256dh = String(sub.keys?.p256dh ?? "");
  const authKey = String(sub.keys?.auth ?? "");
  if (!endpoint.startsWith("https://") || endpoint.length > 2000 ||
      !p256dh || p256dh.length > 500 || !authKey || authKey.length > 500) {
    return json({ error: "Invalid subscription" }, 400);
  }
  // Upsert on endpoint: a shared phone re-points to whoever is signed in
  // now, so the previous student's notifications stop on this device.
  const { error } = await admin.from("push_subscriptions").upsert(
    {
      user_id: user.id,
      endpoint,
      p256dh,
      auth: authKey,
      user_agent: String(body?.user_agent ?? "").slice(0, 300) || null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "endpoint" },
  );
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true });
}

async function handleUnsubscribe(req: Request, body: any): Promise<Response> {
  const user = await requireUser(req);
  if (!user) return json({ error: "Sign in required" }, 401);
  const endpoint = String(body?.endpoint ?? "");
  if (!endpoint) return json({ error: "endpoint required" }, 400);
  // Only delete if the row still belongs to the caller.
  const { error } = await admin
    .from("push_subscriptions")
    .delete()
    .eq("endpoint", endpoint)
    .eq("user_id", user.id);
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true });
}

/* ---------------- Notify -------------------------------------------------- */

function previewText(msg: any): string {
  const body = String(msg.body ?? "").trim();
  switch (msg.media_type) {
    case "image": return body ? `📷 Photo · ${body}` : "📷 Photo";
    case "video": return body ? `🎬 Video · ${body}` : "🎬 Video";
    case "audio": return "🎤 Voice note";
    case "sticker": return body ? `🎉 Sticker ${body}` : "🎉 Sticker";
    default: return body || "New message";
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}

async function recipientsFor(msg: any, sender: any): Promise<{
  ids: string[];
  view: "chats" | "groups";
  contextLabel: string;
}> {
  const thread = String(msg.thread_key ?? "");
  if (msg.kind === "dm") {
    const ids = thread.split(":").filter((x: string) => UUID_RE.test(x));
    const other = ids.find((x: string) => x !== String(msg.sender_id));
    return { ids: other ? [other] : [], view: "chats", contextLabel: "" };
  }
  if (msg.kind === "group") {
    if (!UUID_RE.test(thread)) return { ids: [], view: "groups", contextLabel: "" };
    const [{ data: members }, { data: group }] = await Promise.all([
      admin.from("group_members").select("user_id").eq("group_id", thread).limit(1000),
      admin.from("groups").select("name").eq("id", thread).maybeSingle(),
    ]);
    const ids = (members ?? [])
      .map((m: any) => String(m.user_id))
      .filter((id: string) => id !== String(msg.sender_id));
    return {
      ids: [...new Set(ids)],
      view: "groups",
      contextLabel: group?.name ? String(group.name) : "Group",
    };
  }
  if (msg.kind === "department") {
    // Class thread_key is "Department Name|200" (legacy: "Department:200"
    // or bare department, in which case use the sender's own class).
    let dept = thread;
    let level: number | null = null;
    if (thread.includes("|")) {
      const parts = thread.split("|");
      level = parseInt(parts[parts.length - 1], 10) || null;
      dept = parts.slice(0, -1).join("|");
    } else {
      const m = thread.match(/^(.*):(100|200|300|400|500)$/);
      if (m) { dept = m[1]; level = parseInt(m[2], 10); }
    }
    if (!level) { dept = sender?.department ?? dept; level = sender?.level ?? null; }
    if (!dept || !level) return { ids: [], view: "groups", contextLabel: "" };
    const { data } = await admin
      .from("profiles")
      .select("id")
      .eq("department", dept)
      .eq("level", level)
      .eq("approved", true)
      .limit(1000);
    const ids = (data ?? [])
      .map((p: any) => String(p.id))
      .filter((id: string) => id !== String(msg.sender_id));
    return {
      ids: [...new Set(ids)],
      view: "groups",
      contextLabel: `${dept} · ${level}L`,
    };
  }
  return { ids: [], view: "chats", contextLabel: "" };
}

async function handleNotify(req: Request, body: any): Promise<Response> {
  const user = await requireUser(req);
  if (!user) return json({ error: "Sign in required" }, 401);
  const messageId = String(body?.message_id ?? "");
  if (!UUID_RE.test(messageId)) return json({ error: "message_id required" }, 400);

  const { data: msg } = await admin
    .from("messages")
    .select("*")
    .eq("id", messageId)
    .maybeSingle();
  if (!msg) return json({ error: "Message not found" }, 404);
  // Only the sender may trigger notifications for their own message.
  if (String(msg.sender_id) !== user.id) return json({ error: "Not your message" }, 403);
  if (msg.deleted_at) return json({ ok: true, sent: 0, skipped: "deleted" });
  // Replay guard: never notify for old messages (dedupe below is the
  // second line of defence).
  const ageMs = Date.now() - new Date(msg.created_at).getTime();
  if (!Number.isFinite(ageMs) || ageMs > 15 * 60 * 1000) {
    return json({ ok: true, sent: 0, skipped: "too-old" });
  }

  const sender = await approvedProfile(user.id);
  if (!sender || sender.approved !== true) {
    return json({ error: "Approved students only" }, 403);
  }
  const senderName =
    String(sender.display_name ?? "").trim() ||
    String(sender.id_card_name ?? "").trim() ||
    "FUTES student";

  const { ids, view, contextLabel } = await recipientsFor(msg, sender);
  if (!ids.length) return json({ ok: true, sent: 0, recipients: 0 });

  // Respect blocks: drop recipients who blocked the sender.
  let recipientIds = ids.slice(0, 1000);
  try {
    const { data: blocks } = await admin
      .from("blocked_users")
      .select("user_id")
      .eq("blocked_id", user.id)
      .in("user_id", recipientIds);
    if (blocks?.length) {
      const blocked = new Set(blocks.map((b: any) => String(b.user_id)));
      recipientIds = recipientIds.filter((id) => !blocked.has(id));
    }
  } catch (_e) { /* blocked_users missing: continue without block filter */ }
  if (!recipientIds.length) return json({ ok: true, sent: 0, recipients: 0 });

  const { data: subs } = await admin
    .from("push_subscriptions")
    .select("user_id, endpoint, p256dh, auth")
    .in("user_id", recipientIds)
    .limit(2000);
  if (!subs?.length) return json({ ok: true, sent: 0, recipients: recipientIds.length });

  // Dedupe: insert ledger rows first; only newly-inserted rows get a push,
  // so a retried notify call can never double-notify a device.
  const ledger = subs.map((s: any) => ({
    message_id: messageId,
    recipient_id: s.user_id,
    endpoint: s.endpoint,
  }));
  const { data: inserted, error: ledgerError } = await admin
    .from("push_deliveries")
    .upsert(ledger, {
      onConflict: "message_id,recipient_id,endpoint",
      ignoreDuplicates: true,
    })
    .select("recipient_id, endpoint");
  if (ledgerError) return json({ error: ledgerError.message }, 500);
  const fresh = new Set(
    (inserted ?? []).map((r: any) => `${r.recipient_id}|${r.endpoint}`),
  );
  const targets = subs.filter((s: any) => fresh.has(`${s.user_id}|${s.endpoint}`));
  if (!targets.length) {
    return json({ ok: true, sent: 0, deduped: true, recipients: recipientIds.length });
  }

  const keys = await ensureVapidKeys();
  webpush.setVapidDetails("https://futes-yard.github.io/", keys.publicKey, keys.privateKey);

  const label = contextLabel ? `${senderName} (${contextLabel})` : senderName;
  const payload = JSON.stringify({
    title: "FUTES Yard",
    body: truncate(`💬 ${label}: ${previewText(msg)}`, 90),
    tag: truncate(`fy-${msg.kind}-${String(msg.thread_key ?? "")}`, 64),
    url: view === "groups" ? "./#groups" : "./#chats",
    view,
    badgeIncrement: 1,
  });

  let sent = 0;
  let removed = 0;
  const urgency = msg.kind === "dm" ? "high" : "normal";
  for (let i = 0; i < targets.length; i += 20) {
    const chunk = targets.slice(i, i + 20);
    const results = await Promise.allSettled(
      chunk.map((s: any) =>
        webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
          { TTL: 86400, urgency },
        )
      ),
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      const s = chunk[j];
      if (r.status === "fulfilled") { sent++; continue; }
      const status = (r.reason as any)?.statusCode;
      if (status === 404 || status === 410) {
        // Subscription expired/unsubscribed on the device: clean it up.
        await admin.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        removed++;
      } else {
        // Transient failure: release the dedupe row so a retry can resend.
        await admin
          .from("push_deliveries")
          .delete()
          .eq("message_id", messageId)
          .eq("recipient_id", s.user_id)
          .eq("endpoint", s.endpoint);
      }
    }
  }

  return json({ ok: true, sent, removed, recipients: recipientIds.length });
}

/* ---------------- Entry --------------------------------------------------- */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
      return json({ error: "Function env not configured" }, 500);
    }
    const url = new URL(req.url);
    let body: any = {};
    if (req.method === "POST") {
      try { body = await req.json(); } catch (_e) { body = {}; }
    }
    const action = String(body?.action ?? url.searchParams.get("action") ?? "");
    if (action === "public-key") {
      const keys = await ensureVapidKeys();
      return json({ publicKey: keys.publicKey });
    }
    if (action === "subscribe") return await handleSubscribe(req, body);
    if (action === "unsubscribe") return await handleUnsubscribe(req, body);
    if (action === "notify") return await handleNotify(req, body);
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
