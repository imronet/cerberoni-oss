import assert from "node:assert/strict";
import test from "node:test";
import { resolveBankBrandAccent } from "../lib/treasury/brand-accent.ts";

test("resolves Colombian institution accents across casing, accents, and brand aliases", () => {
  for (const [institution, color] of [
    ["BANCOLOMBIA", "#FDDA24"],
    [" Banco de Bogotá ", "#3B82F6"],
    ["Nequi", "#E11D8F"],
    ["Nu Colombia", "#9333EA"],
    ["Nubank", "#9333EA"],
    ["RappiCard", "#FF441F"],
    ["RappiPay", "#FF441F"],
    ["DaviPlata", "#EF4444"],
    ["Davivienda", "#EF4444"],
    ["Lulo Bank", "#A3E635"],
    ["Banco Falabella", "#84CC16"],
    ["Global66", "#14B8A6"],
    ["Global 66", "#14B8A6"],
    ["Ualá", "#FB7185"],
    ["dale!", "#F97316"],
  ]) {
    assert.equal(resolveBankBrandAccent(institution, "Ahorros"), color, institution);
  }
});

test("prefers the institution accent and falls back to matching the account name", () => {
  assert.equal(resolveBankBrandAccent("Bancolombia", "Nu backup"), "#FDDA24");
  assert.equal(resolveBankBrandAccent("", "USD - Global66"), "#14B8A6");
  assert.equal(resolveBankBrandAccent("Otra institución", "Tarjeta Ualá"), "#FB7185");
});

test("uses the default accent when neither field matches a brand", () => {
  assert.equal(resolveBankBrandAccent("", ""), "#EDE9DD");
  assert.equal(resolveBankBrandAccent("Cuenta nueva", "Scotiabank Colpatria"), "#EDE9DD");
});
