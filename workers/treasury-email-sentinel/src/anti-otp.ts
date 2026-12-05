export type DroppedAlertReason = "dropped_declined" | "dropped_non_transactional";

function normalizeFilterText(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}|\p{Cf}/gu, "").toLowerCase();
}

// Match Bancolombia's full security disclaimer so genuine OTP text before or after it is still checked.
const bancolombiaDisclaimer = /\bpor\s+tu\s+seguridad,?\s+desde\s+bancolombia\s+nunca\s+te\s+solicitaremos\s+tus\s+datos\s+personales,?\s+como\s+usuario\s+y\s+clave\s*[;,]?\s+ni\s+tus\s+datos\s+bancarios,?\s+como\s+numeros\s+de\s+tarjetas\s+de\s+credito,?\s+codigos\s+de\s+seguridad\s+y\s+plazos\b\.?/gi;

// Bank security, support, and promotional footer markers common across Colombian institutions.
const footerTrigger = new RegExp(
  [
    String.raw`(?:^|[.\n!?¡¿]\s*)(?:para\s+que\s+enviar\s+plata\b)`,
    String.raw`(?:^|[.\n!?]\s*)(?:esto\s+es\s+un\s+mensaje\s+automatico\b|este\s+(?:correo|mensaje)\s+(?:es\s+automatico|fue\s+generado\s+automaticamente)\b|mensaje\s+generado\s+automaticamente\b|por\s+favor\s+no\s+respond(?:a|as|er)\b)`,
    String.raw`(?:^|[.\n!?]\s*)(?:tu\s+seguridad\s+es\s+nuestra\s+prioridad\b)`,
    String.raw`(?:^|[.\n!?]\s*)(?:en\s+caso\s+de\s+no\s+haber\s+realizado\b|si\s+no\s+fuiste\s+tu\b|si\s+no\s+reconoces\s+esta\b|si\s+desconoces\s+esta\b)`,
    String.raw`(?:^|[.\n!?]\s*)(?:[^\n.!?]{0,60}\bservilinea\b)`,
    String.raw`(?:^|[.\n!?]\s*)(?:(?:recuerda\s+que\s+)?(?:por\s+tu\s+seguridad,?\s+)?(?:[\w\s]{0,30}\s+)?nunca\s+te\s+(?:pediremos|solicitaremos)\s+(?:datos|claves|codigos|tu\s+clave|informacion)\b)`,
    String.raw`(?:^|[.\n!?¡¿]\s*)(?:quieres\s+ver\s+el\s+equilibrio\b|tus\s+gastos\s+tienen\s+nombre\b|controla\s+tu\s+dinero\b)`,
  ].join("|"),
  "i",
);

const authentication = new RegExp(
  [
    String.raw`\b(?:otp|clave\s+dinamica|codigos?\s+de\s+(?:verificacion|seguridad|autorizacion|confirmacion)|codigo\s+temporal|cvv|cvc)\b`,
    String.raw`\b(?:inicio\s+de\s+sesion|recuperacion\s+de\s+contrasena|cambio\s+de\s+clave|activar\s+dispositivo|verification\s+code|security\s+code|one[- ]time\s+(?:password|code)|password\s+reset)\b`,
    // Contextual token/PIN auth only: never drop real transactions for bare words like "token" or "pin".
    String.raw`\b(?:tu|su|your|codigo|clave|el)\s+(?:token|pin)\s*(?:de\s+(?:seguridad|verificacion|acceso|autenticacion|autorizacion|confirmacion|ingreso)|dinamico|temporal|unico|es\b|:\s*\d)`,
    String.raw`\b(?:token|pin)\s*(?:de\s+(?:seguridad|verificacion|acceso|autenticacion|autorizacion|confirmacion|ingreso)|dinamico|temporal|unico|digital\s+es\b|es\s*:?\s*\d{4,8}\b|:\s*\d{4,8}\b)`,
    String.raw`\b(?:cambio|cambiar|recuperacion|restablecer|asignacion|activar)\s+(?:de\s+)?(?:tu\s+)?(?:pin|token)\b`,
    String.raw`\b(?:ingresa|digita|usa)\s+(?:el|tu|este)\s+(?:pin|token)\b`,
  ].join("|"),
);

