import test from "node:test";
import assert from "node:assert/strict";
import {
  SETTINGS_TABS,
  allowedSettingsTabs,
  sectionForPath,
  settingsTabForPath,
} from "../lib/workspace-navigation.ts";

test("sectionForPath resolves top-level sections and nested sub-views", () => {
  assert.equal(sectionForPath("/chat"), "chat");
  assert.equal(sectionForPath("/media"), "media");
  assert.equal(sectionForPath("/media/biblioteca"), "media");
  assert.equal(sectionForPath("/tesoreria"), "treasury");
  assert.equal(sectionForPath("/tesoreria/libro-mayor"), "treasury");
  assert.equal(sectionForPath("/tesoreria/memoria"), "treasury");
  assert.equal(sectionForPath("/ajustes"), "settings");
  assert.equal(sectionForPath("/ajustes/administracion"), "settings");
  assert.equal(sectionForPath("/"), undefined);
});

test("allowedSettingsTabs filters tabs by account capabilities", () => {
  assert.deepEqual(
    allowedSettingsTabs({ canCinema: false, canMusic: false, isAdmin: false }),
    [SETTINGS_TABS.general],
  );
  assert.deepEqual(
    allowedSettingsTabs({ canCinema: true, canMusic: true, isAdmin: true }),
    [
      SETTINGS_TABS.general,
      SETTINGS_TABS.telegram,
      SETTINGS_TABS.cinema,
      SETTINGS_TABS.muse,
      SETTINGS_TABS.admin,
    ],
  );
});

test("settingsTabForPath resolves allowed sub-views and falls back to General", () => {
  assert.equal(
    settingsTabForPath("/ajustes/administracion", { canCinema: true, canMusic: true, isAdmin: true }),
    SETTINGS_TABS.admin,
  );
  assert.equal(
    settingsTabForPath("/ajustes/administracion", { canCinema: true, canMusic: true, isAdmin: false }),
    SETTINGS_TABS.general,
  );
  assert.equal(
    settingsTabForPath("/ajustes/the-cinema", { canCinema: true, canMusic: false, isAdmin: false }),
    SETTINGS_TABS.cinema,
  );
  assert.equal(
    settingsTabForPath("/ajustes/desconocido", { canCinema: true, canMusic: true, isAdmin: true }),
    SETTINGS_TABS.general,
  );
});
