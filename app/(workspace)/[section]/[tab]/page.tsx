export const dynamicParams = false;

export function generateStaticParams() {
  return [
    { section: "media", tab: "biblioteca" },
    { section: "tesoreria", tab: "libro-mayor" },
    { section: "tesoreria", tab: "memoria" },
    { section: "ajustes", tab: "telegram" },
    { section: "ajustes", tab: "the-cinema" },
    { section: "ajustes", tab: "the-muse" },
    { section: "ajustes", tab: "administracion" },
  ];
}

export default function TabPage() { return null; }
