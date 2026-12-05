import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { isOtpAlert, matchDroppedAlert, pruneAlertFooters } from "../lib/treasury/sentinel/anti-otp.ts";
import { detectInternalTransferFromHints, parseSentinelEmail } from "../lib/treasury/sentinel/email-parsers.ts";
import { readBoundedBody } from "../lib/treasury/sentinel/http.ts";
import { readPromotion } from "../lib/treasury/sentinel/promotion.ts";
import { emailEventHash, verifySentinelSignature } from "../lib/treasury/sentinel/webhook-auth.ts";
import { matchOtpRule } from "../workers/treasury-email-sentinel/src/anti-otp.ts";
import { plainAlertText } from "../workers/treasury-email-sentinel/src/alert-text.ts";

const now = 1_795_000_000;
const testKey = "synthetic test secret";
const sign = (stamp, body) => "sha256=" + createHmac("sha256", testKey).update(stamp + "." + body).digest("hex");
const email = (subject, body, extras = {}) => ({ sender: "fixture@example.test", subject, body, ...extras });

test("webhook verifies the exact signed UTF-8 text and enforces the inclusive five-minute window", () => {
  const body = JSON.stringify(email("Alerta", "Compra en Café"));
  for (const difference of [-300, 0, 300]) {
    const stamp = String(now + difference);
    assert.equal(verifySentinelSignature(testKey, stamp, sign(stamp, body), body, now), "ok");
  }
  for (const difference of [-301, 301]) {
    const stamp = String(now + difference);
    assert.equal(verifySentinelSignature(testKey, stamp, sign(stamp, body), body, now), "unauthorized");
  }
  const stamp = String(now);
  assert.equal(verifySentinelSignature(testKey, stamp, sign(stamp, body), body + "\n", now), "unauthorized");
  assert.equal(verifySentinelSignature(testKey, stamp, "sha256=00", body, now), "unauthorized");
  assert.equal(verifySentinelSignature(testKey, "1e9", sign(stamp, body), body, now), "unauthorized");
  assert.equal(verifySentinelSignature(undefined, stamp, sign(stamp, body), body, now), "unconfigured");
});

test("webhook request reader bounds streamed bytes and preserves the signed text", async () => {
  const raw = '{"body":"Café €"}';
  const bytes = new TextEncoder().encode(raw);
  const makeRequest = () => new Request("https://example.test", {
    method: "POST", duplex: "half",
    body: new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    } }),
  });
  assert.equal(await readBoundedBody(makeRequest(), bytes.length), raw);
  assert.equal(await readBoundedBody(makeRequest(), bytes.length - 1), null);
});

test("anti-OTP filters authentication keywords and contextual token/PIN codes without dropping real transactions", () => {
  for (const text of [
    "Bancolombia: tu CLAVE DINÁMICA es 123456",
    "Banco de Bogotá\nOTP para aprobar un pago por $ 10.000",
    "Tu código de verificación: 123456",
    "CÓDIGO DE SEGURIDAD", "Código temporal", "Tu token de seguridad es 654321",
    "Tu PIN temporal: 4321", "Cambio de PIN de tu tarjeta", "CVC", "CVV",
    "Inicio de sesión", "Recuperación de contraseña", "Cambio de clave", "Activar dispositivo",
    "12345678", "Mensaje\n1234\nVence pronto",
    plainAlertText("<b>Clav&#101; Din&aacute;mica</b><br>123456"),
  ]) assert.equal(isOtpAlert(text), true, text);
  for (const text of [
    "Bancolombia: compra por $29.100,00 en Comercio. Referencia 123456",
    "Bancolombia: compraste $25.000 en EL PIN BOGOTA con tarjeta *1001",
    "Global66: pagaste USD 10.00 en API TOKEN CLOUD",
    "Transferencia recibida COP 10.000\n123456",
    "Consumo USD 12.20 con tarjeta ****1234",
    "Movimiento pendiente para revisar",
  ]) assert.equal(isOtpAlert(text), false, text);
});

const bancolombiaFooter = "Por tu seguridad, desde Bancolombia nunca te solicitaremos tus datos personales, " +
  "como usuario y clave; ni tus datos bancarios, como números de tarjetas de crédito, códigos de seguridad y plazos.";
const brebAlert = "Cliente, transferiste $282,670.00 a la llave @synthetic-key desde tu cuenta *1001 " +
  "a GUAMA SAS el 30/11/26 a las 20:11. Con Bre-b es de una y gratis.";