const labeledCode = /^\s*(?:(?:tu|your)\s+)?(?:codigo|code|token|pin)\s*:?\s*[\[(]?\d{4,8}[\])]?[\s.!]*$/m;
const isolatedCode = /^\s*[\[(]?\d{4,8}[\])]?[\s.!]*$/m;
const transaction = /\b(?:compra(?:s|ste)?|consumo|pago(?:s)?|pagaste|transferencia|transferiste|enviaste|envio|recibiste|recibida|recibido|retiro|retiraste|avance|recarga|recargaste|convertiste|abono|te\s+lleg(?:o|aron)|te\s+envi(?:o|aron)|te\s+pagaron|purchase(?:d)?|paid|spent|charged|payment|withdrawal|deposit(?:ed)?|refund(?:ed)?|received|transferred)\b/;
const markedAmount = /(?:[$€]|\b(?:cop|usd|eur)\b)\s*[+-]?\s*\d|\d\s*\b(?:cop|usd|eur)\b/;
const contextualSmsAmount = /\b(?:compra(?:ste)?|pago|pagaste|retiro|retiraste|avance|transferencia|transferiste|recibiste|te\s+lleg(?:o|aron)|enviaste|abono|consumo)\b(?:[^.\n]{0,40}\b(?:por|de)\s+|\s+)\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?\b/;

const declinedAlert = /\b(?:fue\s+negad[ao]|fue\s+rechazad[ao]|se\s+rechazo|ha\s+sido\s+(?:rechazad[ao]|negad[ao]|declinad[ao])|(?:compra|pago|transaccion|transferencia|retiro|operacion|avance)\s+(?:rechazad[ao]|negad[ao]|declinad[ao]|fallid[ao]|no\s+aprobad[ao])|rechazad[ao]|declinad[ao]|fondos\s+insuficientes|saldo\s+insuficiente|cupo\s+insuficiente|faltan\s+fondos|corta\s+de\s+fondos|sin\s+fondos|intentaste\s+hacer\s+una\s+(?:compra|transferencia|transaccion)|intento\s+de\s+(?:compra|pago|transaccion)|no\s+(?:se\s+)?pudo\s+(?:completar|realizar|procesar|aprobar)|no\s+fue\s+aprobad[ao]|insufficient\s+funds|(?:transaction|payment|card)\s+(?:declined|failed))\b/;

const nonTransactionalNotice = new RegExp(
  [
    String.raw`\btu\s+tarjeta\b[^\n]{0,80}\b(?:esta\s+lista|ya\s+esta\s+(?:lista|activa)|fue\s+(?:activada|bloqueada|desbloqueada|emitida|enviada|entregada|renovada|creada|congelada)|ha\s+sido\s+(?:activada|bloqueada|enviada|entregada)|se\s+encuentra\s+(?:activa|bloqueada))\b`,
    String.raw`\b(?:activacion|bloqueo|desbloqueo|congelamiento|envio|entrega|renovacion)\s+(?:de\s+)?(?:tu\s+)?(?:tarjeta|cuenta|llave)\b`,
    String.raw`\b(?:tu\s+)?(?:extracto|estado\s+de\s+cuenta)\s+(?:mensual\s+)?(?:ya\s+)?(?:esta\s+)?(?:disponible|listo)\b`,
    String.raw`\b(?:actualiza(?:ste|mos)?|modificaste)\s+(?:tus\s+datos|tu\s+(?:correo|telefono|celular|direccion|tope|limite))\b`,
    String.raw`\b(?:inscribiste|inscripcion\s+exitosa|registro\s+exitoso)\s+(?:de\s+)?(?:cuenta|llave|factura|servicio|beneficiario)\b`,
    String.raw`\b(?:bienvenido|bienvenida)\s+a\b`,
    // Promotional, CDT, yield, and marketing notices without a transaction amount.
    String.raw`\b(?:abriendo\s+un\s+cdt|abre\s+(?:un|tu)\s+cdt|invertir\s+en\s+(?:un\s+)?cdt|cdt\s+(?:nu|digital|virtual)|dejando\s+rendimiento(?:s)?|rendimiento(?:s)?\s+(?:en\s+la\s+mesa|anual(?:es)?|e\.?\s*a\.?|hasta\s+del?)|tasa\s+de\s+rendimiento|haz\s+crecer\s+tu\s+dinero|pon\s+a\s+rendir\s+tu\s+dinero|gana\s+(?:mas\s+)?rendimientos|rentabilidad\s+(?:anual|e\.?\s*a\.?))\b`,
    String.raw`\b(?:cupo\s+preaprobado|credito\s+preaprobado|solicita\s+tu\s+(?:tarjeta|credito|prestamo)|invita\s+a\s+tus\s+amigos|aprovecha\s+esta\s+(?:oferta|promocion)|oferta\s+exclusiva|promocion\s+exclusiva|descuento\s+exclusivo|conoce\s+(?:nuestros|los)\s+beneficios|descubre\s+(?:nuestros|los)\s+beneficios|activa\s+tus\s+beneficios)\b`,
  ].join("|"),
);

