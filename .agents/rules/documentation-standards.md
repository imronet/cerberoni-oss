---
trigger: glob
globs: "*.md, docs/**/*.md, .agents/**/*.md"
description: "Estándar de documentación en tres niveles (usuario, arquitectura técnica y gobierno agéntico) para CERBERONI."
---

# Estándar de documentación de CERBERONI

Toda actualización de documentación en este repositorio debe seguir esta estructura en tres niveles y evitar la proliferación de archivos `.md` redundantes.

## 1. Los tres niveles de documentación

### Nivel 1 — Cara al usuario (`README.md` y guías de activación/uso)
- **Audiencia:** personas no técnicas, invitados o lectores externos si el repositorio se hace público.
- **Tono y marca:** redacción clara, cercana y directa en español, alineada con `lib/branding.ts` y la identidad **Mythic Signal 02** (*All workflows kneel. (Eventually.)* / *Inteligencia donde hace falta. Código en todo lo demás.*).
- **Presentación visual:** encabezado limpio con el emblema del proyecto (`public/cerberoni-192.png`), tablas escaneables con ejemplos cotidianos y diagramas de alto nivel sin jerga innecesaria.

### Nivel 2 — Arquitectura y operación (`docs/architecture.md`, `docs/card-engine.md`, `docs/homeserver.md`, `docs/muse-listening-history.md`, `docs/qa.md`)
- **Audiencia:** ingenieros de software (Senior SWE) y operadores del homelab.
- **Formato:** conciso y de alta densidad útil (nunca biblias). Acompañar la explicación con diagramas Mermaid (flujos, planos, límites de confianza), tablas exactas de rutas `app/api/`, módulos `lib/`, servicios de *The Beast*, migraciones SQL e invariantes verificables.
- **Veracidad:** documentar exclusivamente lo que existe en código y SQL vivos; distinguir explícitamente las capacidades futuras cuando se mencionen.

### Nivel 3 — Gobierno agéntico (`AGENTS.md`, `.agents/rules/*.md`, `.agents/skills/*/SKILL.md`)
- **Audiencia:** agentes de código y contribuidores.
- **Formato:** reglas directas y acotadas sobre qué **SÍ** se debe hacer y qué **NO** se puede hacer (seguridad, límites de hardware, arquitectura UI, flujo Git, operación SSH, privacidad IA).
- **Mantenimiento:** actualizar de inmediato cuando un invariante cambie de estado (por ejemplo, cuando una medida de seguridad pasa de "futura" a "activa en producción").

## 2. Reglas de higiene y anti-proliferación

- **No crear `.md` innecesarios:** antes de agregar un archivo nuevo, actualizar el documento canónico del nivel correspondiente. El mapa base del repo (`README.md`, 5 guías en `docs/`, sus espejos en inglés `README.en.md` y `docs/en/*.md`, `AGENTS.md` y reglas/skills en `.agents/`) debe mantenerse compacto y coherente.
- **Espejo bilingüe ligero (`ES | EN`):** toda documentación de Nivel 1 y Nivel 2 mantiene un espejo en inglés separado (`README.en.md`, `docs/en/*.md`) enlazado con una barra `**Español** · [English](...)` en la parte superior, evitando documentos monolíticos bilingües largos. Al actualizar un documento en español, sincronizar también su espejo en inglés.
- **Versionado SemVer sincronizado:** `lib/version.ts`, `package.json` (`FE`) y los encabezados de `README.md` / `README.en.md` reflejan siempre la misma versión SemVer 2.0.0 (`FE` y `BE`).
- **No reescribir por inercia:** preservar lo que ya es claro y preciso; corregir solo secciones desfasadas, sumar nuevas capacidades y unificar estilo/enlaces.
- **Enlaces verificados:** comprobar que cada ruta relativa citada en Markdown exista realmente en el repositorio.
- **Delete-on-replace en docs y código:** eliminar referencias a scripts, instaladores o flujos retirados en el mismo PR en que se purgan del repositorio.
- **UTF-8 estricto, cero emojis y cero secretos:** prohibidos caracteres corruptos `?` en lugar de tildes o puntos medios (`·`), emojis, IPs privadas de LAN, correos ajenos, tokens, claves API o rutas con credenciales reales en cualquier documento.
- **Sincronización continua:** cuando un PR agregue un módulo, ruta API, worker, migración relevante o cambio de diseño framework-level, actualizar el documento canónico correspondiente en el mismo PR o en la siguiente pasada de documentación.