const brebFields = {
  institution_hint: "Bancolombia",
  direction: "debit",
  amount_minor: 28267000,
  currency: "COP",
  account_hint_last4: "1001",
  booking_date: "2026-11-30",
  merchant_or_desc: "GUAMA SAS",
  parse_status: "parsed",
};

function assertBrebAlert(input) {
  const text = plainAlertText(input.subject) + "\n" + plainAlertText(input.body);
  assert.equal(matchOtpRule(text), null);
  assert.equal(isOtpAlert(text), false);
  const parsed = parseSentinelEmail(input);
  for (const [field, expected] of Object.entries(brebFields)) assert.equal(parsed[field], expected, field);
  assert.doesNotMatch(parsed.raw_summary_sanitized, /@synthetic-key|example\.test|referencia del reenvío/);
  return parsed;
}

test("Bancolombia Bre-B parses despite the bank security disclaimer", () => {
  const body = "Bancolombia: " + brebAlert + "\n" + bancolombiaFooter;
  assertBrebAlert(email("Notificación de movimiento", body));
  assertBrebAlert(email("Notificación de movimiento", body.replace("ni tus datos", "\nni tus datos")));
});

test("forwarded iCloud and Gmail headers do not override the original Bre-B alert", () => {
  const originalFrom = "From: Alertas <fixture@bancolombia.example.test>";
  const originals = [
    ["Begin forwarded message:", originalFrom, "Subject: Aviso del 01/12/26",
      "Date: 2026-12-01T01:11:00Z", "To: fixture@example.test"].join("\n"),
    ["---------- Forwarded message ---------",
      originalFrom + " Subject: Aviso del 01/12/26 Date: 2026-12-01T01:11:00Z To: fixture@example.test"].join("\n"),
  ];
  for (const headers of originals) {
    const body = ["referencia del reenvío COP 10.000 el 02/12/26", headers, brebAlert].join("\n\n");
    const parsed = assertBrebAlert(email("Fwd: Notificación de movimiento", body, {
      sender: "forwarder@example.test", date: "2026-12-02T18:00:00Z",
    }));
    assert.equal(parsed.occurred_at, "2026-12-01T01:11:00.000Z");
  }
});

test("genuine bank authentication codes are blocked even alongside transaction text and the disclaimer", () => {
  for (const challenge of ["Tu clave dinámica es 123456", "Código de verificación: 123456",
    "Tu código de seguridad: 123456", "OTP 123456", "Tu código: 123456"]) {
    const body = ["Bancolombia: " + brebAlert, bancolombiaFooter, challenge].join("\n");
    assert.equal(matchOtpRule(body), "authentication");
    assert.equal(isOtpAlert(body), true);
  }
  assert.equal(matchOtpRule("Aviso\n123456"), "isolated_code");
});

test("local bank profiles identify purchases, payments, withdrawals and incoming transfers", () => {
  const fixtures = [
    ["Bancolombia", "Alertas y Notificaciones", "Compraste en CAFÉ NORTE por $29.100,00 el 30/11/2026 con tarjeta terminada en 1234.", "debit", 2910000],
    ["Bancolombia", "Pago QR", "Pago QR por $ 4.000 el 30/11/2026.\nSaldo disponible: $ 100.000", "debit", 400000],
    ["Bancolombia", "Transferencias", "Transferencia recibida por COP 25.000 en la cuenta ****5678.", "credit", 2500000],
    ["Banco de Bogotá", "Retiros", "Retiro por COP 83.000,50 de la cuenta ****1234.", "debit", 8300050],
    ["Lulo Bank", "Transferencia recibida", "Recibiste $35.250,45. Comercio: Mesa", "credit", 3525045],
    ["Lulo Bank", "Transferencias", "Transferiste por COP 15.000 a otra cuenta.", "debit", 1500000],
    ["RappiCard", "Notificación", "Compra por $ 20.000 en CAFÉ.", "debit", 2000000],
    ["RappiCard", "Pago exitoso", "Pago exitoso por $ 65.000. Tarjeta terminada en 1234.", "credit", 6500000],
    ["RappiPay", "Notificación", "Compra por $ 15.000 en CAFÉ.", "debit", 1500000],
  ];
  for (const [institution, subject, text, direction, amount] of fixtures) {
    const parsed = parseSentinelEmail(email(institution + " " + subject, text));
    assert.equal(parsed.institution_hint, institution);
    assert.equal(parsed.amount_minor, amount);
    assert.equal(parsed.direction, direction);
    assert.equal(parsed.currency, "COP");
    assert.equal(parsed.parse_status, "parsed");
  }
  const purchase = parseSentinelEmail(email("Bancolombia compra", fixtures[0][2]));
  assert.equal(purchase.account_hint_last4, "1234");
  assert.equal(purchase.merchant_or_desc, "CAFÉ NORTE");
  assert.equal(purchase.booking_date, "2026-11-30");
});

