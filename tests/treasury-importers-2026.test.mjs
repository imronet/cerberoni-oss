import assert from "node:assert/strict";
import test from "node:test";
import { parseStatementWithRegistry } from "../lib/treasury/importers/index.ts";
import { evaluateMathGate, isVerifiedZeroActivity } from "../lib/treasury/reconcile.ts";

function pdfRow(y, cells, page = 1) {
  return cells.map(([x, str, dy = 0, width]) => ({ str, x, y: y + dy, page, width }));
}

function parsePdf(items, filename = "statement.pdf") {
  return parseStatementWithRegistry({ filename, format: "pdf", currency: "COP", pdfItems: items });
}

function assertExactBalance(statement) {
  const gate = evaluateMathGate(statement);
  assert.equal(gate.status, "passed", `${statement.adapterId} expected passed Math Gate, got ${gate.status} (diff=${gate.discrepancyMinor})`);
  assert.equal(gate.discrepancyMinor, 0);
}

// ---------------------------------------------------------------------------
// 1. Cuenta Nu: compact period header + undated Rendimiento total de tu cuenta
// ---------------------------------------------------------------------------

test("Cuenta Nu parses compact period header (01 - 31 ENE 2026) and emits Rendimiento total de tu cuenta once", () => {
  const items = [
    ...pdfRow(780, [[35, "Cuenta Nu"], [306, "Período: 01 - 31 ENE 2026"]]),
    ...pdfRow(740, [[35, "Resumen de tu cuenta"], [306, "Tu dinero al inicio del mes"], [492, "$1.000.000,00"]]),
    ...pdfRow(722, [[35, "Cajitas disponibles"], [306, "Rendimiento total de tu cuenta"], [492, "+$3.485,12"]]),
    ...pdfRow(704, [[35, "Saldo disponible"], [306, "Tu dinero al final del mes"], [492, "$1.153.485,12"]]),
    ...pdfRow(660, [[35, "Movimientos"]]),
    ...pdfRow(640, [[35, "12 ene."], [115, "Transferencia recibida"], [492, "+$150.000,00"]]),
    // Undated summary row repeated at bottom of Movimientos must NOT be double-posted.
    ...pdfRow(610, [[35, "Rendimiento total de tu cuenta"], [492, "+$3.485,12"]]),
  ];

  const parsed = parsePdf(items, "nu-ene-2026.pdf");
  assert.equal(parsed.adapterId, "nu-pdf");
  assert.equal(parsed.periodStart, "2026-01-01");
  assert.equal(parsed.periodEnd, "2026-01-31");
  assert.equal(parsed.openingBalanceMinor, 100000000);
  assert.equal(parsed.closingBalanceMinor, 115348512);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind, r.suggestedCategorySlug]),
    [
      ["2026-01-12", "Transferencia recibida", 15000000, "income", "other_income"],
      ["2026-01-31", "Rendimiento total de tu cuenta", 348512, "income", "other_income"],
    ],
  );
  assertExactBalance(parsed);
});

test("Cuenta Nu handles zero-dated-movement month (01 - 30 SEP 2026) with small +$0,14 rendimiento", () => {
  const items = [
    ...pdfRow(780, [[35, "Cuenta Nu"], [306, "01 - 30 SEP 2026"]]),
    ...pdfRow(740, [[306, "Tu dinero al inicio del mes"], [492, "$20,00"]]),
    ...pdfRow(722, [[306, "Rendimiento total de tu cuenta"], [492, "+$0,14"]]),
    ...pdfRow(704, [[306, "Tu dinero a final del mes"], [492, "$20,14"]]),
    ...pdfRow(640, [[35, "Rendimiento total de tu cuenta"], [492, "+$0,14"]]),
  ];

  const parsed = parsePdf(items, "nu-sep-2026.pdf");
  assert.equal(parsed.adapterId, "nu-pdf");
  assert.equal(parsed.periodStart, "2026-09-01");
  assert.equal(parsed.periodEnd, "2026-09-30");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [["2026-09-30", "Rendimiento total de tu cuenta", 14]],
  );
  assertExactBalance(parsed);
});

// ---------------------------------------------------------------------------
// 2. RappiCard (rappi-card-pdf): active + rediferido statements
// ---------------------------------------------------------------------------

