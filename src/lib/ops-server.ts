import { createServerFn } from "@tanstack/react-start";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";

const AuthZ = z.string().min(1).max(128);
import { z } from "zod";
import { itemsCost } from "./wholesale";
import { expectedMoyasarAmountHalalas, isVerifiedMoyasarPayment } from "./moyasar-payment";
import { calculateOrderPricing } from "./order-pricing";
import { courierRate } from "./shipping";
import {
  botToken,
  ensureWebhook,
  sendTelegram,
  setSetting,
  storedChatId,
  telegram,
} from "./telegram";

export type OpsStatus =
  | "new"
  | "confirmed"
  | "sourcing"
  | "packed"
  | "shipped"
  | "delivered"
  | "cancelled";

export type OpsItem = { slug: string; sizeId: string; qty: number };

export type OpsOrder = {
  id: string;
  city: string;
  items: OpsItem[];
  giftWrap: boolean;
  promoOn: boolean;
  total: number;
  cost: number;
  shippingCost: number;
  status: OpsStatus;
  carrier: string;
  tracking: string;
  telegramSent: boolean;
  paid: boolean;
  paymentRef: string;
  createdAt: string;
};

export type OpsStock = {
  sku: string;
  slug: string;
  sizeId: string;
  onHand: number;
  reorderAt: number;
};

const ItemZ = z.object({
  slug: z.string().min(1).max(40),
  sizeId: z.string().min(1).max(20),
  qty: z.number().int().min(1).max(20),
});

const OrderIdZ = z.string().regex(/^LY-(?:\d{4}|[A-F0-9]{32})$/);

const IngestZ = z.object({
  id: OrderIdZ,
  city: z.string().max(40).default(""),
  items: z.array(ItemZ).min(1).max(20),
  giftWrap: z.boolean().default(false),
  promoCode: z.string().max(32).default(""),
  total: z.number().int().min(0).max(200000),
});

const UpdateZ = z.object({
  auth: AuthZ,
  id: OrderIdZ,
  status: z
    .enum(["new", "confirmed", "sourcing", "packed", "shipped", "delivered", "cancelled"])
    .optional(),
  carrier: z.string().max(20).optional(),
  tracking: z.string().max(48).optional(),
  telegramSent: z.boolean().optional(),
  paid: z.boolean().optional(),
  paymentRef: z.string().max(80).optional(),
});

const RestockZ = z.object({
  auth: AuthZ,
  lines: z
    .array(
      z.object({
        slug: z.string().min(1).max(40),
        sizeId: z.string().min(1).max(20),
        qty: z.number().int().min(1).max(500),
      }),
    )
    .min(1)
    .max(20),
});

const TelegramZ = z.object({
  auth: AuthZ,
  text: z.string().min(1).max(3900),
});

const TokenZ = z.object({
  auth: AuthZ,
  token: z.string().max(120).optional(),
});

/**
 * Admin gate for the /ops and /setup surfaces. Every admin-only server
 * function calls this with the caller-supplied code; the expected code lives
 * in OPS_PASSCODE (env var or .grok/secrets.json). When unset, admin access is
 * denied outright (secure default).
 */
function assertOpsAccess(auth: unknown): void {
  const expected = secret("OPS_PASSCODE");
  const given = typeof auth === "string" ? auth : "";
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (!expected) throw new Error("ops_passcode_not_configured");
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("ops_access_denied");
}

const SECRETS_PATH = join(process.cwd(), ".grok/secrets.json");

/**
 * Profit ping: notify the owner's ops agent when an order is paid, so a
 * WhatsApp profit alert goes out immediately. Fire-and-forget, never blocks
 * checkout. Disabled unless PROFIT_WEBHOOK_URL is configured.
 */
async function notifyProfitPing(orderId: string, amountHalalas: number) {
  const url = secret("PROFIT_WEBHOOK_URL");
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orderId,
        amount: Math.round(amountHalalas / 100),
        store: "layali",
        product: "",
        currency: "SAR",
        key: secret("PROFIT_WEBHOOK_KEY") || undefined,
      }),
    });
  } catch {
    /* profit ping must never break the payment flow */
  }
}