test("Global66 handles explicit COP, USD, EUR, and the outgoing leg of an explicit conversion", () => {
  for (const [body, currency, minor, direction] of [
    ["Enviaste COP 100.000,00 a tu contacto", "COP", 10000000, "debit"],
    ["Pagaste US$12.20 con tu tarjeta", "USD", 1220, "debit"],
    ["Pagaste $12.20 con tu cuenta en USD", "USD", 1220, "debit"],
    ["Recargaste €25,00", "EUR", 2500, "credit"],
    ["Convertiste USD 10.00 a EUR 9.10", "USD", 1000, "debit"],
  ]) {
    const parsed = parseSentinelEmail(email("Global66", body));
    assert.equal(parsed.institution_hint, "Global66");
    assert.equal(parsed.currency, currency, body);
    assert.equal(parsed.amount_minor, minor, body);
    assert.equal(parsed.direction, direction, body);
    assert.equal(parsed.parse_status, "parsed");
  }
});

test("generic fallback extracts structured text and preserves uncertain alerts for review", () => {
  const parsed = parseSentinelEmail(email("Payment received", "<p>Payment received EUR 24.52</p><p>Merchant: Coffee Club</p><p>Card ending in 4321</p>", {
    date: "2026-12-01T02:30:00Z",
  }));
  assert.equal(parsed.institution_hint, null);
  assert.equal(parsed.currency, "EUR");
  assert.equal(parsed.amount_minor, 2452);
  assert.equal(parsed.direction, "credit");
  assert.equal(parsed.booking_date, "2026-11-30");
  assert.equal(parsed.account_hint_last4, "4321");
  assert.equal(parsed.merchant_or_desc, "Coffee Club");
  assert.equal(parsed.parse_status, "parsed");
  const partial = parseSentinelEmail(email("Aviso", "<script>hidden</script><b>Movimiento</b> COP 200.00 https://example.test/fixture person@example.test " + "a".repeat(1100)));
  assert.equal(partial.parse_status, "needs_review");
  assert.equal(partial.amount_minor, 20000);
  assert.equal(partial.direction, "unknown");
  assert.equal(Array.from(partial.raw_summary_sanitized).length, 1000);
  assert.doesNotMatch(partial.raw_summary_sanitized, /[<>]|hidden|https:|person@/);
  assert.equal(parseSentinelEmail(email("Notificación", "Compra por $200")).currency, null);
  assert.equal(parseSentinelEmail(email("Notificación", "Compra por COP 20 y COP 50")).amount_minor, null);
  assert.equal(parseSentinelEmail(email("Aviso", "Saldo disponible:\nCOP 100.000")).amount_minor, null);
});

test("event hashes deduplicate stable message IDs and deterministic fallbacks", () => {
  const original = email("Compra", "Compra por EUR 2,50", { date: "2026-11-30T01:02:03Z", messageId: "<test-id@example.test>" });
  const parsed = parseSentinelEmail(original);
  const hash = emailEventHash(original, parsed);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(emailEventHash({ ...original, body: "different copy", messageId: "test-id@example.test" }, parsed), hash);
  assert.notEqual(emailEventHash({ ...original, messageId: "other-id" }, parsed), hash);

  const fallback = { ...original, messageId: undefined };
  assert.equal(emailEventHash(fallback, parsed), emailEventHash({ ...fallback, sender: " FIXTURE@example.test " }, parsed));
  assert.notEqual(emailEventHash(fallback, parsed), emailEventHash(fallback, { ...parsed, amount_minor: 500 }));
});

