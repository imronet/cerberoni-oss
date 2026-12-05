# The Sentinel · Cloudflare Email Worker

**Español** · [English](README.en.md)

1. Aplica la migración de Treasury 05 en Supabase y conserva el esquema `treasury` fuera de PostgREST. Configura `SUPABASE_SERVICE_ROLE_KEY` y `TREASURY_SENTINEL_EMAIL_HMAC_SECRET` en Vercel. Vuelve a desplegar la aplicación para activar los cambios. [Guía de Treasury](../../docs/treasury.md)
2. Desde este directorio ejecuta `pnpm install --frozen-lockfile`. Ajusta `CERBERONI_WEBHOOK_URL` en `wrangler.toml` si usas otro dominio. Configura en Cloudflare el mismo secreto que configuraste en Vercel y despliega el Worker.

   ```sh
   pnpm exec wrangler secret put SENTINEL_HMAC_SECRET
   pnpm exec wrangler deploy
   ```

3. En Cloudflare Email Routing, crea una dirección dedicada para las alertas y elige **Send to a Worker** como destino. En Gmail, verifica primero la dirección de reenvío. Si la verificación requiere un código, hazla con el destino de reenvío temporal a un buzón que controles y después cambia el destino al Worker.
4. Crea filtros de Gmail para los remitentes y asuntos de alertas de compra, pago, retiro o transferencia. Reenvía solo alertas de movimientos y excluye mensajes de autenticación y recuperación de cuenta. Envía una alerta de prueba sin datos personales y comprueba que aparezca en The Sentinel, en el Libro Mayor.

En Cloudflare Workers Builds, configura `workers/treasury-email-sentinel` como directorio raíz, `pnpm exec tsc --noEmit` como comando de compilación y `pnpm exec wrangler deploy` como comando de despliegue. El Worker instala sus dependencias con `pnpm install --frozen-lockfile` y su propio archivo `pnpm-lock.yaml`.

El Worker acepta correos HTML bancarios de hasta 10 MB en crudo, descarta adjuntos, estilos e imágenes base64 antes de acotar el texto plano reenviado a 4.000 caracteres. Cloudflare y Vercel podan los pies bancarios de seguridad/soporte/promoción antes de evaluar Anti-OTP (con reglas contextuales para `token`/`pin`) y descartan temprano alertas rechazadas (`dropped_declined`) y avisos operativos sin importe (`dropped_non_transactional`). Los mensajes con códigos de autenticación siguen bloqueándose.

Workers Logs conserva un resultado estructurado por mensaje procesado. Los registros automáticos de invocación están desactivados porque los metadatos de correo pueden contener direcciones del sobre. Filtra por `outcome` para ver descartes, errores de configuración o red y entregas. Las respuestas fuera del rango HTTP 2xx se reportan a Email Routing con el código de estado, incluidas las redirecciones. Las respuestas exitosas registran un estado conocido del webhook cuando está disponible.
