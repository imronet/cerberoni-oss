import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ingestSentinelDevice } from "../lib/treasury/sentinel/device-ingest.ts";
import { parseSentinelPush } from "../lib/treasury/sentinel/push-parsers.ts";

const token = "cerb_sent_" + "1a".repeat(16);
const occurred_at = "2026-11-30T02:15:00Z";
const wallet = { source: "ios_wallet", merchant: "Café Aurora", amount: "18000.25", currency: "COP",
  card_name: "Tarjeta *1234", occurred_at, external_event_id: "example-wallet-event" };

function request(payload, authorization = "Bearer " + token) {
  return new Request("https://example.invalid/api/treasury/sentinel/device-ingest", {
    method: "POST",
    headers: { Authorization: authorization },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

test("device ingest requires a bearer token and reports invalid/revoked credentials and rate limits", async () => {
  assert.equal((await ingestSentinelDevice(request(wallet, "Bearer wrong"), () => assert.fail())).status, 401);
  const rejected = await ingestSentinelDevice(request(wallet), async (hash) => {
    assert.equal(hash, createHash("sha256").update(token).digest("hex"));
    return "unauthorized";
  });
  assert.equal(rejected.status, 401);
  assert.deepEqual(await rejected.json(), { error: "unauthorized" });
  assert.equal((await ingestSentinelDevice(request(wallet), async () => "rate_limited")).status, 429);
  assert.equal((await ingestSentinelDevice(request(wallet), async () => { throw new Error("secret"); })).status, 503);
});

test("Wallet validates and normalizes money, account hint, timestamp and event retries", async () => {
  let eventHash;
  for (const payload of [wallet, { ...wallet, merchant: "Café Aurora S.A." }]) {
    const response = await ingestSentinelDevice(request(payload), async (_, alert) => {
      assert.equal(alert.amount_minor, 1800025);
      assert.equal(alert.account_hint_last4, "1234");
      assert.equal(alert.wallet_card_name, wallet.card_name);
      assert.equal(alert.booking_date, "2026-11-29");
      assert.equal(alert.source_kind, "ios_wallet");
      assert.equal(alert.merchant_or_desc, payload.merchant);
      assert.equal(alert.raw_summary_sanitized, "");
      assert.match(alert.source_event_hash, /^[\da-f]{64}$/);
      assert.equal(alert.source_event_hash, eventHash ?? alert.source_event_hash);
      eventHash = alert.source_event_hash;
      assert.equal(Object.hasOwn(alert, "external_event_id"), false);
      return "accepted";
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), { accepted: true });
  }

  for (const invalid of [
    { amount: "18.001" }, { amount: 0 }, { amount: Number.MAX_SAFE_INTEGER },
    { currency: "GBP" }, { card_name: "" }, { merchant: "" },
    { occurred_at: "2026-02-30T08:00:00Z" }, { occurred_at: "2026-11-30T08:00:00" },
    { external_event_id: "" }, { source: "email_worker" },
  ]) {
    const response = await ingestSentinelDevice(request({ ...wallet, ...invalid }), async (_, alert) => {
      assert.equal(alert, null);
      return "no_payload";
    });
    assert.equal(response.status, 400);
  }
  assert.equal((await ingestSentinelDevice(request("x".repeat(33_000)), async (_, alert) => {
    assert.equal(alert, null);
    return "no_payload";
  })).status, 400);
});

test("push ingest drops authentication messages after checking credentials", async () => {
  const push = { source: "ios_push", app_name: "Bancolombia", title: "Tu código de verificación",
    body: "Clave temporal: 123456", occurred_at };
  const response = await ingestSentinelDevice(request(push), async (_, alert) => {
    assert.equal(alert, null);
    return "no_payload";
  });
  assert.deepEqual(await response.json(), { accepted: false, reason: "filtered_otp" });
  assert.equal((await ingestSentinelDevice(request(push), async () => "unauthorized")).status, 401);

  const disclaimer = "Por tu seguridad, desde Bancolombia nunca te solicitaremos tus datos personales, como usuario y clave; ni tus datos bancarios, como números de tarjetas de crédito, códigos de seguridad y plazos.";
  const purchase = { ...push, title: "Compra aprobada", body: "Compraste en Café Aurora por $18.000. " + disclaimer };
  assert.equal((await ingestSentinelDevice(request(purchase), async (_, alert) => {
    assert.equal(alert.parse_status, "parsed");
    assert.equal(alert.merchant_or_desc, "Café Aurora");
    return "accepted";
  })).status, 200);
});

test("push parsers extract Colombian bank and wallet movements with safe partial fallback", () => {
  const examples = [
    ["Bancolombia", "Compra aprobada", "Compraste en Café Aurora por $18.000 con tarjeta *1234", "Bancolombia", "debit", "COP", 1800000],
    ["Nu Colombia", "Compra aprobada", "Compra por $23.500,50 en Pan del Valle", "Nu", "debit", "COP", 2350050],
    ["Lulo Bank", "Transferencia recibida", "Recibiste $9.000 de Ana Pérez", "Lulo Bank", "credit", "COP", 900000],
    ["Nequi", "Te llegó plata", "Te llegaron $25.000 a tu cuenta", "Nequi", "credit", "COP", 2500000],
    ["GuamaCard", "Compra aprobada", "Compraste en Café Sol por $17.500", "GuamaCard", "debit", "COP", 1750000],
    ["Banco de Bogotá", "Notificación", "Compra por $15.000 en Mercado Verde", "Banco de Bogotá", "debit", "COP", 1500000],
    ["Global66", "Compra realizada", "Compra por USD 18,25 en Café Sol", "Global66", "debit", "USD", 1825],
    ["dale!", "Pago recibido", "Recibiste $21.000 de Juan Pérez", "dale!", "credit", "COP", 2100000],
    ["RappiCard", "Compra aprobada", "Compra por $42.000 en Restaurante Sur con tarjeta terminada en 4004", "RappiCard", "debit", "COP", 4200000],
    ["RappiPay", "Transferencia recibida", "Recibiste $55.000 de Sofía Gómez", "RappiPay", "credit", "COP", 5500000],
    ["Ualá", "Compra aprobada", "Pagaste $38.400. en Panadería Norte", "Ualá", "debit", "COP", 3840000],
  ];
  for (const [app_name, title, body, institution_hint, direction, currency, amount_minor] of examples) {
    const alert = parseSentinelPush({ app_name, title, body, occurred_at });
    assert.deepEqual({ institution_hint: alert.institution_hint, direction: alert.direction,
      currency: alert.currency, amount_minor: alert.amount_minor, status: alert.parse_status },
    { institution_hint, direction, currency, amount_minor, status: "parsed" }, app_name);
    assert.equal(alert.booking_date, "2026-11-29");
  }
  assert.equal(parseSentinelPush({ app_name: "Nu", title: "Compra aprobada", body: "Sin importe", occurred_at }).parse_status, "needs_review");
  assert.equal(parseSentinelPush({ app_name: "Unknown", title: "Payment received", body: "USD 20", occurred_at }).parse_status, "needs_review");
  assert.equal(parseSentinelPush({ app_name: "Global66", title: "Compra aprobada", body: "$20", occurred_at }).parse_status, "needs_review");
});

test("ios_sms supports Shortcuts SMS payloads, short-code senders, BdB currency-less SMS, and early drop filters", async () => {
  const bdbSms = {
    source: "ios_sms",
    sender: "85432",
    body: "Banco de Bogota: tu compra por 18,900 fue aprobada en FARMATODO el 30/11/2re-b",
    occurred_at,
  };
  const ok = await ingestSentinelDevice(request(bdbSms), async (_, alert) => {
    assert.equal(alert.source_kind, "ios_sms");
    assert.equal(alert.institution_hint, "Banco de Bogotá");
    assert.equal(alert.amount_minor, 1890000);
    assert.equal(alert.currency, "COP");
    assert.equal(alert.booking_date, "2026-11-29");
    assert.equal(alert.merchant_or_desc, "FARMATODO");
    assert.equal(alert.parse_status, "parsed");
    return "accepted";
  });
  assert.equal(ok.status, 200);

  // Declined and non-transactional alerts are cleanly dropped on both ios_sms and ios_push.
  for (const [payload, reason] of [
    [{ source: "ios_sms", sender: "85432", body: "Bancolombia: Compra RECHAZADA por $45.000", occurred_at }, "dropped_declined"],
    [{ source: "ios_push", app_name: "Nu", title: "Compra rechazada", body: "Faltan fondos en tu cuenta", occurred_at }, "dropped_declined"],
    [{ source: "ios_sms", sender: "Nu", body: "Tu tarjeta virtual esta lista para usar", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Nu", title: "CDT Nu", body: "Estás dejando rendimiento en la mesa abriendo un CDT", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Rappi", title: "Order is active", body: "We're preparing your order", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Rappi", title: "On our way!", body: "Your courier is heading to you", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Rappi", title: "Rappi", body: "Tu Rappi ya casi llega", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Rappi", title: "Rappi", body: "Te enviaron una imagen", occurred_at }, "dropped_non_transactional"],
    [{ source: "ios_push", app_name: "Rappi", title: "Order delivered", body: "Thanks for ordering with Rappi", occurred_at }, "dropped_non_transactional"],
  ]) {
    const response = await ingestSentinelDevice(request(payload), async (_, alert) => {
      assert.equal(alert, null);
      return "no_payload";
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: false, reason });
  }
});

test("English push notifications, Nu currency-less inflow push, and Bre-B SMS extract exact direction, amount, and merchant", async () => {
  const uberPush = parseSentinelPush({
    app_name: "Rappi",
    title: "RappiCard",
    body: "You've paid $13.911 in Uber Trip",
    occurred_at,
  });
  assert.equal(uberPush.institution_hint, "RappiCard");
  assert.equal(uberPush.direction, "debit");
  assert.equal(uberPush.amount_minor, 1391100);
  assert.equal(uberPush.currency, "COP");
  assert.equal(uberPush.merchant_or_desc, "Uber Trip");
  assert.equal(uberPush.parse_status, "parsed");

  const bareRappiPush = parseSentinelPush({
    app_name: "Rappi",
    title: "Payment approved",
    body: "You've paid $13.911 in Uber Trip",
    occurred_at,
  });
  assert.equal(bareRappiPush.institution_hint, "RappiPay");
  assert.equal(bareRappiPush.direction, "debit");
  assert.equal(bareRappiPush.amount_minor, 1391100);
  assert.equal(bareRappiPush.currency, "COP");
  assert.equal(bareRappiPush.merchant_or_desc, "Uber Trip");
  assert.equal(bareRappiPush.parse_status, "parsed");

  const nuPush = parseSentinelPush({
    app_name: "Nu",
    title: "Recibiste 8.000,00 en tu cuenta",
    body: "Te llegó dinero de ANGEL SAMUEL VEGA GELVEZ con tu llave",
    occurred_at,
  });
  assert.equal(nuPush.institution_hint, "Nu");
  assert.equal(nuPush.direction, "credit");
  assert.equal(nuPush.amount_minor, 800000);
  assert.equal(nuPush.currency, "COP");
  assert.equal(nuPush.merchant_or_desc, "ANGEL SAMUEL VEGA GELVEZ");
  assert.equal(nuPush.parse_status, "parsed");

  const brebSms = {
    source: "ios_sms",
    sender: "890000",
    body: "Bancolombia: transferiste $26.000,00 a la Llave (oculta) desde tu cuenta *1001 a ANA LOPEZ el 02/12/26",
    occurred_at,
  };
  const brebRes = await ingestSentinelDevice(request(brebSms), async (_, alert) => {
    assert.equal(alert.source_kind, "ios_sms");
    assert.equal(alert.institution_hint, "Bancolombia");
    assert.equal(alert.direction, "debit");
    assert.equal(alert.amount_minor, 2600000);
    assert.equal(alert.currency, "COP");
    assert.equal(alert.account_hint_last4, "1001");
    assert.equal(alert.merchant_or_desc, "ANA LOPEZ");
    assert.equal(alert.parse_status, "parsed");
    return "accepted";
  });
  assert.equal(brebRes.status, 200);
});