test("RappiCard active statement ignores Cashback block, applies liability signs, keeps 1-de-1 settlement lag, skips historical installments, and adds summary interest", () => {
  const items = [
    ...pdfRow(780, [[35, "Extracto de tarjeta de crédito"], [350, "RappiCard · rappicard.co · Davivienda S.A."]]),
    ...pdfRow(755, [[35, "Número de tarjeta Física: **** **** **** 6006"], [320, "Número de tarjeta Virtual: **** **** **** 2002"]]),
    ...pdfRow(735, [[35, "Periodo facturado"], [160, "Desde 21 ene 2026"], [290, "Hasta 19 feb 2026"]]),
    ...pdfRow(718, [[35, "Fecha límite de pago: 05 mar 2026"]]),
    // Cashback block ABOVE Detalle pago total — must NEVER be used as card opening balance!
    ...pdfRow(680, [[310, "Cashback"]]),
    ...pdfRow(665, [[310, "Saldo anterior"], [480, "$1.589,00"]]),
    ...pdfRow(650, [[310, "Cashback ganado"], [480, "$450,00"]]),
    // Left column (Detalle pago minimo) vs Right column (Detalle pago total, x >= 300)
    ...pdfRow(615, [[35, "Detalle pago mínimo"], [310, "Detalle pago total"]]),
    ...pdfRow(600, [[35, "Saldo periodo anterior"], [200, "$50.000,00"], [310, "Saldo periodo anterior"], [480, "$650.000,00"]]),
    ...pdfRow(585, [[35, "Consumos del mes"], [200, "$10.000,00"], [310, "Consumos del mes"], [480, "$69.100,00"]]),
    ...pdfRow(570, [[310, "Intereses corrientes"], [480, "$8.450,00"]]),
    ...pdfRow(555, [[310, "Intereses de mora"], [480, "$0,00"]]),
    ...pdfRow(540, [[310, "Otros cargos"], [480, "$2.500,00"]]),
    ...pdfRow(525, [[35, "Pago mínimo"], [200, "$60.000,00"], [310, "Pago total"], [480, "$130.050,00"]]),
    // Transaction table
    ...pdfRow(480, [[35, "Detalle de transacciones"]]),
    ...pdfRow(465, [
      [35, "Tarjeta"], [85, "Fecha"], [150, "Descripción"],
      [295, "Valor transacción"], [375, "Capital facturado del periodo"], [445, "Cuotas"], [505, "Capital pendiente"],
    ]),
    // Historical installment (2 de 6) dated before periodStart -> MUST SKIP
    ...pdfRow(445, [[35, "6006"], [85, "2025-12-10"], [150, "TIENDA ELECTRONICA"], [295, "$300.000,00"], [375, "$50.000,00"], [445, "2 de 6"], [505, "$200.000,00"]]),
    // Settlement-lag 1 de 1 purchase (2 days before periodStart) -> MUST KEEP
    ...pdfRow(430, [[35, "2002"], [85, "2026-01-19"], [150, "MERCADO BARRIO"], [295, "$50.000,00"], [375, "$50.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
    // Active purchase -> outflow (-1910000)
    ...pdfRow(415, [[35, "6006"], [85, "2026-02-04"], [150, "RESTAURANTE CENTRO"], [295, "$19.100,00"], [375, "$19.100,00"], [445, "1 de 1"], [505, "$0,00"]]),
    // Card payment -> negative Valor transaccion -> inflow (+60000000)
    ...pdfRow(400, [[35, "6006"], [85, "2026-02-05"], [150, "PAGO PSE RAPPICARD"], [295, "$-600.000,00"], [375, "$-600.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
  ];

  const parsed = parsePdf(items, "rappicard-feb-2026.pdf");
  assert.equal(parsed.adapterId, "rappi-card-pdf");
  assert.equal(parsed.expectedAccountType, "liability_credit_card");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.accountHint, "6006");
  assert.equal(parsed.periodStart, "2026-01-21");
  assert.equal(parsed.periodEnd, "2026-02-19");
  assert.equal(parsed.paymentDueDate, "2026-03-05");
  assert.equal(parsed.openingBalanceMinor, -65000000);
  assert.equal(parsed.closingBalanceMinor, -13005000);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind]),
    [
      ["2026-01-19", "MERCADO BARRIO", -5000000, "expense"],
      ["2026-02-04", "RESTAURANTE CENTRO", -1910000, "expense"],
      ["2026-02-05", "PAGO PSE RAPPICARD", 60000000, "card_payment"],
      ["2026-02-19", "Intereses corrientes", -845000, "fee_or_tax"],
      ["2026-02-19", "Otros cargos", -250000, "fee_or_tax"],
    ],
  );
  assertExactBalance(parsed);
});

test("RappiCard rediferido statement skips wrapped AJUSTE COMPRA REDIFERIDO dated before periodStart and passes Math Gate", () => {
  const items = [
    ...pdfRow(780, [[35, "Extracto de tarjeta de crédito"], [350, "RappiPay · Davivienda S.A."]]),
    ...pdfRow(755, [[35, "Número de tarjeta Virtual: **** 2002"]]),
    ...pdfRow(735, [[35, "Periodo facturado"], [160, "Desde 19 jun 2026"], [290, "Hasta 20 jul 2026"]]),
    ...pdfRow(620, [[310, "Detalle pago total"]]),
    ...pdfRow(605, [[310, "Saldo periodo anterior"], [480, "$900.000,00"]]),
    ...pdfRow(590, [[310, "Consumos del mes"], [480, "$45.000,00"]]),
    ...pdfRow(575, [[310, "Intereses corrientes"], [480, "$18.200,00"]]),
    ...pdfRow(560, [[310, "Pago total"], [480, "$763.200,00"]]),
    ...pdfRow(500, [[35, "Detalle de transacciones"]]),
    ...pdfRow(485, [
      [35, "Tarjeta"], [85, "Fecha"], [150, "Descripción"],
      [295, "Valor transacción"], [375, "Capital facturado del periodo"], [445, "Cuotas"], [505, "Capital pendiente"],
    ]),
    // Wrapped 2-line historical AJUSTE COMPRA / REDIFERIDO (1 de 9, dated before periodStart) -> MUST SKIP
    ...pdfRow(464, [[150, "AJUSTE COMPRA"]]),
    ...pdfRow(460, [[35, "2002"], [85, "2026-05-15"], [295, "$900.000,00"], [375, "$100.000,00"], [445, "1 de 9"], [505, "$800.000,00"]]),
    ...pdfRow(456, [[150, "REDIFERIDO"]]),
    // Active purchase and payment
    ...pdfRow(430, [[35, "2002"], [85, "2026-06-28"], [150, "COMPRA FARMACIA"], [295, "$45.000,00"], [375, "$45.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
    ...pdfRow(410, [[35, "2002"], [85, "2026-07-02"], [150, "ABONO TARJETA"], [295, "$-200.000,00"], [375, "$-200.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
  ];

  const parsed = parsePdf(items, "rappicard-jul-2026.pdf");
  assert.equal(parsed.adapterId, "rappi-card-pdf");
  assert.equal(parsed.accountHint, "2002");
  assert.equal(parsed.periodStart, "2026-06-19");
  assert.equal(parsed.periodEnd, "2026-07-20");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-06-28", "COMPRA FARMACIA", -4500000],
      ["2026-07-02", "ABONO TARJETA", 20000000],
      ["2026-07-20", "Intereses corrientes", -1820000],
    ],
  );
  assertExactBalance(parsed);
});

// ---------------------------------------------------------------------------
// 3. RappiCuenta (rappicuenta-pdf): Layout A, empty month + Dec/Jan rollover, Layout B
// ---------------------------------------------------------------------------

test("RappiCuenta Layout A reads vertically offset Saldo anterior, derives period year, and passes Math Gate", () => {
  const items = [
    ...pdfRow(780, [[40, "Extracto de tu RappiCuenta"], [350, "RappiPay Compañía de Financiamiento"]]),
    ...pdfRow(755, [[40, "Número de cuenta: 100020005678"]]),
    ...pdfRow(738, [[40, "Extracto de cuenta generado el 02 FEB 2026"]]),
    ...pdfRow(722, [[40, "Periodo: 1 ENE - 31 ENE (31 días)"]]),
    // Saldo anterior at y=627 with amount $698.38 offset 3.5px above (y=630.5) on holder-name row
    ...pdfRow(630.5, [[40, "TITULAR DE PRUEBA"], [485, "$698.38"]]),
    ...pdfRow(627, [[315, "Saldo anterior"]]),
    ...pdfRow(537, [[315, "Saldo final"], [485, "$710.88"]]),
    ...pdfRow(480, [[40, "Fecha"], [120, "Descripción"], [460, "Valor"]]),
    ...pdfRow(460, [[40, "15 Ene. 2026"], [120, "Rendimientos RappiCuenta"], [460, "+$12.50"]]),
  ];

  const parsed = parsePdf(items, "rappicuenta-layout-a.pdf");
  assert.equal(parsed.adapterId, "rappicuenta-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.accountHint, "5678");
  assert.equal(parsed.periodStart, "2026-01-01");
  assert.equal(parsed.periodEnd, "2026-01-31");
  assert.equal(parsed.openingBalanceMinor, 69838);
  assert.equal(parsed.closingBalanceMinor, 71088);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind]),
    [["2026-01-15", "Rendimientos RappiCuenta", 1250, "income"]],
  );
  assertExactBalance(parsed);
});

test("RappiCuenta Layout A handles December-generated-in-January rollover and zero-movement months cleanly", () => {
  const items = [
    ...pdfRow(780, [[40, "RappiCuenta - Cuenta de ahorros"], [330, "RappiPay Compañía de Financiamiento"]]),
    ...pdfRow(755, [[40, "Número de cuenta: 100020005678"]]),
    ...pdfRow(738, [[40, "Extracto de cuenta generado el 03 ENE 2027"]]),
    ...pdfRow(722, [[40, "Periodo: 1 DIC - 31 DIC (31 días)"]]),
    ...pdfRow(630, [[40, "TITULAR DE PRUEBA"], [485, "$698.38"]]),
    ...pdfRow(627, [[315, "Saldo anterior"]]),
    ...pdfRow(537, [[315, "Saldo al final del periodo:"], [485, "$698.38"]]),
  ];

  const parsed = parsePdf(items, "rappicuenta-dic-empty.pdf");
  assert.equal(parsed.adapterId, "rappicuenta-pdf");
  assert.equal(parsed.periodStart, "2026-12-01");
  assert.equal(parsed.periodEnd, "2026-12-31");
  assert.equal(parsed.rows.length, 0);
  assert.equal(isVerifiedZeroActivity(parsed), true);
  assertExactBalance(parsed);
});

test("RappiCuenta Layout B (Nov 2026+) uses Saldo total across bolsillos/bovedas and supports dotted month abbreviations", () => {
  const items = [
    ...pdfRow(780, [[40, "Extracto de tu RappiCuenta"], [350, "RappiPay Compañía de Financiamiento"]]),
    ...pdfRow(755, [[40, "Número de cuenta: 100020009012"]]),
    ...pdfRow(738, [[40, "Extracto de cuenta generado el 01 Dic. 2026"]]),
    ...pdfRow(722, [[40, "Período: 01 Nov - 30 Nov (30 días)"]]),
    ...pdfRow(660, [[315, "Saldo anterior"], [523, "$150.00"]]),
    ...pdfRow(630, [[315, "Saldo al final del período"]]),
    ...pdfRow(615, [[315, "Saldo disponible"], [523, "$100.00"]]),
    ...pdfRow(600, [[315, "Saldo en bolsillos"], [523, "$50.00"]]),
    ...pdfRow(585, [[315, "Saldo en bóvedas"], [523, "$18.31"]]),
    ...pdfRow(570, [[315, "Depósito de garantía"], [523, "$0.00"]]),
    ...pdfRow(552, [[315, "Saldo total"], [523, "+$168.31"]]),
    ...pdfRow(490, [[40, "Fecha"], [120, "Descripción"], [470, "Valor"]]),
    ...pdfRow(470, [[40, "09 Nov. 2026"], [120, "Abono transferencia recibida"], [470, "+$25.00"]]),
    ...pdfRow(452, [[40, "20 Nov. 2026"], [120, "Pago comercio digital"], [470, "-$6.69"]]),
  ];

  const parsed = parsePdf(items, "rappicuenta-nov-layout-b.pdf");
  assert.equal(parsed.adapterId, "rappicuenta-pdf");
  assert.equal(parsed.accountHint, "9012");
  assert.equal(parsed.periodStart, "2026-11-01");
  assert.equal(parsed.periodEnd, "2026-11-30");
  assert.equal(parsed.openingBalanceMinor, 15000);
  assert.equal(parsed.closingBalanceMinor, 16831);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-11-09", "Abono transferencia recibida", 2500],
      ["2026-11-20", "Pago comercio digital", -669],
    ],
  );
  assertExactBalance(parsed);
});

// ---------------------------------------------------------------------------
// 4. Banco de Bogota Credit Cards (bogota-card-pdf)
// ---------------------------------------------------------------------------

function bdbCardSummary({ billingDate = "30/09/2026", dueDate = "23/10/2026", cardLast4 = "4321", values }) {
  const [opening, credits, purchases, advances, interest, lateInterest, other, closing] = values;
  return [
    ...pdfRow(754, [[40, "Extracto Tarjeta Crédito"], [360, "Nro. 2026093099CD"]]),
    ...pdfRow(738, [[40, "Banco de Bogotá"], [360, `Tarjeta Número: **** **** **** ${cardLast4}`]]),
    ...pdfRow(649, [[393, "Fecha Facturación"], [490, "FECHA LÍMITE DE PAGO"]]),
    ...pdfRow(636, [[406, billingDate, 0, 36], [508, dueDate, 0, 36]]),
    ...pdfRow(374, [[42, "PAGO MÍNIMO"], [229, "PAGO TOTAL"]]),
    ...pdfRow(360, [[42, "Saldo Anterior"], [143, "100"], [230, "Saldo Anterior"], [470, opening]]),
    ...pdfRow(346, [[230, "- Pagos y Créditos"], [470, credits]]),
    ...pdfRow(332, [[230, "+ Compras"], [470, purchases]]),
    ...pdfRow(318, [[230, "+ Avances"], [470, advances]]),
    ...pdfRow(305, [[230, "+ Intereses Corrientes (2)"], [470, interest]]),
    ...pdfRow(292, [[230, "+ Intereses de Mora (2)"], [470, lateInterest]]),
    ...pdfRow(279, [[230, "+ Otros cargos y débitos (3)"], [470, other]]),
    ...pdfRow(266, [[42, "= Pago Mínimo"], [143, "100"], [230, "= Pago Total"], [470, closing]]),
    ...pdfRow(230, [[31, "Utilizaciones del Periodo"]]),
    ...pdfRow(215, [[31, "Comprobante"], [75, "Descripción"], [206, "Fecha Transacción"], [266, "Fecha Proceso"],
      [330, "Plazo Original"], [370, "Valor Original"], [415, "Tasa Original E.A."], [454, "Valor Cuota Mes"],
      [511, "Cuotas Pendientes"], [554, "Saldo Pendiente"]]),
  ];
}

function bdbCardRow(y, receipt, desc, txDate, procDate, term, orig, monthly, rem, bal) {
  return pdfRow(y, [
    [31, receipt, 0, 25],
    [65, desc, 0, 117],
    [192, txDate, 0, 39],
    [233, procDate, 0, 38],
    [305, term, 0, 8],
    [349, orig, 0, 28],
    [403, "28.559", 0, 22],
    [450, monthly, 0, 28],
    [507, rem, 0, 8],
    [553, bal, 0, 28],
  ]);
}

test("Banco de Bogotá TC stays COP with USD sub-rows, merges wrapped ANULACION as inflow, skips Plazo 36 / Pendientes 34, reconciles ±$1 COP rounding, and extracts stable card last4", () => {
  // Opening: 1,000,000
  // Kept rows:
  //   - International purchase: -32,000 (USD 7.83 sub-row below it)
  //   - New 36-installment purchase (Pendientes=35): -360,000
  //   - New 36-installment paid off immediately (Pendientes=00): -40,000
  //   - Wrapped 2-line ANULACION COMPRA MERCADO / PAGO*FC: +235,600 (inflow)
  //   - Intereses corrientes printed: 15,000
  // Exact computed debt = 1,000,000 + 32,000 + 360,000 + 40,000 - 235,600 + 15,000 = 1,211,400
  // Printed Pago Total rounded by bank by +1 COP -> 1,211,401 (discrepancy = -100 minor units)
  const items = [
    ...bdbCardSummary({
      billingDate: "30/09/2026",
      dueDate: "23/10/2026",
      cardLast4: "4321",
      values: ["1,000,000", "235,600", "432,000", "0", "15,000", "0", "0", "1,211,401"],
    }),
    // Historical multi-installment on 31/08/2026 (Plazo=36, Pendientes=34) -> MUST SKIP
    ...bdbCardRow(195, "00101", "COMPRA HISTORICA AGOSTO", "31/08/2026", "31/08/2026", "36", "500,000", "13,889", "34", "472,222"),
    // International purchase + USD 7.83 detail sub-row -> MUST STAY COP and ignore sub-row
    ...bdbCardRow(175, "00102", "CLOUD SERVICE INTL", "04/09/2026", "05/09/2026", "01", "32,000", "32,000", "00", "0"),
    ...pdfRow(166, [[31, "00102", 0, 25], [65, "USD", 0, 20], [100, "7.83", 0, 20], [403, "0.000", 0, 20]]),
    // New 36-installment purchase (Pendientes=35) -> MUST KEEP
    ...bdbCardRow(148, "00103", "COMPRA EQUIPO 36C", "10/09/2026", "11/09/2026", "36", "360,000", "10,000", "35", "350,000"),
    // New 36-installment purchase paid off immediately (Pendientes=00) -> MUST KEEP
    ...bdbCardRow(132, "00104", "COMPRA PAGADA INMEDIATA", "12/09/2026", "12/09/2026", "36", "40,000", "40,000", "00", "0"),
    // Vertically centered 2-line wrapped ANULACION (y=114 + y=110 anchor + y=106) -> inflow +235,600
    ...pdfRow(114, [[65, "ANULACION COMPRA MERCADO", 0, 115]]),
    ...pdfRow(110, [
      [31, "00105", 0, 25],
      [192, "13/09/2026", 0, 39],
      [233, "19/09/2026", 0, 38],
      [305, "00", 0, 8],
      [349, "235,600", 0, 28],
    ]),
    ...pdfRow(106, [[65, "PAGO*FC", 0, 50]]),
    ...pdfRow(80, [[40, "FIN MOVIMIENTOS"]]),
  ];

  const parsed = parsePdf(items, "bdb-tc-sep-2026.pdf");
  assert.equal(parsed.adapterId, "bogota-card-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.accountHint, "4321");
  assert.equal(parsed.openingBalanceMinor, -100000000);
  assert.equal(parsed.closingBalanceMinor, -121140100);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind]),
    [
      ["2026-09-05", "CLOUD SERVICE INTL", -3200000, "expense"],
      ["2026-09-11", "COMPRA EQUIPO 36C", -36000000, "expense"],
      ["2026-09-12", "COMPRA PAGADA INMEDIATA", -4000000, "expense"],
      ["2026-09-19", "ANULACION COMPRA MERCADO PAGO*FC", 23560000, "income"],
      ["2026-09-30", "Intereses corrientes", -1500100, "fee_or_tax"],
    ],
  );
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /peso rounding/i);
  assertExactBalance(parsed);
});