function readSecrets(): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(SECRETS_PATH, "utf8")) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim() && !k.startsWith("VITE_")) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function persistSecret(key: string, value: string) {
  const trimmed = value.trim();
  if (!trimmed) return;
  try {
    const next = { ...readSecrets(), [key]: trimmed };
    writeFileSync(SECRETS_PATH, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    /* Vercel filesystem is read-only — Neon ops_settings is the durable store. */
  }
}

function secret(key: string) {
  const v = typeof process !== "undefined" ? process.env[key]?.trim() : "";
  if (v) return v;
  return readSecrets()[key] ?? "";
}

function resolveToken(passed?: string) {
  return botToken(passed);
}

type TgChat = { id?: number; title?: string; first_name?: string; username?: string };
type TgUpdate = {
  message?: { chat?: TgChat };
  edited_message?: { chat?: TgChat };
  my_chat_member?: { chat?: TgChat };
  channel_post?: { chat?: TgChat };
};

function chatFromUpdates(result: unknown): { chatId: string; name: string } | null {
  const updates = Array.isArray(result) ? (result as TgUpdate[]) : [];
  for (let i = updates.length - 1; i >= 0; i -= 1) {
    const chat =
      updates[i]?.message?.chat ||
      updates[i]?.edited_message?.chat ||
      updates[i]?.my_chat_member?.chat ||
      updates[i]?.channel_post?.chat;
    if (chat?.id != null) {
      return { chatId: String(chat.id), name: chat.title || chat.first_name || chat.username || "" };
    }
  }
  return null;
}

type OrderRow = {
  id: string;
  city: string;
  items: string;
  gift_wrap: boolean;
  promo_on: boolean;
  total: number;
  cost: number;
  shipping_cost: number;
  status: string;
  carrier: string;
  tracking: string;
  telegram_sent: boolean;
  paid: boolean;
  payment_ref: string;
  created_at: string;
};

function mapOrder(row: OrderRow): OpsOrder {
  let items: OpsItem[] = [];
  try {
    const parsed = JSON.parse(row.items) as OpsItem[];
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    items = [];
  }
  return {
    id: row.id,
    city: row.city,
    items,
    giftWrap: Boolean(row.gift_wrap),
    promoOn: Boolean(row.promo_on),
    total: Number(row.total) || 0,
    cost: Number(row.cost) || 0,
    shippingCost: Number(row.shipping_cost) || 0,
    status: row.status as OpsStatus,
    carrier: row.carrier,
    tracking: row.tracking,
    telegramSent: Boolean(row.telegram_sent),
    paid: Boolean(row.paid),
    paymentRef: row.payment_ref ?? "",
    createdAt: row.created_at,
  };
}

export const getRails = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ auth: AuthZ }).parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
  const token = secret("TELEGRAM_BOT_TOKEN");
  let botUsername = "";
  let webhook = "";
  if (token) {
    try {
      const me = await telegram(token, "getMe");
      const result = me.json.result as { username?: string } | undefined;
      botUsername = result?.username ?? "";
      const hook = await telegram(token, "getWebhookInfo");
      webhook = ((hook.json.result as { url?: string } | undefined)?.url ?? "") as string;
    } catch {
      botUsername = "";
    }
  }
  const { dbSource, getSql } = await import("@/lib/db");
  let madaPk = "";
  try {
    const sql = await getSql();
    const pkRow = await sql<{ v: string }>`select v from ops_settings where k = ${"moyasar_pk"}`;
    madaPk = pkRow[0]?.v ?? "";
  } catch {
    madaPk = "";
  }
  const chat = await storedChatId();
  return {
    telegramEnv: Boolean(token),
    telegramChatEnv: Boolean(chat),
    botUsername,
    webhook,
    durable: dbSource === "neon",
    madaPk,
    madaSecret: Boolean(secret("MOYASAR_SECRET_KEY")),
  };
});

export const reconnectRails = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ auth: AuthZ }).parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const token = secret("TELEGRAM_BOT_TOKEN");
    if (!token) return { ok: false as const, reason: "missing_token", url: "" };
    return ensureWebhook(token);
  });

export const listOrders = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ auth: AuthZ }).parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<OrderRow>`
    select id, city, items, gift_wrap, promo_on, total, cost, shipping_cost,
           status, carrier, tracking, telegram_sent, paid, payment_ref, created_at::text as created_at
    from ops_orders
    order by created_at desc
    limit 80
  `;
  return rows.map(mapOrder);
});

export const listStock = createServerFn({ method: "GET" })
  .validator((data: unknown) => z.object({ auth: AuthZ }).parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<{
    sku: string;
    slug: string;
    size_id: string;
    on_hand: number;
    reorder_at: number;
  }>`select sku, slug, size_id, on_hand, reorder_at from ops_stock order by slug, size_id`;
  return rows.map(
    (r): OpsStock => ({
      sku: r.sku,
      slug: r.slug,
      sizeId: r.size_id,
      onHand: Number(r.on_hand) || 0,
      reorderAt: Number(r.reorder_at) || 0,
    }),
  );
});