test("promotion accepts only exact amounts, valid dates and category or counter-account inputs", () => {
  const draft = {
    amount_minor: 2910000, booking_date: "2026-11-30", entry_kind: "expense", direction: "debit", category_slug: "other",
    account_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", description: "Purchase",
  };
  assert.deepEqual(readPromotion(draft), { ...draft, counter_account_id: undefined });
  for (const change of [
    { amount_minor: 0.1 }, { amount_minor: Number.MAX_SAFE_INTEGER + 1 }, { booking_date: "2026-11-31" },
    { category_slug: "salary" }, { direction: "credit" }, { entry_kind: "opening_balance" }, { description: " " },
    { entry_kind: "transfer", category_slug: null, counter_account_id: draft.account_id.toUpperCase() },
  ]) assert.equal(readPromotion({ ...draft, ...change }), null);
});

test("email dedup prefers the bank's printed Bogotá transaction time over delivery time", () => {
  const alert = parseSentinelEmail({
    sender: "alertas@bancolombia.example",
    subject: "Compra aprobada",
    body: "Compraste en Café Aurora por $18.000 el 24/11/2026 a las 8:15 p. m.",
    date: "2026-11-25T12:00:00Z",
  });
  assert.equal(alert.occurred_at, "2026-11-25T01:15:00.000Z");
  assert.equal(alert.booking_date, "2026-11-24");
});

test("Sentinel Rule 1: universal footer pruner strips bank security/support/promo footers before Anti-OTP and extraction", () => {
  const footers = [
    "¿Para qué enviar plata a otros bancos? Hazlo gratis.",
    "Esto es un mensaje automático, por favor no responder.",
    "Tu seguridad es nuestra prioridad. Nunca te pediremos datos personales, claves ni códigos de seguridad.",
    "En caso de no haber realizado esta transacción comunícate al 601 382 0000.",
    "Si tienes dudas llama a Servilínea 601 382 0000.",
    "Si no fuiste tú, bloquea tu tarjeta de inmediato.",
    "Recuerda que nunca te pediremos datos ni tu token de seguridad.",
    "¿Quieres ver el equilibrio de tus finanzas? Entra a la app.",
    "Tus gastos tienen nombre. Organízalos desde tu app.",
    "Controla tu dinero desde el celular. Bono de $50.000.",
  ];
  for (const footer of footers) {
    const body = "Bancolombia: Compraste $26,000.00 en CAFE NORTE con T.Cred *1001.\n" + footer;
    assert.equal(isOtpAlert(body), false, footer);
    const pruned = pruneAlertFooters(body);
    assert.match(pruned, /CAFE NORTE/);
    const parsed = parseSentinelEmail(email("Notificación", body));
    assert.equal(parsed.amount_minor, 2600000, footer);
    assert.equal(parsed.account_hint_last4, "1001", footer);
    assert.equal(parsed.merchant_or_desc, "CAFE NORTE", footer);
  }
});

test("Sentinel Rule 2: early dropped_declined and dropped_non_transactional filters drop noise cleanly", () => {
  for (const declined of [
    "Bancolombia: Tu compra por $45.000 en TIENDA X fue negada.",
    "Banco de Bogotá: Transacción RECHAZADA por $80.000 en COMERCIO.",
    "RappiCard: Compra rechazada por $30.000 en CAFÉ.",
    "Nu: Se rechazó tu compra de $25.000 en FARMACIA.",
    "Lulo Bank: Tu compra por $15.000 falló por fondos insuficientes.",
    "Nu: Faltan fondos en tu cuenta para pagar $120.000.",
    "Nu: Intentaste hacer una compra por $40.000 pero tu cuenta está corta de fondos.",
  ]) {
    assert.equal(matchDroppedAlert(declined), "dropped_declined", declined);
  }
  for (const notice of [
    "Nu: Tu tarjeta virtual ya está lista para usar.",
    "Banco de Bogotá: Tu tarjeta terminada en 9534 está lista para activación.",
    "Bancolombia: Tu extracto mensual ya está disponible.",
  ]) {
    assert.equal(matchDroppedAlert(notice), "dropped_non_transactional", notice);
  }
  assert.equal(matchDroppedAlert("Bancolombia: Compraste $18.000 en CAFÉ."), null);
  assert.equal(matchDroppedAlert("Nu: Compra aprobada\nSin importe"), null);
});