// ---------------------------------------------------------------------------
// 5. GuamaCard (guama-card-pdf): Debito automatico inflow + wrapped 2-line merchant
// ---------------------------------------------------------------------------

test("GuamaCard classifies Débito automático as inflow and merges wrapped STEAMGAMES.C / OM merchant names", () => {
  const items = [
    ...pdfRow(755, [[40, "Resumen del periodo"]]),
    ...pdfRow(585, [[55, "Dirección"], [239, "Tarjetas"], [399, "Periodo Facturado"]]),
    ...pdfRow(564, [[55, "DIRECCIÓN DE EJEMPLO"], [239, "**** 8888"], [399, "01 ago, 2026 - 31 ago, 2026"]]),
    ...pdfRow(708, [[40, "Deuda del mes"], [230, "$120.000"]]),
    ...pdfRow(685, [[40, "Deuda de próximos meses"], [230, "$0"]]),
    ...pdfRow(315, [[41, "Pago Mínimo"], [248, "$25.000"]]),
    ...pdfRow(264, [[41, "Deuda Total"], [291, "$120.000"]]),
    ...pdfRow(615, [[33, "Fecha"], [85, "Descripción"], [165, "Valor"], [231, "Cuotas"], [275, "Valor Cuota"]], 2),
    // Upper fragment 11px above anchor (y=596) + inline continuation on anchor (y=585)
    ...pdfRow(596, [[85, "STEAMGAMES.C"]], 2),
    ...pdfRow(585, [[33, "14 ago 2026"], [85, "OM 42519"], [165, "$120.000"], [231, "1"], [275, "$120.000"]], 2),
    // Auto-debit payment row (no Cuotas / Deuda Total columns) -> MUST be inflow (+amount)
    ...pdfRow(550, [[33, "20 ago 2026"], [85, "Débito automático"], [165, "$250.000"], [275, "$0"]], 2),
  ];

  const parsed = parsePdf(items, "guama-ago-2026.pdf");
  assert.equal(parsed.adapterId, "guama-card-pdf");
  assert.equal(parsed.periodStart, "2026-08-01");
  assert.equal(parsed.periodEnd, "2026-08-31");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind]),
    [
      ["2026-08-14", "STEAMGAMES.COM 42519", -12000000, "expense"],
      ["2026-08-20", "Débito automático", 25000000, "card_payment"],
    ],
  );
});