export const ingestOrder = createServerFn({ method: "POST" })
  .validator((data: unknown) => IngestZ.parse(data))
  .handler(async ({ data }) => {
    const pricing = calculateOrderPricing(data.items, data.giftWrap, data.promoCode);
    if (!pricing) return { ok: false as const, reason: "invalid_items" };
    if (data.total !== pricing.total) {
      return { ok: false as const, reason: "amount_mismatch", expectedTotal: pricing.total };
    }

    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      with expired as materialized (
        update ops_orders
        set status = 'cancelled'
        where paid = false
          and status = 'new'
          and created_at < now() - interval '24 hours'
        returning items
      ),
      requested as materialized (
        select
          (line->>'slug') || ':' || (line->>'sizeId') as sku,
          sum((line->>'qty')::int)::int as qty
        from expired,
          lateral jsonb_array_elements(expired.items::jsonb) as lines(line)
        group by 1
      )
      update ops_stock s
      set on_hand = s.on_hand + r.qty
      from requested r
      where s.sku = r.sku
    `;
    const cost = itemsCost(data.items, data.giftWrap);
    const stockBySku = new Map<string, number>();
    for (const item of data.items) {
      const sku = `${item.slug}:${item.sizeId}`;
      stockBySku.set(sku, (stockBySku.get(sku) ?? 0) + item.qty);
    }
    const requested = [...stockBySku.entries()].map(([sku, qty]) => ({ sku, qty }));
    const requestedJson = JSON.stringify(requested);
    const inserted = await sql<{ id: string }>`
      with order_lock as materialized (
        select
          pg_advisory_xact_lock(hashtext('layali-order-inbox-limit')::bigint),
          pg_advisory_xact_lock(hashtext(${data.id})::bigint)
      ),
      requested as materialized (
        select sku, qty
        from jsonb_to_recordset(${requestedJson}::jsonb) as x(sku text, qty integer)
      ),
      locked as materialized (
        select s.sku, s.on_hand, r.qty
        from ops_stock s
        join requested r on r.sku = s.sku
        cross join order_lock
        for update of s
      ),
      availability as materialized (
        select
          (select count(*) from requested) = (select count(*) from locked)
          and not exists (select 1 from locked where on_hand < qty)
          and (select count(*) from ops_orders) < 200
          and not exists (select 1 from ops_orders where id = ${data.id}) as ok
      ),
      updated_stock as (
        update ops_stock s
        set on_hand = s.on_hand - l.qty
        from locked l, availability a
        where a.ok and s.sku = l.sku
        returning s.sku
      ),
      inserted as (
        insert into ops_orders (id, city, items, gift_wrap, promo_on, total, cost, status)
        select
          ${data.id},
          ${data.city},
          ${JSON.stringify(data.items)},
          ${data.giftWrap},
          ${pricing.promoOn},
          ${pricing.total},
          ${cost},
          'new'
        where (select ok from availability)
          and (select count(*) from updated_stock) = (select count(*) from requested)
        on conflict (id) do nothing
        returning id
      )
      select id from inserted
    `;
    if (!inserted.length) {
      const duplicate = await sql<{ id: string }>`select id from ops_orders where id = ${data.id} limit 1`;
      if (duplicate.length) return { ok: true as const, id: data.id, duplicate: true };
      const count = await sql<{ count: number }>`select count(*)::int as count from ops_orders`;
      if ((Number(count[0]?.count) || 0) >= 200) return { ok: false as const, reason: "inbox_full" };
      return { ok: false as const, reason: "out_of_stock" };
    }

    const token = resolveToken();
    const chatId = await storedChatId();
    if (token && chatId) {
      const orderLines = data.items.map((item) => `${item.slug} ${item.sizeId}×${item.qty}`).join(", ");
      const sent = await sendTelegram(
        token,
        chatId,
        `حجز جديد ${data.id}\\n${data.city}\\n${orderLines}\\n${pricing.total} ر.س`,
      );
      if (sent.ok) {
        await sql`update ops_orders set telegram_sent = true where id = ${data.id}`;
      }
    }
    return { ok: true as const, id: data.id, duplicate: false };
  });

export const updateOrder = createServerFn({ method: "POST" })
  .validator((data: unknown) => UpdateZ.parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    await sql`
      with expired as materialized (
        update ops_orders
        set status = 'cancelled'
        where paid = false
          and status = 'new'
          and created_at < now() - interval '24 hours'
        returning items
      ),
      requested as materialized (
        select
          (line->>'slug') || ':' || (line->>'sizeId') as sku,
          sum((line->>'qty')::int)::int as qty
        from expired,
          lateral jsonb_array_elements(expired.items::jsonb) as lines(line)
        group by 1
      )
      update ops_stock s
      set on_hand = s.on_hand + r.qty
      from requested r
      where s.sku = r.sku
    `;
    const rows = await sql<OrderRow>`
      select id, city, items, gift_wrap, promo_on, total, cost, shipping_cost,
             status, carrier, tracking, telegram_sent, paid, payment_ref, created_at::text as created_at
      from ops_orders where id = ${data.id}
    `;
    const current = rows[0];
    if (!current) return { ok: false as const, reason: "missing" };

    const status = data.status ?? current.status;
    const carrier = data.carrier ?? current.carrier;
    const tracking = data.tracking ?? current.tracking;
    const telegramSent = data.telegramSent ?? current.telegram_sent;
    const paid = data.paid ?? current.paid;
    const paymentRef = data.paymentRef ?? current.payment_ref ?? "";
    const shippingCost =
      status === "shipped" && carrier
        ? courierRate(carrier, current.city)
        : Number(current.shipping_cost) || 0;

    const updated = await sql<{ id: string; restocked: number }>`
      with order_lock as materialized (
        select pg_advisory_xact_lock(hashtext(${data.id})::bigint)
      ),
      current_order as materialized (
        select status, paid, items
        from ops_orders, order_lock
        where id = ${data.id}
        for update
      ),
      requested as materialized (
        select
          (line->>'slug') || ':' || (line->>'sizeId') as sku,
          sum((line->>'qty')::int)::int as qty
        from current_order,
          lateral jsonb_array_elements(current_order.items::jsonb) as lines(line)
        group by 1
      ),
      changed as (
        update ops_orders
        set
          status = ${status},
          carrier = ${carrier},
          tracking = ${tracking},
          telegram_sent = ${telegramSent},
          paid = ${paid},
          payment_ref = ${paymentRef},
          shipping_cost = ${shippingCost}
        where id = ${data.id}
          and exists (select 1 from current_order)
        returning id
      ),
      restored as (
        update ops_stock s
        set on_hand = s.on_hand + r.qty
        from requested r, current_order co, changed ch
        where ${status} = 'cancelled'
          and co.status not in ('cancelled', 'shipped', 'delivered')
          and co.paid = false
          and ${paid} = false
          and s.sku = r.sku
        returning s.sku
      )
      select id, (select count(*)::int from restored) as restocked from changed
    `;
    if (!updated.length) return { ok: false as const, reason: "missing" };
    const justPaid = paid && !current.paid;
    if (justPaid) {
      void notifyProfitPing(data.id, (Number(current.total) || 0) * 100);
    }
    return { ok: true as const, restocked: (updated[0].restocked ?? 0) > 0 };
  });

export const restockItems = createServerFn({ method: "POST" })
  .validator((data: unknown) => RestockZ.parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    for (const line of data.lines) {
      const sku = `${line.slug}:${line.sizeId}`;
      await sql`
        update ops_stock
        set on_hand = on_hand + ${line.qty}
        where sku = ${sku}
      `;
    }
    return { ok: true as const };
  });

export const notifyTelegram = createServerFn({ method: "POST" })
  .validator((data: unknown) => TelegramZ.parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const token = resolveToken();
    const chatId = await storedChatId();
    if (!token) return { ok: false as const, reason: "missing_token" };
    if (!chatId) return { ok: false as const, reason: "missing_chat" };
    try {
      return await sendTelegram(token, chatId, data.text);
    } catch {
      return { ok: false as const, reason: "network" };
    }
  });

export const verifyTelegram = createServerFn({ method: "POST" })
  .validator((data: unknown) => TokenZ.parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const token = resolveToken(data.token);
    if (!token) return { ok: false as const, reason: "missing_token", username: "" };
    try {
      const { json } = await telegram(token, "getMe");
      const result = json.result as { username?: string; first_name?: string } | undefined;
      if (!json.ok || !result) {
        return { ok: false as const, reason: json.description ?? "bad_token", username: "" };
      }
      return {
        ok: true as const,
        reason: "ok",
        username: result.username ?? result.first_name ?? "",
      };
    } catch {
      return { ok: false as const, reason: "network", username: "" };
    }
  });

export const discoverTelegramChat = createServerFn({ method: "POST" })
  .validator((data: unknown) => TokenZ.parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const token = resolveToken(data.token);
    if (!token) return { ok: false as const, reason: "missing_token", chatId: "", name: "" };
    try {
      await ensureWebhook(token);
      const stored = await storedChatId();
      if (stored) {
        persistSecret("TELEGRAM_CHAT_ID", stored);
        return { ok: true as const, reason: "ok", chatId: stored, name: "" };
      }
      const { json } = await telegram(token, "getUpdates", { offset: -40, timeout: 0 });
      if (!json.ok) {
        const reason = (json.description as string | undefined) ?? "bad_token";
        if (reason.toLowerCase().includes("webhook")) {
          return { ok: false as const, reason: "awaiting_start", chatId: "", name: "" };
        }
        return { ok: false as const, reason, chatId: "", name: "" };
      }
      const found = chatFromUpdates(json.result);
      if (found) {
        persistSecret("TELEGRAM_CHAT_ID", found.chatId);
        await setSetting("telegram_chat_id", found.chatId);
        return { ok: true as const, reason: "ok", chatId: found.chatId, name: found.name };
      }
      return { ok: false as const, reason: "no_messages", chatId: "", name: "" };
    } catch {
      return { ok: false as const, reason: "network", chatId: "", name: "" };
    }
  });

const MoyasarPkZ = z
  .string()
  .max(120)
  .regex(/^pk_(test|live)_[A-Za-z0-9]+$/);

export const getMadaKey = createServerFn({ method: "GET" }).handler(async () => {
  const secretConfigured = Boolean(secret("MOYASAR_SECRET_KEY"));
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<{ v: string }>`select v from ops_settings where k = ${"moyasar_pk"}`;
  const pk = rows[0]?.v ?? "";
  const publishableKeyValid = MoyasarPkZ.safeParse(pk).success;
  return {
    pk: publishableKeyValid ? pk : "",
    enabled: secretConfigured && publishableKeyValid,
    reason: !secretConfigured ? "verification_not_configured" : !publishableKeyValid ? "publishable_key_missing" : "",
  };
});

export const saveMadaKey = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ auth: AuthZ, pk: z.string().max(120) }).parse(data))
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const pk = data.pk.trim();
    if (pk && !MoyasarPkZ.safeParse(pk).success) {
      return { ok: false as const, reason: "bad_key" };
    }
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    if (!pk) {
      await sql`delete from ops_settings where k = ${"moyasar_pk"}`;
      return { ok: true as const };
    }
    await sql`
      insert into ops_settings (k, v) values (${"moyasar_pk"}, ${pk})
      on conflict (k) do update set v = excluded.v
    `;
    return { ok: true as const };
  });

export const confirmMadaPayment = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        orderId: OrderIdZ,
        paymentId: z.string().min(8).max(80),
        amount: z.number().int().min(100).max(20_000_000),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rows = await sql<{ id: string; total: number; paid: boolean; payment_ref: string }>`
      select id, total, paid, payment_ref from ops_orders where id = ${data.orderId}
    `;
    const order = rows[0];
    if (!order) return { ok: false as const, reason: "missing" };

    const expectedAmount = expectedMoyasarAmountHalalas(order.total);
    if (expectedAmount === null) return { ok: false as const, reason: "bad_order_total" };
    if (data.amount !== expectedAmount) return { ok: false as const, reason: "amount_mismatch" };

    const secretKey = secret("MOYASAR_SECRET_KEY");
    if (!secretKey) {
      return { ok: false as const, reason: "payment_verification_not_configured" };
    }

    let response: Response;
    try {
      response = await fetch(
        `https://api.moyasar.com/v1/payments/${encodeURIComponent(data.paymentId)}`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
          },
          cache: "no-store",
          signal: AbortSignal.timeout(15000),
        },
      );
    } catch {
      return { ok: false as const, reason: "network" };
    }
    if (!response.ok) return { ok: false as const, reason: "payment_lookup_failed" };

    let payment: unknown;
    try {
      payment = await response.json();
    } catch {
      return { ok: false as const, reason: "invalid_payment_response" };
    }
    if (!isVerifiedMoyasarPayment(payment, data.paymentId, expectedAmount)) {
      return { ok: false as const, reason: "payment_mismatch" };
    }

    // One payment ID may be assigned to only one order. The transaction-scoped
    // advisory lock makes the duplicate check + assignment atomic across requests.
    const updated = await sql<{ id: string }>`
      with payment_lock as materialized (
        select pg_advisory_xact_lock(hashtext(${data.paymentId})::bigint)
      ),
      existing as materialized (
        select id
        from ops_orders, payment_lock
        where payment_ref = ${data.paymentId}
          and id <> ${data.orderId}
        limit 1
      )
      update ops_orders
      set paid = true, payment_ref = ${data.paymentId}
      where id = ${data.orderId}
        and paid = false
        and not exists (select 1 from existing)
      returning id
    `;
    if (updated.length === 1) {
      void notifyProfitPing(data.orderId, expectedAmount);
      return { ok: true as const, verified: true };
    }

    const current = await sql<{ paid: boolean; payment_ref: string }>`
      select paid, payment_ref from ops_orders where id = ${data.orderId}
    `;
    const duplicate = await sql<{ id: string }>`
      select id from ops_orders
      where payment_ref = ${data.paymentId} and id <> ${data.orderId}
      limit 1
    `;
    if (duplicate.length) return { ok: false as const, reason: "payment_already_used" };
    if (current[0]?.paid && current[0]?.payment_ref === data.paymentId) {
      return { ok: true as const, verified: true, alreadyPaid: true };
    }
    if (current[0]?.paid) return { ok: false as const, reason: "already_paid" };
    return { ok: false as const, reason: "payment_not_assigned" };
  });