test("Sentinel Rule 3: hybrid Label->Value, bidirectional inflow/outflow prose, secondary amount isolation, and large HTML stripping", () => {
  // Nu 4x1000 GMF secondary amount isolated from main transfer
  const nuGmf = parseSentinelEmail(email(
    "Nu Colombia",
    "Enviaste $50.000 a María López desde tu Cuenta Nu.\nImpuesto del 4x1000: $200\nSaldo disponible: $450.000",
  ));
  assert.equal(nuGmf.institution_hint, "Nu");
  assert.equal(nuGmf.direction, "debit");
  assert.equal(nuGmf.amount_minor, 5000000);
  assert.equal(nuGmf.merchant_or_desc, "María López");
  assert.equal(nuGmf.parse_status, "parsed");

  const nuInlineGmf = parseSentinelEmail(email(
    "Cuenta Nu",
    "Transferiste $100.000 (+ $400 de 4x1000) a Carlos Ruiz el 30 de agosto de 2026.",
  ));
  assert.equal(nuInlineGmf.amount_minor, 10000000);
  assert.equal(nuInlineGmf.booking_date, "2026-08-30");

  // Banco de Bogota cash-advance fee isolated from principal
  const bdbAdvance = parseSentinelEmail(email(
    "Banco de Bogotá",
    "Avance aprobado por $200.000 con Tarjeta 9534 con una comisión de $7.100 el 15/11/2026.",
  ));
  assert.equal(bdbAdvance.institution_hint, "Banco de Bogotá");
  assert.equal(bdbAdvance.direction, "debit");
  assert.equal(bdbAdvance.amount_minor, 20000000);
  assert.equal(bdbAdvance.account_hint_last4, "9534");

  // Bidirectional inflow word orders
  const inflowA = parseSentinelEmail(email("Lulo Bank", "Recibiste $104.000,00 de Ana Pérez en tu cuenta • 1966."));
  assert.equal(inflowA.direction, "credit");
  assert.equal(inflowA.amount_minor, 10400000);
  assert.equal(inflowA.merchant_or_desc, "Ana Pérez");
  assert.equal(inflowA.account_hint_last4, "1966");

  const inflowB = parseSentinelEmail(email("Bancolombia", "Recibiste de CARLOS GOMEZ $30.500 en tu cuenta *1001."));
  assert.equal(inflowB.direction, "credit");
  assert.equal(inflowB.amount_minor, 3050000);
  assert.equal(inflowB.merchant_or_desc, "CARLOS GOMEZ");
  assert.equal(inflowB.account_hint_last4, "1001");

  // Uala and dale! and GuamaCard
  const uala = parseSentinelEmail(email("Ualá", "Pagaste $38.400. en DROGUERIA CENTRAL con tarjeta •2472"));
  assert.equal(uala.institution_hint, "Ualá");
  assert.equal(uala.amount_minor, 3840000);
  assert.equal(uala.account_hint_last4, "2472");
  assert.equal(uala.merchant_or_desc, "DROGUERIA CENTRAL");

  const dale = parseSentinelEmail(email("dale!", "Recibiste $21.000 de Juan Pérez"));
  assert.equal(dale.institution_hint, "dale!");
  assert.equal(dale.direction, "credit");
  assert.equal(dale.amount_minor, 2100000);

  // Heavy HTML with > 150 KB base64 inline logo stripped safely
  const bigLogoHtml = `<style>.banner{color:red}</style><img src="data:image/png;base64,${"A".repeat(160_000)}" /><p>Bancolombia: Compraste $26,000.00 en PANADERIA SUR con tarjeta **** 4027.</p>`;
  const stripped = plainAlertText(bigLogoHtml);
  assert.ok(stripped.length < 200);
  const parsedHtml = parseSentinelEmail(email("Compra", stripped));
  assert.equal(parsedHtml.amount_minor, 2600000);
  assert.equal(parsedHtml.account_hint_last4, "4027");
});