const deliveryOrChatNotice = new RegExp(
  [
    // Delivery and order-tracking updates (EN & ES) from courier/superapps such as Rappi.
    String.raw`\border\s+(?:is\s+)?(?:active|confirmed|placed|accepted|received|preparing|ready|picked\s+up|on\s+(?:its|the)\s+way|delivered|cancelled|canceled|completed)\b`,
    String.raw`\b(?:your|tu)\s+(?:order|pedido|domicilio|entrega|envio|repartidor|rappi(?:tendero)?)\b[^\n]{0,60}\b(?:esta\s+(?:activo|en\s+camino|listo|siendo\s+preparado|cerca|afuera|llegando)|ya\s+(?:casi\s+)?lleg[ao]|fue\s+entregad[ao]|ha\s+sido\s+entregad[ao]|va\s+en\s+camino|viene\s+en\s+camino|is\s+(?:active|on\s+(?:the|its)\s+way|ready|arriving|delivered|being\s+prepared))\b`,
    String.raw`\b(?:on\s+(?:our|the|its)\s+way|arriving\s+soon|almost\s+there|out\s+for\s+delivery|being\s+prepared|preparing\s+your\s+order|picked\s+up\s+your\s+order|delivered\s+your\s+order)\b`,
    String.raw`\b(?:ya\s+casi\s+llega|estamos\s+en\s+camino|va\s+en\s+camino|en\s+camino\s+con\s+tu\s+(?:pedido|orden)|tu\s+rappi\s+(?:ya\s+casi\s+llega|esta\s+(?:cerca|en\s+camino|afuera|llegando))|pedido\s+(?:activo|confirmado|entregado|en\s+camino|listo))\b`,
    // Courier / support / app chat notifications (EN & ES).
    String.raw`\b(?:te\s+envi(?:o|aron)\s+(?:una?\s+)?(?:imagen|foto|mensaje|audio|video|nota\s+de\s+voz)|nuevo\s+mensaje\s+(?:de\s+tu\s+)?(?:repartidor|rappitendero|tienda|soporte|chat)|sent\s+you\s+(?:an?\s+)?(?:image|photo|picture|message|voice\s+note)|new\s+message\s+from\s+(?:your\s+)?(?:courier|driver|shopper|store))\b`,
  ].join("|"),
);

/**
 * Prunes bank security, support, and promotional footers before Anti-OTP and field extraction.
 * When `preserveOtpLines` is true, subsequent lines containing explicit OTP challenges are
 * kept so a malicious or unusual footer cannot hide a real authentication code.
 */