// ---------------------------------------------------------------------------
// 6. Nequi (nequi-pdf): left-column Saldo actual + period header + Bancolombia footer guard
// ---------------------------------------------------------------------------

test("Nequi extracts left-column Saldo actual alongside Retefuente, parses full period, and resists Bancolombia footer hijack", () => {
  const items = [
    ...pdfRow(780, [[61, "Estado de cuenta"]]),
    ...pdfRow(760, [[61, "para el período de: 2026/01/01 a 2026/01/31"]]),
    ...pdfRow(725, [[61, "Saldo anterior"], [217, "$10,000.00"], [330, "Total abonos"], [508, "$4,133.04"]]),
    // Retefuente $0.00 sits on the exact same line (x=508) as Saldo actual (x=61 / x=217)!
    ...pdfRow(710, [[61, "Saldo actual"], [217, "$4,133.04"], [330, "Retefuente"], [508, "$0.00"]]),
    ...pdfRow(660, [[61, "05/01/2026"], [130, "Transferencia a Cuenta Nu"], [380, "-$10,000.00"], [480, "$0.00"]]),
    ...pdfRow(640, [[61, "18/01/2026"], [130, "Recarga desde Bancolombia"], [380, "+$4,133.04"], [480, "$4,133.04"]]),
    ...pdfRow(100, [[61, "Nequi es una línea de negocio de Bancolombia S.A."]]),
  ];

  const parsed = parsePdf(items, "nequi-ene-2026.pdf");
  assert.equal(parsed.adapterId, "nequi-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.periodStart, "2026-01-01");
  assert.equal(parsed.periodEnd, "2026-01-31");
  assert.equal(parsed.openingBalanceMinor, 1000000);
  assert.equal(parsed.closingBalanceMinor, 413304);
  assert.equal(parsed.rows.length, 2);
  assertExactBalance(parsed);
});

// ---------------------------------------------------------------------------
// 7. Global66 active COP rounding + Bancolombia Sucursal Virtual Personas export
// ---------------------------------------------------------------------------

test("Global66 active COP monthly statement matches global66-pdf and reconciles -$0.48 peso rounding cleanly", () => {
  const items = [
    ...pdfRow(780, [[32, "EXTRACTO MENSUAL DE MOVIMIENTOS"], [350, "Global Colombia 81 S.A."]]),
    ...pdfRow(755, [[32, "Inicio de período:"], [150, "01/03/2026"], [290, "Final de período:"], [410, "31/03/2026"]]),
    ...pdfRow(735, [[32, "Saldo al inicio del período"], [290, "Saldo al final del período"]]),
    ...pdfRow(722, [[32, "$0.00"], [290, "$36,226.52"]]),
    ...pdfRow(660, [
      [33, "Fecha"], [100, "Descripción"], [305, "Débito"], [405, "Abono"], [505, "Saldo"],
    ]),
    ...pdfRow(640, [
      [33, "2026-03-14"], [100, "Conversión de divisas"], [405, "$36,227"], [505, "$36,226.52"],
    ]),
    ...pdfRow(620, [[100, "Totales"], [305, "$0.00"], [405, "$36,226.52"], [505, "$36,226.52"]]),
  ];

  const parsed = parsePdf(items, "global66-mar-2026-cop.pdf");
  assert.equal(parsed.adapterId, "global66-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.periodStart, "2026-03-01");
  assert.equal(parsed.periodEnd, "2026-03-31");
  assert.equal(parsed.openingBalanceMinor, 0);
  assert.equal(parsed.closingBalanceMinor, 3622652);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-03-14", "Conversión de divisas", 3622700],
      ["2026-03-31", "Ajuste redondeo centavos Global66", -48],
    ],
  );
  assert.deepEqual(parsed.warnings, []);
  assertExactBalance(parsed);
});