test("Sentinel Rule 4: agnostic money formats, BdB currency-less SMS, Bancolombia inverted time, Spanish long dates, and truncated SMS fallback", () => {
  // Bancolombia inverted time: "el 10:18 a las 30/11/2026"
  const inverted = parseSentinelEmail(email(
    "Bancolombia",
    "Compraste $26,000.00 en TIENDA D1 con T.Cred *1001 el 10:18 a las 30/11/2026.",
    { date: "2026-12-01T00:00:00Z" },
  ));
  assert.equal(inverted.amount_minor, 2600000);
  assert.equal(inverted.booking_date, "2026-11-30");
  assert.equal(inverted.occurred_at, "2026-11-30T15:18:00.000Z");

  // Spanish long date + a.m./p.m. on separate label lines
  const longDate = parseSentinelEmail(email(
    "Nu Colombia",
    "Compra aprobada\nValor: $104.000,00\nComercio: MERCADO LOCAL\nFecha: 30 de agosto de 2026\nHora: 2:30 p. m.",
  ));
  assert.equal(longDate.amount_minor, 10400000);
  assert.equal(longDate.booking_date, "2026-08-30");
  assert.equal(longDate.occurred_at, "2026-08-30T19:30:00.000Z");
  assert.equal(longDate.merchant_or_desc, "MERCADO LOCAL");

  // BdB currency-less SMS with truncated date "30/11/2re-b" falling back to received_at in America/Bogota
  const bdbSms = parseSentinelEmail(email(
    "Banco de Bogota",
    "Banco de Bogota informa: tu compra por 18,900 fue aprobada en FARMATODO el 30/11/2re-b",
    { date: "2026-12-01T01:20:00Z" },
  ));
  assert.equal(bdbSms.institution_hint, "Banco de Bogotá");
  assert.equal(bdbSms.amount_minor, 1890000);
  assert.equal(bdbSms.currency, "COP");
  assert.equal(bdbSms.booking_date, "2026-11-30");
  assert.equal(bdbSms.occurred_at, "2026-12-01T01:20:00.000Z");
  assert.equal(bdbSms.merchant_or_desc, "FARMATODO");
  assert.equal(bdbSms.parse_status, "parsed");
});

test("Sentinel Rule 5: directional last4 patterns and internal transfer signal across owner accounts", () => {
  for (const [snippet, expected] of [
    ["desde tu cuenta *1001", "1001"],
    ["con cuenta • 1966", "1966"],
    ["con tarjeta •2472", "2472"],
    ["tarjeta **** 4027", "4027"],
    ["cuenta No. 3003", "3003"],
    ["tarjeta terminada en 4004", "4004"],
    ["con Tarjeta 9534", "9534"],
  ]) {
    const parsed = parseSentinelEmail(email("Bancolombia", `Compra por $10.000 en CAFE ${snippet}`));
    assert.equal(parsed.account_hint_last4, expected, snippet);
  }

  // On inflow with both Origen and Destino, resolve own account from Destino.
  const inflowTransfer = parseSentinelEmail(email(
    "Bancolombia",
    "Transferencia recibida\nValor: $150.000\nOrigen: Cuenta *1111\nDestino: Cuenta No. 3003",
  ));
  assert.equal(inflowTransfer.direction, "credit");
  assert.equal(inflowTransfer.account_hint_last4, "3003");
  assert.equal(inflowTransfer.counterparty_hint_last4, "1111");

  const ownerAccounts = [
    { id: "acc-savings", account_type: "asset_bank", currency: "COP", last4: "3003", is_archived: false },
    { id: "acc-wallet", account_type: "asset_wallet", currency: "COP", last4: "1111", is_archived: false },
    { id: "acc-card", account_type: "liability_credit_card", currency: "COP", last4: "9534", is_archived: false },
  ];
  assert.deepEqual(detectInternalTransferFromHints(inflowTransfer, ownerAccounts), {
    isInternalTransfer: true,
    entryKind: "transfer",
    accountId: "acc-savings",
    counterAccountId: "acc-wallet",
  });

  // Outflow from savings *3003 to own credit card Tarjeta 9534 signals card_payment.
  const cardPay = parseSentinelEmail(email(
    "Banco de Bogotá",
    "Pago realizado por $300.000 desde tu cuenta No. 3003 a tu Tarjeta 9534.",
  ));
  assert.equal(cardPay.account_hint_last4, "3003");
  assert.equal(cardPay.counterparty_hint_last4, "9534");
  assert.deepEqual(detectInternalTransferFromHints(cardPay, ownerAccounts), {
    isInternalTransfer: true,
    entryKind: "card_payment",
    accountId: "acc-savings",
    counterAccountId: "acc-card",
  });
});

