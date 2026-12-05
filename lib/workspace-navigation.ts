export const SECTIONS = {
  chat: { name: "Chat", path: "/chat" },
  media: { name: "Media", path: "/media" },
  music: { name: "Música", path: "/musica" },
  activity: { name: "Actividad", path: "/actividad" },
  treasury: { name: "Tesorería", path: "/tesoreria" },
  settings: { name: "Ajustes", path: "/ajustes" },
} as const;

export type Section = keyof typeof SECTIONS;

export const MEDIA_VIEWS = {
  explore: { name: "Explorar", path: "/media" },
  library: { name: "Biblioteca", path: "/media/biblioteca" },
} as const;

export const TREASURY_VIEWS = {
  vault: { name: "Bóveda", path: "/tesoreria" },
  ledger: { name: "Libro Mayor", path: "/tesoreria/libro-mayor" },
  memory: { name: "Memoria", path: "/tesoreria/memoria" },
} as const;

export const SETTINGS_TABS = {
  general: { name: "General", path: "/ajustes" },
  telegram: { name: "Telegram", path: "/ajustes/telegram" },
  cinema: { name: "The Cinema", path: "/ajustes/the-cinema" },
  muse: { name: "The Muse", path: "/ajustes/the-muse" },
  admin: { name: "Administración", path: "/ajustes/administracion" },
} as const;

export function sectionForPath(path: string) {
  return (Object.keys(SECTIONS) as Section[]).find((section) => {
    const prefix = SECTIONS[section].path;
    return path === prefix || path.startsWith(prefix + "/");
  });
}

export function allowedSettingsTabs(access: { canCinema: boolean; canMusic: boolean; isAdmin: boolean }) {
  return [
    SETTINGS_TABS.general,
    ...(access.canMusic ? [SETTINGS_TABS.telegram] : []),
    ...(access.canCinema ? [SETTINGS_TABS.cinema] : []),
    ...(access.canMusic ? [SETTINGS_TABS.muse] : []),
    ...(access.isAdmin ? [SETTINGS_TABS.admin] : []),
  ];
}

export function settingsTabForPath(path: string, access: { canCinema: boolean; canMusic: boolean; isAdmin: boolean }) {
  const tabs = allowedSettingsTabs(access);
  return tabs.find((tab) => tab.path === path) ?? SETTINGS_TABS.general;
}