test("Bancolombia Sucursal Virtual Personas (Movimientos: Cuentas) matches bancolombia-pdf, merges wrapped lines, extracts accountHint, and keeps null balances", () => {
  const items = [
    ...pdfRow(780, [[35, "Sucursal Virtual Personas"]]),
    ...pdfRow(760, [[35, "Movimientos: Cuentas"], [260, "Ahorros 154 - 000010 - 01"]]),
    ...pdfRow(730, [[35, "Fecha"], [135, "Descripción"], [340, "Referencia"], [450, "Valor"]]),
    ...pdfRow(700, [[35, "30/11/2026"], [135, "COMPRA INTL EA"], [340, "null"], [445, "-"], [450, "$\u00a029.100,00"]]),
    ...pdfRow(686, [[135, "*ELECTRONIC ART"]]),
    ...pdfRow(660, [[35, "30/11/2026"], [135, "ABONO INTERESES"], [340, "undefined"], [450, "$\u00a0150,25"]]),
  ];

  const parsed = parsePdf(items, "bancolombia-online-nov-2026.pdf");
  assert.equal(parsed.adapterId, "bancolombia-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.accountHint, "1001");
  assert.equal(parsed.openingBalanceMinor, null);
  assert.equal(parsed.closingBalanceMinor, null);
  assert.equal(parsed.periodStart, "2026-11-30");
  assert.equal(parsed.periodEnd, "2026-11-30");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind]),
    [
      ["2026-11-30", "COMPRA INTL EA *ELECTRONIC ART", -2910000, "expense"],
      ["2026-11-30", "ABONO INTERESES", 15025, "income"],
    ],
  );
  assert.equal(evaluateMathGate(parsed).status, "unavailable");
});

test("ISTQB boundaries: BdB >= $3 COP discrepancy and Global66 > $1/row discrepancy fail Math Gate, and BdB AJUSTE INTERES CREDITO reconciles $1 rounding", () => {
  // 1. BdB: $3 COP (300 minor) discrepancy must NOT be masked as peso rounding
  const bdbLargeDiff = parsePdf([
    ...bdbCardSummary({
      billingDate: "30/09/2026",
      cardLast4: "4321",
      values: ["100,000", "0", "50,000", "0", "10,000", "0", "0", "160,003"],
    }),
    ...bdbCardRow(175, "00201", "COMPRA TEST", "04/09/2026", "05/09/2026", "01", "50,000", "50,000", "00", "0"),
    ...pdfRow(140, [[40, "FIN MOVIMIENTOS"]]),
  ], "bdb-large-diff.pdf");
  const bdbGate = evaluateMathGate(bdbLargeDiff);
  assert.equal(bdbGate.status, "failed");
  assert.equal(bdbGate.discrepancyMinor, -300);

  // 2. BdB: AJUSTE INTERES CREDITO (with Intereses Corrientes = 0) reconciles +$1 COP rounding via Redondeo intereses extracto
  const bdbAjuste = parsePdf([
    ...bdbCardSummary({
      billingDate: "30/09/2026",
      cardLast4: "4321",
      values: ["100,000", "5,000", "0", "0", "0", "0", "0", "94,999"],
    }),
    ...bdbCardRow(175, "00202", "AJUSTE INTERES CREDITO", "15/09/2026", "15/09/2026", "00", "5,000", "0", "00", "0"),
    ...pdfRow(140, [[40, "FIN MOVIMIENTOS"]]),
  ], "bdb-ajuste-rounding.pdf");
  assert.equal(bdbAjuste.rows.some((r) => r.description === "Redondeo intereses extracto" && r.amountMinor === 100), true);
  assertExactBalance(bdbAjuste);

  // 3. Global66: $5 COP (500 minor) discrepancy on 1 rounded row must NOT be masked
  const g66LargeDiff = parsePdf([
    ...pdfRow(780, [[32, "EXTRACTO MENSUAL DE MOVIMIENTOS"], [350, "Global Colombia 81 S.A."]]),
    ...pdfRow(755, [[32, "Inicio de período:"], [150, "01/03/2026"], [290, "Final de período:"], [410, "31/03/2026"]]),
    ...pdfRow(735, [[32, "Saldo al inicio del período"], [290, "Saldo al final del período"]]),
    ...pdfRow(722, [[32, "$0.00"], [290, "$36,232.00"]]),
    ...pdfRow(660, [[33, "Fecha"], [100, "Descripción"], [305, "Débito"], [405, "Abono"], [505, "Saldo"]]),
    ...pdfRow(640, [[33, "2026-03-14"], [100, "Conversión de divisas"], [405, "$36,227"], [505, "$36,227"]]),
  ], "global66-large-diff.pdf");
  const g66Gate = evaluateMathGate(g66LargeDiff);
  assert.equal(g66Gate.status, "failed");
  assert.equal(g66Gate.discrepancyMinor, 500);
});