test("Sentinel P0: HTML entity decoding strips single and double-encoded entities before parsing and excerpt storage", () => {
  const html = "<p>&iexcl;Hola!&nbsp;Realizaste una compra con tu RappiCard &bull; &Aacute;lvaro &amp; C&iacute;a</p>" +
    "<table><tr><td>Monto</td><td>$13.911</td></tr><tr><td>Comercio</td><td>Uber&nbsp;Trip &amp;amp; Eats</td></tr>" +
    "<tr><td>M&eacute;todo de pago</td><td>&amp;bull;&amp;bull;&amp;bull;&amp;bull;2002</td></tr></table>" +
    "<p>&amp;iexcl;Gracias! &#161;Listo! &#x2022; Fin</p>";
  const plain = plainAlertText(html);
  assert.doesNotMatch(plain, /&(?:iexcl|bull|nbsp|amp|aacute|eacute|iacute|#161|#x2022);/i);
  assert.match(plain, /¡Hola! Realizaste una compra/);
  assert.match(plain, /Álvaro & Cía/);
  assert.match(plain, /••••2002/);

  const parsed = parseSentinelEmail(email("RappiCard", html));
  assert.doesNotMatch(parsed.raw_summary_sanitized, /&(?:iexcl|bull|nbsp|amp|aacute);/i);
  assert.equal(parsed.institution_hint, "RappiCard");
  assert.equal(parsed.direction, "debit");
  assert.equal(parsed.amount_minor, 1391100);
  assert.equal(parsed.account_hint_last4, "2002");
});

test("Sentinel P0: RappiCard purchases strictly parse as outflow despite Metodo de pago field", () => {
  const tableEmail = parseSentinelEmail(email(
    "Realizaste una compra con tu RappiCard",
    "<table><tr><td>Realizaste una compra con tu RappiCard</td></tr>" +
      "<tr><td>Monto</td><td>$13.911</td></tr>" +
      "<tr><td>Comercio</td><td>Uber Trip</td></tr>" +
      "<tr><td>M&eacute;todo de pago</td><td>*2002</td></tr></table>",
    { sender: "alertas@rappicard.example.test" },
  ));
  assert.equal(tableEmail.institution_hint, "RappiCard");
  assert.equal(tableEmail.direction, "debit");
  assert.equal(tableEmail.amount_minor, 1391100);
  assert.equal(tableEmail.currency, "COP");
  assert.equal(tableEmail.merchant_or_desc, "Uber Trip");
  assert.equal(tableEmail.account_hint_last4, "2002");
  assert.equal(tableEmail.parse_status, "parsed");

  const inlineEmail = parseSentinelEmail(email(
    "RappiCard",
    "Realizaste una compra con tu RappiCard. Monto $13.911. Comercio Uber Trip. Metodo de pago *2002",
  ));
  assert.equal(inlineEmail.direction, "debit");
  assert.equal(inlineEmail.amount_minor, 1391100);
  assert.equal(inlineEmail.merchant_or_desc, "Uber Trip");
  assert.equal(inlineEmail.account_hint_last4, "2002");
});

test("Sentinel P0: real Colombian bank edge cases (Nu currency-less inflow, GuamaCard, Bancolombia & Bre-B)", () => {
  // 1. Nu inflow without "$" sign
  const nuInflow = parseSentinelEmail(email(
    "Recibiste 8.000,00 en tu cuenta",
    "Te llegó dinero de ANGEL SAMUEL VEGA GELVEZ con tu llave",
    { sender: "no-reply@nu.com.co" },
  ));
  assert.equal(nuInflow.institution_hint, "Nu");
  assert.equal(nuInflow.direction, "credit");
  assert.equal(nuInflow.amount_minor, 800000);
  assert.equal(nuInflow.currency, "COP");
  assert.equal(nuInflow.merchant_or_desc, "ANGEL SAMUEL VEGA GELVEZ");
  assert.equal(nuInflow.parse_status, "parsed");

  const nuSingleLine = parseSentinelEmail(email(
    "Nu Colombia",
    "Recibiste 8.000,00 en tu cuenta / Te llego dinero de ANGEL SAMUEL VEGA GELVEZ con tu llave",
  ));
  assert.equal(nuSingleLine.direction, "credit");
  assert.equal(nuSingleLine.amount_minor, 800000);
  assert.equal(nuSingleLine.merchant_or_desc, "ANGEL SAMUEL VEGA GELVEZ");

  // 2. GuamaCard / Guama S.A.S with whitespace after "$" and trailing "fue APROBADA"
  const guama = parseSentinelEmail(email(
    "Notificación de compra",
    "Guama S.A.S informa: tu compra por $ 24.490,00 en RAPPI*PRO COLOMBIA, fue APROBADA con tarjeta *7788 el 02/12/2026.",
    { sender: "alertas@guama.example.test" },
  ));
  assert.equal(guama.institution_hint, "GuamaCard");
  assert.equal(guama.direction, "debit");
  assert.equal(guama.amount_minor, 2449000);
  assert.equal(guama.currency, "COP");
  assert.equal(guama.merchant_or_desc, "RAPPI*PRO COLOMBIA");
  assert.equal(guama.account_hint_last4, "7788");
  assert.equal(guama.parse_status, "parsed");

  const guamaTrailingStatus = parseSentinelEmail(email(
    "Guama S.A.S",
    "Compra por $ 24.490,00\nComercio: RAPPI*PRO COLOMBIA fue APROBADA",
  ));
  assert.equal(guamaTrailingStatus.institution_hint, "GuamaCard");
  assert.equal(guamaTrailingStatus.amount_minor, 2449000);
  assert.equal(guamaTrailingStatus.merchant_or_desc, "RAPPI*PRO COLOMBIA");

  // 3. Bancolombia email must never pick "Alertas y Notificaciones" as merchant when body names counterparty
  const bancolombiaInflow = parseSentinelEmail(email(
    "Alertas y Notificaciones",
    "Bancolombia le informa Recepcion Transferencia de MATEO PEREZ por $50.000 en la cuenta *1001 el 02/12/2026.",
    { sender: "alertas@bancolombia.com.co" },
  ));
  assert.equal(bancolombiaInflow.institution_hint, "Bancolombia");
  assert.equal(bancolombiaInflow.direction, "credit");
  assert.equal(bancolombiaInflow.amount_minor, 5000000);
  assert.equal(bancolombiaInflow.merchant_or_desc, "MATEO PEREZ");

  const bancolombiaOutflow = parseSentinelEmail(email(
    "Alertas y Notificaciones",
    "Bancolombia: Transferiste $50.000 desde tu cuenta *1001 a la cuenta *9999 de MATEO PEREZ el 02/12/2026.",
    { sender: "alertas@bancolombia.com.co" },
  ));
  assert.equal(bancolombiaOutflow.direction, "debit");
  assert.equal(bancolombiaOutflow.merchant_or_desc, "MATEO PEREZ");

  const bancolombiaNoCounterparty = parseSentinelEmail(email(
    "Alertas y Notificaciones",
    "Bancolombia: Retiro por $100.000 de tu cuenta *1001.",
    { sender: "alertas@bancolombia.com.co" },
  ));
  assert.equal(bancolombiaNoCounterparty.merchant_or_desc, null);

  // 4. Bre-B transfers extract recipient name rather than "la llave @"
  for (const brebBody of [
    "Bancolombia: transferiste $26.000,00 a la Llave (oculta) desde tu cuenta *1001 a ANA LOPEZ el 02/12/26 a las 14:30.",
    "Bancolombia: transferiste $26.000,00 a la llave @ejemplo desde tu cuenta de ahorros *1001 a ANA LOPEZ el 02/12/2re-b",
    "Transferiste $26.000,00 a la Llave @ejemplo a ANA LOPEZ",
  ]) {
    const parsedBreb = parseSentinelEmail(email("Alertas y Notificaciones", brebBody, { date: "2026-12-02T19:30:00Z" }));
    assert.equal(parsedBreb.direction, "debit", brebBody);
    assert.equal(parsedBreb.amount_minor, 2600000, brebBody);
    assert.equal(parsedBreb.merchant_or_desc, "ANA LOPEZ", brebBody);
    assert.doesNotMatch(parsedBreb.raw_summary_sanitized, /@ejemplo/);
  }
});

test("Sentinel P0: non-transactional promos, CDTs, and Rappi delivery/chat notices are dropped early", () => {
  for (const noise of [
    "Nu: Estás dejando rendimiento en la mesa. Haz crecer tu dinero abriendo un CDT hoy.",
    "Rappi: Order is active",
    "Rappi: On our way! Your shopper is heading to you.",
    "Tu Rappi ya casi llega, prepárate para recibirlo.",
    "Rappi: Te enviaron una imagen en el chat de tu pedido.",
    "Rappi: Order delivered. Rate your experience.",
  ]) {
    assert.equal(matchDroppedAlert(noise), "dropped_non_transactional", noise);
  }
});
