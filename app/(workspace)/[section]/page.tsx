export const dynamicParams = false;

// The shared workspace layout renders each section; this list defines the static routes.
export function generateStaticParams() {
  return ["chat", "media", "musica", "actividad", "tesoreria", "ajustes"].map((section) => ({ section }));
}

export default function SectionPage() { return null; }