// ---------------------------------------------------------------------------
// Final-12 Audit Fixes: RappiCuenta, RappiCard, BdB TC, Global66, Bancolombia
// ---------------------------------------------------------------------------

test("RappiCuenta captures right-aligned 6-7 digit amounts (x=503 under Valor x=528) without leaking amounts into description", () => {
  const items = [
    ...pdfRow(780, [[40, "Extracto de tu RappiCuenta"], [350, "RappiPay Compañía de Financiamiento"]]),
    ...pdfRow(755, [[40, "Número de cuenta: 100020007777"]]),
    ...pdfRow(738, [[40, "Extracto de cuenta generado el 02 Dic. 2026"]]),
    ...pdfRow(722, [[40, "Período: 01 Nov - 30 Nov (30 días)"]]),
    ...pdfRow(660, [[315, "Saldo anterior"], [523, "$100,000.00"]]),
    ...pdfRow(630, [[315, "Saldo al final del período"]]),
    ...pdfRow(600, [[315, "Saldo total"], [523, "+$15,500.00"]]),
    ...pdfRow(510, [[40, "Fecha"], [125, "Descripción"], [528, "Valor"]]),
    ...pdfRow(490, [[40, "05 Nov. 2026"], [125, "Transferencia recibida PSE"], [503, "+$200,000.00"]]),
    ...pdfRow(472, [[40, "12 Nov. 2026"], [125, "Pago de RappiCard"], [508, "-$50,000.00"]]),
    ...pdfRow(454, [[40, "18 Nov. 2026"], [125, "Pago comercio mayorista"], [503, "-$234,500.00"]]),
  ];

  const parsed = parsePdf(items, "rappicuenta-right-aligned.pdf");
  assert.equal(parsed.adapterId, "rappicuenta-pdf");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-11-05", "Transferencia recibida PSE", 20000000],
      ["2026-11-12", "Pago de RappiCard", -5000000],
      ["2026-11-18", "Pago comercio mayorista", -23450000],
    ],
  );
  assert.equal(parsed.rows.every((r) => !/\$/.test(r.description)), true);
  assertExactBalance(parsed);
});

