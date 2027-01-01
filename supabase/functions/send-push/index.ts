import { createClient } from "npm:@supabase/supabase-js@2";
import { JWT } from "npm:google-auth-library@9";
import webpush from "npm:web-push@3.6.7";

/* ---------- Konfigurasi ---------- */

const env = (key: string) => Deno.env.get(key) ?? "";

webpush.setVapidDetails(
  env("VAPID_SUBJECT") || "mailto:admin@example.com",
  env("VAPID_PUBLIC_KEY"),
  env("VAPID_PRIVATE_KEY"),
);

const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false },
});

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, x-webhook-secret",
  "access-control-allow-methods": "POST, OPTIONS",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Payload = { title: string; body: string; path: string; tag?: string };
type Result = { sent: number; failed: number; removed: number };

/* ---------- Helper ---------- */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json" },
  });

// Perbandingan secret dengan waktu yang konstan
function same(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getRole(userId: string): Promise<string | null> {
  const { data } = await db.from("profiles").select("role").eq("id", userId).maybeSingle();
  return data?.role ?? null;
}

// Tujuan saat notifikasi diketuk, relatif terhadap folder web/
function pathFor(role: string | null, data: Record<string, unknown> | null, type?: string | null) {
  const id = String(data?.order_id ?? "");
  const hasOrder = UUID.test(id);

  if (role === "admin") return hasOrder ? `admin/#/pesanan/${id}` : "admin/";
  if (role === "super_admin") return "superadmin/";

  if (role === "customer") {
    if (hasOrder) {
      return type === "invoice_direvisi" ? `toko/#/pesanan/${id}/invoice` : `toko/#/pesanan/${id}`;
    }
    return type === "password_diubah" ? "toko/#/profil" : "toko/#/pesanan";
  }

  return "";
}

/* ---------- Web Push (browser) ---------- */

async function sendWeb(userId: string, payload: Payload): Promise<Result> {
  const result: Result = { sent: 0, failed: 0, removed: 0 };

  const { data: subs, error } = await db
    .from("push_subscriptions")
    .select("id, endpoint, p256dh, auth")
    .eq("user_id", userId);
  if (error) throw error;

  await Promise.all(
    (subs ?? []).map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 60 * 60 * 24, urgency: "high" },
        );
        result.sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) {
          await db.from("push_subscriptions").delete().eq("id", s.id);
          result.removed++;
        } else {
          result.failed++;
          console.error("web push gagal", code, (e as Error).message);
        }
      }
    }),
  );

  return result;
}

/* ---------- FCM (APK Android) ---------- */

async function sendFcm(userId: string, payload: Payload): Promise<Result> {
  const result: Result = { sent: 0, failed: 0, removed: 0 };
  if (!env("FCM_SERVICE_ACCOUNT")) return result;

  const { data: rows, error } = await db.from("fcm_tokens").select("token").eq("user_id", userId);
  if (error) throw error;
  if (!rows?.length) return result;

  const account = JSON.parse(env("FCM_SERVICE_ACCOUNT"));
  const jwt = new JWT({
    email: account.client_email,
    key: account.private_key,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const { access_token } = await jwt.authorize();
  const url = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;

  await Promise.all(
    rows.map(async ({ token }) => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${access_token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token,
              notification: { title: payload.title, body: payload.body },
              data: { path: payload.path },
              android: { priority: "HIGH", ttl: "86400s" },
            },
          }),
        });

        if (res.ok) {
          result.sent++;
          return;
        }

        const detail = await res.text();
        if (detail.includes("UNREGISTERED")) {
          await db.from("fcm_tokens").delete().eq("token", token);
          result.removed++;
        } else {
          result.failed++;
          console.error("fcm gagal", res.status, detail);
        }
      } catch (e) {
        result.failed++;
        console.error("fcm gagal", (e as Error).message);
      }
    }),
  );

  return result;
}

/* ---------- Kirim ke semua perangkat ---------- */

async function sendTo(userId: string, payload: Payload): Promise<Result> {
  const [web, fcm] = await Promise.all([
    sendWeb(userId, payload),
    // Gangguan di FCM tidak boleh menggagalkan web push
    sendFcm(userId, payload).catch((e): Result => {
      console.error("fcm error", (e as Error).message);
      return { sent: 0, failed: 1, removed: 0 };
    }),
  ]);

  return {
    sent: web.sent + fcm.sent,
    failed: web.failed + fcm.failed,
    removed: web.removed + fcm.removed,
  };
}

/* ---------- Handler ---------- */

async function handleWebhook(req: Request, secret: string) {
  if (!same(secret, env("WEBHOOK_SECRET"))) return json({ error: "Tidak diizinkan" }, 401);

  const { type, table, record } = await req.json();
  if (type !== "INSERT" || table !== "notifications" || !UUID.test(record?.user_id ?? "")) {
    return json({ skipped: true });
  }

  const role = await getRole(record.user_id);
  return json(
    await sendTo(record.user_id, {
      title: record.title,
      body: record.body ?? "",
      path: pathFor(role, record.data, record.type),
      tag: record.id,
    }),
  );
}

async function handleTest(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Tidak diizinkan" }, 401);

  const { data: { user } } = await db.auth.getUser(token);
  if (!user) return json({ error: "Sesi tidak valid, login ulang." }, 401);

  const body = await req.json().catch(() => ({}));
  if (!body?.test) return json({ error: "Permintaan tidak dikenal" }, 400);

  const role = await getRole(user.id);
  return json(
    await sendTo(user.id, {
      title: "Notifikasi uji",
      body: "Notifikasi Hijabii berfungsi di perangkat ini.",
      path: role === "customer" ? "toko/" : pathFor(role, null),
      tag: "test",
    }),
  );
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Metode tidak diizinkan" }, 405);

  try {
    const secret = req.headers.get("x-webhook-secret");
    return secret !== null ? await handleWebhook(req, secret) : await handleTest(req);
  } catch (e) {
    console.error(e);
    return json({ error: "Gagal mengirim notifikasi" }, 500);
  }
});