export const verifyOpsPasscode = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ auth: z.string().min(1).max(128) }).parse(data))
  .handler(async ({ data }) => {
    const expected = secret("OPS_PASSCODE");
    if (!expected) return { ok: false as const, reason: "not_configured" };
    const a = Buffer.from(data.auth, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false as const, reason: "denied" };
    }
    return { ok: true as const };
  });

const RAIL_WHATSAPP = "rail_whatsapp";
const RAIL_STC = "rail_stc";
const RAIL_IBAN = "rail_iban";

function cleanRailPhone(raw: string) {
  return raw.replace(/[^\d]/g, "").slice(0, 16);
}

function cleanRailIban(raw: string) {
  return raw.replace(/\s+/g, "").toUpperCase().slice(0, 34);
}

/**
 * Customer-visible transfer numbers. Public on purpose: a buyer must see
 * where to send the money. Nothing secret is stored under these keys.
 */
export const getCheckoutRails = createServerFn({ method: "GET" }).handler(async () => {
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<{ k: string; v: string }>`
    select k, v from ops_settings
    where k in (${RAIL_WHATSAPP}, ${RAIL_STC}, ${RAIL_IBAN})
  `;
  const map = new Map(rows.map((row) => [row.k, row.v]));
  return {
    whatsapp: map.get(RAIL_WHATSAPP) ?? "",
    stcPay: map.get(RAIL_STC) ?? "",
    iban: map.get(RAIL_IBAN) ?? "",
  };
});