test("RappiCard skips pre-period N/A paid-off rows and does not double-count itemized COSTO TRANSACCIONAL / 4 X 1000 Otros cargos", () => {
  const items = [
    ...pdfRow(780, [[35, "Extracto de tarjeta de crédito"], [350, "RappiCard · Davivienda S.A."]]),
    ...pdfRow(755, [[35, "Número de tarjeta Física: **** 6006"]]),
    ...pdfRow(735, [[35, "Periodo facturado"], [160, "Desde 21 ene 2026"], [290, "Hasta 19 feb 2026"]]),
    ...pdfRow(620, [[310, "Detalle pago total"]]),
    ...pdfRow(605, [[310, "Saldo periodo anterior"], [480, "$200.000,00"]]),
    ...pdfRow(590, [[310, "Consumos del mes"], [480, "$40.000,00"]]),
    ...pdfRow(575, [[310, "Intereses corrientes"], [480, "$0,00"]]),
    ...pdfRow(560, [[310, "Otros cargos"], [480, "$7.843,20"]]),
    ...pdfRow(545, [[310, "Pago total"], [480, "$247.843,20"]]),
    ...pdfRow(500, [[35, "Detalle de transacciones"]]),
    ...pdfRow(485, [
      [35, "Tarjeta"], [85, "Fecha"], [150, "Descripción"],
      [295, "Valor transacción"], [375, "Capital facturado del periodo"], [445, "Cuotas"], [505, "Capital pendiente"],
    ]),
    // Pre-period N/A paid-off carryovers -> MUST SKIP
    ...pdfRow(465, [[35, "6006"], [85, "2025-11-15"], [150, "AVANCE DIGITAL"], [295, "$500.000,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    ...pdfRow(450, [[35, "6006"], [85, "2025-12-20"], [150, "AJUSTE COMPRA PAGO MIN ALTERNO"], [295, "$120.000,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    // 1-day settlement-lag purchase with nonzero Capital facturado -> MUST KEEP
    ...pdfRow(435, [[35, "6006"], [85, "2026-01-20"], [150, "SUPERMERCADO LOCAL"], [295, "$40.000,00"], [375, "$40.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
    // Itemized Otros cargos (Tarjeta = "-", Cuotas = "N/A") totaling $7.843,20 -> MUST NOT double-post synthetic Otros cargos
    ...pdfRow(420, [[35, "-"], [85, "2026-02-02"], [150, "COSTO TRANSACCIONAL"], [295, "$6.500,00"], [375, "$6.500,00"], [445, "N/A"], [505, "$0,00"]]),
    ...pdfRow(405, [[35, "-"], [85, "2026-02-10"], [150, "4 X 1000 SALDO FAVOR"], [295, "$1.343,20"], [375, "$1.343,20"], [445, "N/A"], [505, "$0,00"]]),
  ];

  const parsed = parsePdf(items, "rappicard-otros-cargos.pdf");
  assert.equal(parsed.adapterId, "rappi-card-pdf");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor, r.suggestedKind, r.suggestedCategorySlug]),
    [
      ["2026-01-20", "SUPERMERCADO LOCAL", -4000000, "expense", "food"],
      ["2026-02-02", "COSTO TRANSACCIONAL", -650000, "fee_or_tax", "finance_charges"],
      ["2026-02-10", "4 X 1000 SALDO FAVOR", -134320, "fee_or_tax", "gmf"],
    ],
  );
  assertExactBalance(parsed);
});

test("Banco de Bogotá TC reconciles unitemized credit in Pagos y Créditos plus ±1 COP peso rounding", () => {
  // Opening: 500,000; Purchases: 120,000 (matches itemized 100%);
  // Printed Pagos y Creditos: 265,800 (itemized payment 200,000 + unitemized reversal 65,800);
  // Interest: 10,000; Closing: 364,201 (+1 COP bank peso rounding)
  const items = [
    ...bdbCardSummary({
      billingDate: "30/06/2026",
      dueDate: "23/07/2026",
      cardLast4: "4321",
      values: ["500,000", "265,800", "120,000", "0", "10,000", "0", "0", "364,201"],
    }),
    ...bdbCardRow(175, "00301", "COMPRA COMERCIO JUNIO", "05/06/2026", "06/06/2026", "01", "120,000", "120,000", "00", "0"),
    ...bdbCardRow(155, "00302", "PAGO T.CREDITO POR CANAL DIGITAL", "15/06/2026", "16/06/2026", "00", "200,000", "0", "00", "0"),
    ...pdfRow(130, [[40, "FIN MOVIMIENTOS"]]),
  ];

  const parsed = parsePdf(items, "bdb-tc-jun-unitemized.pdf");
  assert.equal(parsed.adapterId, "bogota-card-pdf");
  assert.equal(
    parsed.rows.some(
      (r) =>
        r.bookingDate === "2026-06-30" &&
        r.description === "Abono o reversión no detallada en extracto" &&
        r.amountMinor === 6580000,
    ),
    true,
  );
  assert.equal(parsed.warnings.some((w) => /unitemized credit/i.test(w)), true);
  assertExactBalance(parsed);
});

test("Global66 active COP PDF with timestamps and left-shifted Cargo/Abono/Saldo columns matches global66-pdf and passes Math Gate", () => {
  const items = [
    ...pdfRow(780, [[32, "EXTRACTO MENSUAL DE MOVIMIENTOS"], [350, "Global Colombia 81 S.A."]]),
    ...pdfRow(755, [[32, "Desde:"], [90, "01-Ene-2026"], [260, "Hasta:"], [320, "31-Ene-2026"]]),
    ...pdfRow(735, [[32, "Inicio de período:"], [290, "Final de período:"]]),
    ...pdfRow(722, [[32, "$10,000.00"], [290, "$36,226.52"]]),
    // Right-aligned values sit ~13px left of headers: Cargo x=408 (hdr 421), Abono x=472 (hdr 484), Saldo x=536 (hdr 550)
    ...pdfRow(660, [
      [33, "Fecha"], [115, "Descripción"], [340, "Movimiento"],
      [421, "Cargo", 0, 24], [484, "Abono", 0, 26], [550, "Saldo", 0, 24],
    ]),
    ...pdfRow(640, [
      [33, "2026-01-10 08:15:22"], [115, "Transferencia recibida"], [340, "Abono"],
      [472, "$36,227"], [536, "$46,226.52"],
    ]),
    ...pdfRow(620, [
      [33, "2026-01-18 14:30:05"], [115, "Compra comercio local"], [340, "Cargo"],
      [408, "$10,000"], [536, "$36,226.52"],
    ]),
    ...pdfRow(600, [[115, "Totales"], [408, "$10,000.00"], [472, "$36,226.52"], [536, "$36,226.52"]]),
  ];

  const parsed = parsePdf(items, "global66-ene-2026-cop.pdf");
  assert.equal(parsed.adapterId, "global66-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.periodStart, "2026-01-01");
  assert.equal(parsed.periodEnd, "2026-01-31");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-01-10", "Transferencia recibida", 3622700],
      ["2026-01-18", "Compra comercio local", -1000000],
      ["2026-01-31", "Ajuste redondeo centavos Global66", -48],
    ],
  );
  assertExactBalance(parsed);
});

test("Bancolombia online export accountHint matches quarterly PDF export accountHint", () => {
  const online = parsePdf([
    ...pdfRow(780, [[35, "Sucursal Virtual Personas"]]),
    ...pdfRow(760, [[35, "Movimientos: Cuentas"], [260, "Ahorros 154 - 000010 - 01"]]),
    ...pdfRow(730, [[35, "Fecha"], [135, "Descripción"], [340, "Referencia"], [450, "Valor"]]),
    ...pdfRow(700, [[35, "30/11/2026"], [135, "COMPRA LOCAL"], [340, "null"], [450, "-$10.000,00"]]),
  ], "bancolombia-online.pdf");

  const quarterly = parsePdf([
    ...pdfRow(780, [[25, "Bancolombia"], [300, "ESTADO DE CUENTA"]]),
    ...pdfRow(760, [[25, "DESDE"], [120, "HASTA"], [220, "TIPO CUENTA"], [340, "NRO CUENTA"]]),
    ...pdfRow(748, [[25, "2026/06/30"], [120, "2026/09/30"], [220, "CUENTA DE AHORROS"], [340, "15400001001"]]),
    ...pdfRow(730, [[25, "SALDO ANTERIOR"], [170, "TOTAL ABONOS"], [300, "TOTAL CARGOS"], [440, "SALDO ACTUAL"]]),
    ...pdfRow(718, [[25, "100.00"], [170, "10.00"], [300, "0.00"], [440, "110.00"]]),
    ...pdfRow(700, [[25, "FECHA"], [145, "DESCRIPCIÓN"], [280, "SUCURSAL"], [370, "DCTO."], [440, "VALOR"], [530, "SALDO"]]),
    ...pdfRow(680, [[25, "15/07"], [85, "ABONO INTERESES"], [280, "CALI"], [440, "10.00"], [530, "110.00"]]),
  ], "bancolombia-quarterly.pdf");

  assert.equal(online.adapterId, "bancolombia-pdf");
  assert.equal(quarterly.adapterId, "bancolombia-pdf");
  assert.equal(online.accountHint, "1001");
  assert.equal(quarterly.accountHint, "1001");
});

// ---------------------------------------------------------------------------
// Final-2 Audit Closers: RappiCard 1-day paid-off lag, Global66 active COP, Bancolombia hint parity
// ---------------------------------------------------------------------------

test("RappiCard keeps periodStart - 1 day paid-off single-installment lag rows when needed to reconcile while dropping older pre-period rows", () => {
  // Mirrors file_082 pattern: period 2026-06-19..2026-07-20, 3 purchases on 2026-06-18
  // totaling $54.410,00 paid off mid-cycle (Capital facturado = $0,00 or Cuotas = N/A).
  // Opening: $100.000,00; 3 lag purchases: $54.410,00; in-period purchase: $20.000,00; payment: -$50.000,00;
  // Closing Pago total: $124.410,00.
  const items = [
    ...pdfRow(780, [[35, "Extracto de tarjeta de crédito"], [350, "RappiCard · Davivienda S.A."]]),
    ...pdfRow(755, [[35, "Número de tarjeta Física: **** 6006"]]),
    ...pdfRow(735, [[35, "Periodo facturado"], [160, "Desde 19 jun 2026"], [290, "Hasta 20 jul 2026"]]),
    ...pdfRow(620, [[310, "Detalle pago total"]]),
    ...pdfRow(605, [[310, "Saldo periodo anterior"], [480, "$100.000,00"]]),
    ...pdfRow(590, [[310, "Consumos del mes"], [480, "$74.410,00"]]),
    ...pdfRow(575, [[310, "Intereses corrientes"], [480, "$0,00"]]),
    ...pdfRow(560, [[310, "Pago total"], [480, "$124.410,00"]]),
    ...pdfRow(500, [[35, "Detalle de transacciones"]]),
    ...pdfRow(485, [
      [35, "Tarjeta"], [85, "Fecha"], [150, "Descripción"],
      [295, "Valor transacción"], [375, "Capital facturado del periodo"], [445, "Cuotas"], [505, "Capital pendiente"],
    ]),
    // Older pre-period paid-off rows (2026-06-16 and 2026-06-17) -> MUST STAY DROPPED
    ...pdfRow(465, [[35, "6006"], [85, "2026-06-16"], [150, "COMPRA CICLO ANTERIOR A"], [295, "$30.000,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    ...pdfRow(452, [[35, "6006"], [85, "2026-06-17"], [150, "COMPRA CICLO ANTERIOR B"], [295, "$15.000,00"], [375, "$0,00"], [445, "1 de 1"], [505, "$0,00"]]),
    // Multi-installment carryover on 2026-06-18 (1 de 6) -> MUST STAY DROPPED
    ...pdfRow(439, [[35, "6006"], [85, "2026-06-18"], [150, "COMPRA DIFERIDA 6C"], [295, "$600.000,00"], [375, "$0,00"], [445, "1 de 6"], [505, "$0,00"]]),
    // AJUSTE COMPRA carryover on 2026-06-18 -> MUST STAY DROPPED
    ...pdfRow(426, [[35, "6006"], [85, "2026-06-18"], [150, "AJUSTE COMPRA PAGO MIN"], [295, "$90.000,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    // 3 single-installment settlement-lag purchases on 2026-06-18 (periodStart - 1 day) paid off mid-cycle -> MUST KEEP
    ...pdfRow(413, [[35, "6006"], [85, "2026-06-18"], [150, "COMERCIO LAG UNO"], [295, "$20.000,00"], [375, "$0,00"], [445, "1 de 1"], [505, "$0,00"]]),
    ...pdfRow(400, [[35, "6006"], [85, "2026-06-18"], [150, "COMERCIO LAG DOS"], [295, "$14.410,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    ...pdfRow(387, [[35, "6006"], [85, "2026-06-18"], [150, "COMERCIO LAG TRES"], [295, "$20.000,00"], [375, "$0,00"], [445, "N/A"], [505, "$0,00"]]),
    // In-period purchase and payment
    ...pdfRow(370, [[35, "6006"], [85, "2026-06-25"], [150, "CAFETERIA CENTRO"], [295, "$20.000,00"], [375, "$20.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
    ...pdfRow(355, [[35, "6006"], [85, "2026-07-03"], [150, "PAGO PSE RAPPICARD"], [295, "$-50.000,00"], [375, "$-50.000,00"], [445, "1 de 1"], [505, "$0,00"]]),
  ];

  const parsed = parsePdf(items, "rappicard-lag-paid-off.pdf");
  assert.equal(parsed.adapterId, "rappi-card-pdf");
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-06-18", "COMERCIO LAG UNO", -2000000],
      ["2026-06-18", "COMERCIO LAG DOS", -1441000],
      ["2026-06-18", "COMERCIO LAG TRES", -2000000],
      ["2026-06-25", "CAFETERIA CENTRO", -2000000],
      ["2026-07-03", "PAGO PSE RAPPICARD", 5000000],
    ],
  );
  assertExactBalance(parsed);
});

test("Global66 active COP PDF with font-split accented headers, empty dash placeholders, and left-shifted values matches global66-pdf at $0", () => {
  const items = [
    ...pdfRow(780, [[32, "EXTRACTO MENSUAL DE MOVIMIENTOS"], [350, "Global Colombia 81 S.A."]]),
    ...pdfRow(755, [[32, "Desde"], [62, ":"], [74, "01-Ene-2026"], [260, "Hasta"], [290, ":"], [302, "31-Ene-2026"]]),
    ...pdfRow(735, [[32, "Saldo inicial", 0, 60], [290, "Saldo final", 0, 55]]),
    // Right-aligned balances > 20px right of label start
    ...pdfRow(720, [[66, "$0.00", 0, 26], [322, "$36,226.52", 0, 48]]),
    // Font-split accented "Descripción" header ("Descripci" + "ó" + "n") and right-aligned Cargo/Abono/Saldo
    ...pdfRow(660, [
      [33, "Fecha", 0, 26],
      [135, "Descripci", 0, 40],
      [175, "ó", 0, 5],
      [180, "n", 0, 5],
      [330, "Movimiento", 0, 48],
      [421, "Cargo", 0, 24],
      [484, "Abono", 0, 26],
      [550, "Saldo", 0, 24],
    ]),
    // Row with description starting left of centered header, "$-" empty Cargo placeholder, integer-rounded Abono $36,227
    ...pdfRow(640, [
      [33, "2026-01-14 11:22:33", 0, 74],
      [115, "Conversión de divisas", 0, 96],
      [330, "Abono", 0, 28],
      [430, "$-", 0, 12],
      [472, "$36,227", 0, 38],
      [528, "$36,226.52", 0, 46],
    ]),
    ...pdfRow(618, [[115, "Totales"], [421, "$0.00"], [472, "$36,226.52"], [528, "$36,226.52"]]),
  ];

  const parsed = parsePdf(items, "global66-active-cop-split-header.pdf");
  assert.equal(parsed.adapterId, "global66-pdf");
  assert.equal(parsed.currency, "COP");
  assert.equal(parsed.periodStart, "2026-01-01");
  assert.equal(parsed.periodEnd, "2026-01-31");
  assert.equal(parsed.openingBalanceMinor, 0);
  assert.equal(parsed.closingBalanceMinor, 3622652);
  assert.deepEqual(
    parsed.rows.map((r) => [r.bookingDate, r.description, r.amountMinor]),
    [
      ["2026-01-14", "Conversión de divisas", 3622700],
      ["2026-01-31", "Ajuste redondeo centavos Global66", -48],
    ],
  );
  assertExactBalance(parsed);
});

test("Bancolombia online accountHint unifies with quarterly export even with en-dashes, trailing dates, or stacked lines", () => {
  const onlineWithTrailingDate = parsePdf([
    ...pdfRow(780, [[35, "Sucursal Virtual Personas"]]),
    ...pdfRow(760, [[35, "Movimientos: Cuentas"], [220, "Ahorros 154 – 000010 – 01   2026/11/30"]]),
    ...pdfRow(730, [[35, "Fecha"], [135, "Descripción"], [340, "Referencia"], [450, "Valor"]]),
    ...pdfRow(700, [[35, "30/11/2026"], [135, "COMPRA LOCAL"], [340, "null"], [450, "-$10.000,00"]]),
  ], "bancolombia-online-endash.pdf");

  const onlineStacked = parsePdf([
    ...pdfRow(780, [[35, "Sucursal Virtual Personas"]]),
    ...pdfRow(764, [[35, "Movimientos: Cuentas"], [260, "Ahorros"]]),
    ...pdfRow(750, [[260, "154 - 000010 - 01"]]),
    ...pdfRow(730, [[35, "Fecha"], [135, "Descripción"], [340, "Referencia"], [450, "Valor"]]),
    ...pdfRow(700, [[35, "30/11/2026"], [135, "COMPRA LOCAL"], [340, "null"], [450, "-$10.000,00"]]),
  ], "bancolombia-online-stacked.pdf");

  assert.equal(onlineWithTrailingDate.adapterId, "bancolombia-pdf");
  assert.equal(onlineStacked.adapterId, "bancolombia-pdf");
  assert.equal(onlineWithTrailingDate.accountHint, "1001");
  assert.equal(onlineStacked.accountHint, "1001");
});