export function pruneAlertFooters(text: string, options?: { preserveOtpLines?: boolean }): string {
  const preserveOtp = options?.preserveOtpLines === true;
  const lines = text.split("\n");
  const kept: string[] = [];
  let inFooterBlock = false;

  for (const rawLine of lines) {
    const normLine = normalizeFilterText(rawLine);

    if (inFooterBlock) {
      if (preserveOtp && (authentication.test(normLine.replace(/\s+/g, " ")) || labeledCode.test(normLine))) {
        kept.push(rawLine);
      }
      continue;
    }

    // Strip Bancolombia's multi-clause disclaimer in place while preserving text on later lines.
    const normalizedNoAccent = normalizeFilterText(rawLine);
    if (bancolombiaDisclaimer.test(normalizedNoAccent)) {
      bancolombiaDisclaimer.lastIndex = 0;
      const beforeIdx = normalizedNoAccent.search(bancolombiaDisclaimer);
      if (beforeIdx > 0) {
        const prefix = rawLine.slice(0, beforeIdx).trim();
        if (prefix) kept.push(prefix);
      }
      continue;
    }
    bancolombiaDisclaimer.lastIndex = 0;

    // Also handle Bancolombia disclaimer split across two lines ("Por tu seguridad, desde Bancolombia..." + "ni tus datos bancarios...").
    if (/\bpor\s+tu\s+seguridad,?\s+desde\s+bancolombia\s+nunca\s+te\s+solicitaremos\b/.test(normalizedNoAccent)
        || /^\s*ni\s+tus\s+datos\s+bancarios,?\s+como\s+numeros\s+de\s+tarjetas\s+de\s+credito\b/.test(normalizedNoAccent)) {
      const idx = normalizedNoAccent.search(/\bpor\s+tu\s+seguridad,?\s+desde\s+bancolombia\b/);
      if (idx > 0) {
        const prefix = rawLine.slice(0, idx).trim();
        if (prefix) kept.push(prefix);
      }
      continue;
    }

    const match = footerTrigger.exec(normalizedNoAccent);
    if (match) {
      // Find approximate cut point in original rawLine (indices match closely after stripping combining marks,
      // but map safely via character-by-character normalized length to preserve accents in kept prefix).
      const cutIndex = match.index > 0 ? mapNormalizedIndex(rawLine, match.index) : 0;
      const prefix = rawLine.slice(0, cutIndex).replace(/[.\s]+$/, (tail) => (tail.includes(".") ? "." : "")).trim();
      if (prefix) kept.push(prefix);
      inFooterBlock = true;
      continue;
    }

    kept.push(rawLine);
  }

  return kept.join("\n").trim();
}

function mapNormalizedIndex(raw: string, targetNormLen: number): number {
  let normLen = 0;
  let rawIdx = 0;
  for (const ch of raw) {
    if (normLen >= targetNormLen) break;
    normLen += normalizeFilterText(ch).length;
    rawIdx += ch.length;
  }
  return rawIdx;
}

export function matchOtpRule(text: string): "authentication" | "isolated_code" | null {
  const pruned = pruneAlertFooters(text, { preserveOtpLines: true });
  const normalized = normalizeFilterText(pruned).replace(bancolombiaDisclaimer, " ");
  const inline = normalized.replace(/\s+/g, " ");
  if (authentication.test(inline) || labeledCode.test(normalized)) return "authentication";
  const hasAmount = markedAmount.test(inline) || contextualSmsAmount.test(inline);
  if (isolatedCode.test(normalized) && !(transaction.test(inline) && hasAmount)) return "isolated_code";
  return null;
}

export function isOtpAlert(text: string): boolean {
  return matchOtpRule(text) !== null;
}

export function matchDroppedAlert(text: string): DroppedAlertReason | null {
  const pruned = pruneAlertFooters(text);
  const normalized = normalizeFilterText(pruned);
  const inline = normalized.replace(/\s+/g, " ").trim();
  if (!inline) return null;

  if (declinedAlert.test(inline)) {
    return "dropped_declined";
  }

  const hasAmount = markedAmount.test(inline) || contextualSmsAmount.test(inline);
  if (!hasAmount && nonTransactionalNotice.test(inline)) {
    return "dropped_non_transactional";
  }
  if (!(hasAmount && transaction.test(inline)) && deliveryOrChatNotice.test(inline)) {
    return "dropped_non_transactional";
  }

  return null;
}