export const saveCheckoutRails = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        auth: AuthZ,
        whatsapp: z.string().max(24).optional().default(""),
        stcPay: z.string().max(24).optional().default(""),
        iban: z.string().max(42).optional().default(""),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    assertOpsAccess(data.auth);
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const rails: Array<[string, string]> = [
      [RAIL_WHATSAPP, cleanRailPhone(data.whatsapp)],
      [RAIL_STC, cleanRailPhone(data.stcPay)],
      [RAIL_IBAN, cleanRailIban(data.iban)],
    ];
    for (const [key, value] of rails) {
      if (!value) {
        await sql`delete from ops_settings where k = ${key}`;
        continue;
      }
      await sql`
        insert into ops_settings (k, v) values (${key}, ${value})
        on conflict (k) do update set v = excluded.v
      `;
    }
    return { ok: true as const };
  });

/** Public, customer-safe aggregate for the campaign page — no order details. */
export const campaignStats = createServerFn({ method: "GET" }).handler(async () => {
  const { getSql } = await import("@/lib/db");
  const sql = await getSql();
  const rows = await sql<{ total: number; paid: boolean }>`
    select total, paid from ops_orders order by created_at desc limit 200
  `;
  let booked = 0;
  let received = 0;
  for (const r of rows) {
    if (r.paid) received += Number(r.total) || 0;
    else booked += Number(r.total) || 0;
  }
  return { count: rows.length, booked, received };
});
