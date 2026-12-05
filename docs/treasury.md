<img src="../public/cerberoni-192.png" width="56" height="56" alt="" />

**Español** · [English](en/treasury.md)

# The Inner Sanctum -> The Treasury (Slice 0 + Slice 1)

**The Treasury** es el módulo financiero privado de CERBERONI dentro de **The Inner Sanctum**. Opera bajo una arquitectura 100% determinista de **contabilidad de partida doble de solo adición (append-only)** en enteros (`BIGINT` en centavos, cero flotantes) y aislamiento estricto por propietario + Step-up MFA (`AAL2`).

---

## 1. Modelo de seguridad y defensa en profundidad (Slice 0)

- **Esquema privado `treasury`:** vive fuera de `public` y debe permanecer **excluido** de *Exposed schemas* en Supabase API. Todo privilegio sobre `treasury` y sus tablas está revocado para `public`, `anon` y `authenticated`.
- **Verificación estricta propietario + `AAL2`:**
  - `treasury.assert_owner_aal2()` exige sesión Google OAuth, cuenta activa con `is_admin = true` en `homelab_private.accounts`, JWT con `aal = 'aal2'` y factor TOTP verificado en `auth.mfa_factors`.
  - Cada tabla (`accounts`, `journal_entries`, `postings`) aplica políticas RLS `AS RESTRICTIVE` + `AS PERMISSIVE` con `owner_id = (select auth.uid())` y `(select auth.jwt() ->> 'aal') = 'aal2'`.
  - Las RPC de propietario de Treasury usan `SECURITY DEFINER`, `SET search_path = ''` y verifican `treasury.assert_owner_aal2()` antes de acceder a los datos. La RPC de solo escritura `treasury_ingest_quarantine` concede permisos de ejecución únicamente a `service_role`.
- **Guardia backend Next.js:** `requireOwnerAal2()` en [`lib/server-auth.ts`](../lib/server-auth.ts) valida firma JWT (`auth.getUser`), rol propietario (`my_access`) y `AAL2` (`treasury_check_aal2`), devolviendo `401` (`unauthenticated`), `403` (`forbidden`) o `403` (`aal2_required`) con `Cache-Control: no-store`.
- **Oculto a The Garden:** la navegación y rutas `/tesoreria`, `/tesoreria/libro-mayor` y `/tesoreria/memoria` se omiten por completo para cuentas invitadas, y la UI envuelve todo el módulo en [`InnerSanctumGate`](../app/inner-sanctum-gate.tsx) para no disparar consultas financieras hasta confirmar `AAL2`.

---

## 2. Convención contable de partida doble (Slice 1)

- **Unidades menores (`BIGINT`):** todos los montos se guardan en centavos (`amount_minor`, 2 decimales fijos). Nunca se usan flotantes.
- **Signos estrictos:**
  - **Débito = positivo (`+`)**, **Crédito = negativo (`-`)**.
  - **Activos (`asset_bank`, `asset_wallet`, `asset_cash`):** saldo positivo = dinero disponible.
  - **Pasivos (`liability_credit_card`, `liability_loan`):** saldo negativo = deuda pendiente; saldo positivo = saldo a favor. Al crear una tarjeta con deuda inicial `D > 0`, se registra `Crédito Pasivo (-D)` y `Débito Equity:OpeningBalances (+D)`.
  - **Patrimonio neto por moneda:** `SUM(asset_balances) + SUM(liability_balances)`.
  - **Utilización de tarjeta:** `max(0, -balance_minor) / credit_limit_minor`.
- **Cero doble conteo:** las transferencias (`asset <-> asset`) y pagos de tarjeta (`liability <-> asset`) tienen impacto `$0` en gastos netos. El impuesto colombiano **4x1000 (GMF)** opcional se contabiliza explícitamente en `Expense:Taxes:GMF`.
- **Regla de exención 4x1000 (Colombia):** índice único parcial `uq_treasury_accounts_single_gmf_exempt` garantiza como máximo 1 cuenta real activa exenta (350 UVT) por titular.
- **Append-only e integridad en Postgres:**
  - `trg_postings_balanced` (diferido): exige `SUM(amount_minor) = 0` por `(journal_entry_id, currency)`.
  - `trg_entry_has_postings` (diferido): exige al menos 2 postings por asiento.
  - Triggers de inmutabilidad: bloquean `DELETE` en `journal_entries` y `postings`, preservan `raw_description`, fechas, montos, monedas y legs de caja/banco/pasivo/patrimonio completamente inmutables, permiten promoción controlada en `provisional`, y habilitan únicamente reclasificación atómica de `display_name` y del leg de categoría (`expense` o `income` de la misma clase) vía RPCs protegidas `AAL2` en asientos no anulados ni reversados.
  - Índice único parcial `uq_treasury_journal_entries_reversal_of`: impide reversar un mismo asiento dos veces incluso bajo concurrencia.

---

## 3. Pasos obligatorios del operador

### Paso A — Aplicar migraciones SQL en Supabase

Ejecuta en orden en el SQL Editor de Supabase (después de `server/cerberoni/04-inner-sanctum-mfa.sql`):

1. [`server/treasury/01-inner-sanctum-schema.sql`](../server/treasury/01-inner-sanctum-schema.sql)
2. [`server/treasury/02-vault-and-ledger.sql`](../server/treasury/02-vault-and-ledger.sql)
3. [`server/treasury/03-vault-secondary-flag.sql`](../server/treasury/03-vault-secondary-flag.sql) (incremental: agrega `is_secondary` en `treasury.accounts` y la RPC `public.treasury_set_account_secondary` para el cajón colapsable de cuentas secundarias en La Bóveda)
4. [`server/treasury/04-statement-imports.sql`](../server/treasury/04-statement-imports.sql) (Slice 2: crea `treasury.statement_imports`, `treasury.active_dedup_fingerprints` para deduplicación idempotente compatible con reverso y re-importación append-only, y las RPCs `treasury_import_statement_batch`, `treasury_revert_import_batch` y `treasury_import_history`). Los PDFs cifrados se descifran 100% en RAM del navegador mediante `pdfjs-dist` (worker local); ni la contraseña ni el archivo salen del dispositivo.
5. [`server/treasury/05-sentinel-email.sql`](../server/treasury/05-sentinel-email.sql) (Slice 3A, bandeja de cuarentena y registro de dispositivos Sentinel).
6. [`server/treasury/06-sentinel-ios-and-merge.sql`](../server/treasury/06-sentinel-ios-and-merge.sql) (Tajada 3B: recepción desde iPhone, revisión de duplicados y conciliación de asientos provisionales).
7. [`server/treasury/07-ledger-cursor-and-read-paths.sql`](../server/treasury/07-ledger-cursor-and-read-paths.sql) (búsqueda sobre todo el Libro Mayor y paginación por fecha contable, fecha de creación e ID). Aplícala antes del frontend FE v2.14.1. La importación consulta directamente la fecha del último saldo inicial vigente y La Bóveda reutiliza los saldos agregados.
8. [`server/treasury/08-card-aliases-and-sentinel-coverage.sql`](../server/treasury/08-card-aliases-and-sentinel-coverage.sql) (alias privados por cuenta y cobertura de Sentinel). Aplícala antes de FE v2.15.0 y de actualizar la ruta de recepción de Wallet.
9. [`server/treasury/09-hardening-reversals-and-dedup.sql`](../server/treasury/09-hardening-reversals-and-dedup.sql) (endurecimiento contable y de Sentinel: los reversos conservan `booking_date` original, `monthly_net_expense` acota estrictamente al mes actual `< next_month`, `treasury_reverse_entry` libera `active_dedup_fingerprints`, se habilita `ios_sms`, Tier-1 exige `merchant_similarity > 0` sin sobrescribir descripciones más ricas desde `ios_wallet` y se deduce entre `ios_wallet`, `ios_push` e `ios_sms` del mismo dispositivo). Aplícala antes de FE v2.16.0 / BE v1.14.0.
10. [`server/treasury/10-sentinel-rappi-family-dedup.sql`](../server/treasury/10-sentinel-rappi-family-dedup.sql) (deduplicación cruzada para la familia emisora `RappiCard` / `RappiPay` con promoción a `RappiCard` al enriquecer y cruce entre distintos `source_kind` de `ios_sentinel` incluso entre tokens de dispositivo distintos del propietario). Aplícala antes de FE v2.18.1 / BE v1.15.1.
11. [`server/treasury/11-recategorizer-and-rules.sql`](../server/treasury/11-recategorizer-and-rules.sql) (Recategorizador determinista y reglas automáticas: columnas `raw_description` inmutable y `display_name` editable con backfill de histórico, tabla privada `treasury.categorization_rules` con RLS `AS RESTRICTIVE` propietario + `AAL2`, RPCs `treasury_reclassify_entry`, `treasury_reclassify_batch`, `treasury_categorization_rules_list`, `treasury_categorization_rule_save`, `treasury_categorization_rule_delete`, y filtro `p_uncategorized_only` en `treasury_ledger_page`). Aplícala antes de FE v2.19.0 / BE v1.16.0.
12. [`server/treasury/12-the-memory.sql`](../server/treasury/12-the-memory.sql) (Slice 4 — **The Memory**: cuentas puente ocultas `Asset:InformalReceivables` y `Liability:InformalPayables` excluidas de Bóveda y de `liquid_cash_minor`, 7 tablas privadas bajo RLS `AS RESTRICTIVE` propietario + `AAL2`, 10 RPCs atómicas de 1 salto `public.treasury_memory_*` y vínculo atómico opcional `memory_occurrence_id` en `public.treasury_sentinel_promote_with_alias`). Aplícala antes de FE v2.20.0 / BE v1.17.0.

### Paso B — Verificar que `treasury` NO esté expuesto en PostgREST

En el panel de Supabase ve a **Project Settings -> Data API -> Exposed schemas**:
- Confirma que aparezca `public` y que **`treasury` NO esté en la lista**.
- Verifica en SQL que el rol `authenticated` no tenga `USAGE` sobre `treasury`:

```sql
select has_schema_privilege('authenticated', 'treasury', 'USAGE') as exposed_to_auth,
       has_schema_privilege('anon', 'treasury', 'USAGE') as exposed_to_anon;
-- Resultado esperado: false, false
```

### Paso C — Primer respaldo cifrado (PostgreSQL 17+) y prueba de restauración

Supabase Free no ofrece respaldos automáticos. El kit vive en [`scripts/treasury-backup/`](../scripts/treasury-backup/) y transmite `pg_dump | age` (esquema `treasury`) junto con las RPCs `public.treasury_*` (`psql | age` como `.rpcs.sql.age`) directamente bajo `umask 077` sin escribir texto plano en disco. `--verify-restore` comprueba el TOC, valida las RPCs acompañantes y prepara los stubs mínimos de Supabase al probar contra `--test-db-uri`.

1. Instala `postgresql-client-17` y `age` en The Beast (o en tu máquina de respaldo):

```bash
sudo apt-get update && sudo apt-get install -y postgresql-client-17 age
```

2. Genera una llave `age` (guarda la llave privada fuera del servidor, ej. gestor de contraseñas, y deja solo la llave pública `age1...` en el servidor):

```bash
age-keygen -o treasury-backup.age.key
chmod 600 treasury-backup.age.key
```

3. Crea `/etc/cerberoni/treasury-backup.env` (`chmod 600`, nunca en Git):

```bash
TREASURY_PG_URI="postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require"
TREASURY_BACKUP_DIR="/DATA/Backups/treasury"
TREASURY_BACKUP_AGE_RECIPIENT="age1..."
TREASURY_BACKUP_RETENTION_DAYS="30"
```

4. Instala el script y el timer `systemd` en The Beast:

```bash
sudo install -m 755 scripts/treasury-backup/backup-treasury.sh /usr/local/bin/backup-treasury.sh
sudo install -m 644 scripts/treasury-backup/cerberoni-treasury-backup.service /etc/systemd/system/
sudo install -m 644 scripts/treasury-backup/cerberoni-treasury-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cerberoni-treasury-backup.timer
```

5. Corre el primer respaldo manual y verifica el volcado cifrado (incluyendo dry-run opcional en un Postgres local desechable con `--no-owner --no-acl`):

```bash
sudo systemctl start cerberoni-treasury-backup.service
sudo journalctl -u cerberoni-treasury-backup.service -n 20 --no-pager

# Verificacion del TOC (en una maquina que tenga la llave privada age):
TREASURY_BACKUP_AGE_IDENTITY=./treasury-backup.age.key \
  ./scripts/treasury-backup/backup-treasury.sh \
  --verify-restore /DATA/Backups/treasury/cerberoni-treasury-YYYYMMDDTHHMMSSZ.dump.age

# Dry-run completo contra una DB local desechable (opcional):
TREASURY_BACKUP_AGE_IDENTITY=./treasury-backup.age.key \
  ./scripts/treasury-backup/backup-treasury.sh \
  --verify-restore /DATA/Backups/treasury/cerberoni-treasury-YYYYMMDDTHHMMSSZ.dump.age \
  --test-db-uri "postgresql://postgres:postgres@127.0.0.1:5432/treasury_restore_test"
```

También puedes ejecutar exactamente el mismo script desde un workflow privado de GitHub Actions con `schedule` usando secrets (`TREASURY_PG_URI`, `TREASURY_BACKUP_AGE_RECIPIENT`) y subiendo únicamente el `.dump.age` cifrado como artefacto con retención acotada.

## Importar extractos

El importador acepta `.xls`, `.xlsx`, `.csv` y `.pdf`. Admite los extractos de ahorros de Bancolombia (XLS, XLSX, PDF y exportaciones `Movimientos: Cuentas` de Sucursal Virtual Personas), Cuenta Nu, RappiCuenta (formatos 2026 con bolsillos/bóvedas), Nequi, Lulo Bank y Banco de Bogotá (PDF). También importa los extractos mensuales y las exportaciones de movimientos de Global66 en COP, USD y EUR. Verifica los extractos de Global66, RappiCuenta y dale! que declaran un período sin movimientos y tienen saldos inicial y final iguales.

El importador también admite extractos Mastercard y Visa de Banco de Bogotá (CCA), extractos de RappiCard (Davivienda / RappiPay), facturas de GuamaCard y préstamos Libre Destino de Banco de Bogotá (LOC). Las compras y los cargos aumentan la deuda de la tarjeta, y los pagos y créditos la reducen. Selecciona la cuenta de origen de cada pago de tarjeta que incluyas. Las cuotas de movimientos de períodos anteriores se excluyen del nuevo ciclo. GuamaCard muestra la deuda final informada y deja el cuadre sin verificar cuando falta el saldo inicial.

Para un extracto Libre Destino, selecciona la cuenta de origen del pago anterior. La vista previa muestra el capital, los intereses y el detalle de cargos. El asiento reduce el capital del préstamo, debita los cargos financieros por los intereses y cargos, y acredita el pago total en la cuenta de origen.

Revisa que el saldo inicial más los movimientos coincida con el saldo final. Si el extracto identifica una moneda, la vista previa la utiliza y solo permite confirmar en una cuenta destino de esa moneda. Puedes cambiar la cuenta destino sin volver a cargar el archivo. Los archivos y las contraseñas se procesan en la memoria del navegador. Al confirmar una importación, CERBERONI envía los movimientos estructurados seleccionados y los metadatos del lote. Si el período termina antes del asiento de saldo inicial de la cuenta, el importador avisa que registrar esos movimientos cambiará los saldos de la Bóveda. Concilia desde una fecha de apertura anterior para conservar los saldos.

La vista previa distingue movimientos nuevos, asientos provisionales por conciliar y posibles duplicados entre cuentas. Para la misma cuenta, busca un importe exacto en una ventana de cuatro días a cada lado de la fecha. Si la alerta original estaba en USD o EUR y registraste un estimado en COP, admite una diferencia de hasta el 3 %. Puedes quitar una coincidencia en la vista previa. Para transferencias o pagos internos, desmarca las filas que ya estén registradas. El cuadre usa todo el extracto. Revertir el lote restaura los provisionales y revierte cualquier ajuste de liquidación o asiento nuevo.

Antes de la confirmación, la clasificación inteligente determinista (`lib/treasury/importers/smart-matching.ts` y `lib/treasury/reconcile.ts`) utiliza únicamente las cuentas activas de la Bóveda, sus alias (`last4`, llaves Bre-B y pistas de producto) y el nombre del perfil autenticado en cliente (sin PII fija en código) para:
- Distinguir transferencias propias, pagos de tarjeta/préstamo y avances en efectivo (`Pasivo <-> Activo`, mientras comisiones de avance pasan estrictamente a gasto financiero) frente a transferencias P2P a terceros, que fluyen a `expense` / `income` y quedan habilitadas para las reglas del Recategorizer.
- Preseleccionar contracuentas únicas (o priorizar en la lista las tarjetas candidatas cuando hay ambigüedad) y ofrecer un botón en línea de 1 clic (**Aplicar a N iguales**) para enlazar filas con la misma descripción normalizada.
- Detectar pares de novación o rediferido en el mismo extracto (`+X` / `-X`, neto `$0`) y omitirlos por defecto sin bloquear la importación ni inflar gastos o ingresos (activables manualmente si se requiere).
- Proteger el cruce entre cuentas de `+/- 4 días` contra falsos positivos impidiendo emparejar compras en comercios minoristas con transferencias P2P de terceros del mismo monto.

Las cuentas destino se agrupan como en la Bóveda y se ordenan alfabéticamente. Las cuentas archivadas aparecen deshabilitadas en el grupo de cuentas secundarias e inactivas.

Si un archivo XLSX no coincide con un formato bancario conocido, selecciona las columnas de fecha, descripción y monto en el mapeador de la hoja de cálculo.

Cuando un PDF no coincide con un formato conocido, CERBERONI busca una tabla de movimientos en el texto del archivo. En el lector genérico de PDF, revisa el mapeo de fecha, descripción y monto antes de importar. Los configuradores para CSV, XLSX y PDF admiten un importe con signo o columnas separadas de débito y abono. El importador lee las celdas numéricas con formato de fecha de Excel y une las líneas consecutivas de una descripción en la misma columna del PDF. Si falta el saldo inicial o final, la interfaz muestra el cuadre como sin verificar.

## The Sentinel

En escritorio, Libro Mayor queda a la izquierda y The Sentinel comparte la columna derecha con **Canales y cobertura**. En móvil, las tarjetas se apilan. **Pendientes** y **Posibles duplicados** tienen contadores independientes. La cobertura muestra la última alerta y los iPhone registrados que se han comunicado. Para Email Worker se muestra la última alerta almacenada.

En **La Bóveda → Editar cuenta**, guarda varios alias de Apple Wallet, sufijos de cuatro dígitos o identificadores de producto. Durante la revisión, **Recordar esta tarjeta para esta cuenta** guarda las pistas disponibles al confirmar el movimiento. Solo se preselecciona una cuenta activa cuando la coincidencia es única y compatible con su moneda. Los alias se mantienen en el esquema privado de Tesorería bajo propietario y AAL2.

Abre **The Sentinel** en el Libro Mayor para revisar las alertas bancarias en cuarentena. Selecciona la cuenta destino y una categoría o contracuenta, verifica el importe y la fecha, y registra el asiento provisional. También puedes descartar la alerta. Cloudflare y Vercel filtran los mensajes de autenticación. El webhook envía los campos extraídos y un resumen acotado en texto plano a la bandeja privada. En las transferencias salientes a llaves Bre-B de Bancolombia, The Sentinel extrae el importe, los últimos cuatro dígitos de la cuenta, la fecha del movimiento y el destinatario, incluso en alertas reenviadas.

Aplica las migraciones 05 y 06 en orden. Configura `SUPABASE_SERVICE_ROLE_KEY` y `TREASURY_SENTINEL_EMAIL_HMAC_SECRET` en el entorno de servidor de Vercel. Usa el mismo secreto HMAC en Cloudflare como `SENTINEL_HMAC_SECRET`. [Guía de despliegue del Worker de correo](../workers/treasury-email-sentinel/README.md)

En **Dispositivos Sentinel**, crea un token, cópialo mientras está visible y copia la URL de recepción. Configura el cliente de iPhone para enviar JSON por HTTPS con `POST /api/treasury/sentinel/device-ingest` y `Authorization: Bearer <token-del-dispositivo>`. Puedes comprobar la última actividad o revocar el token desde el mismo panel. Cada dispositivo admite 60 solicitudes por minuto.

| Origen | Campos |
| --- | --- |
| `ios_wallet` | `merchant`, `amount` (unidades mayores, como `"18000.25"`), `currency` (`COP`, `USD` o `EUR`), `card_name` o `account_hint`. |
| `ios_push` | `app_name`, `title`, `body`. Los avisos parciales quedan en revisión. |
| `ios_sms` | `body` y opcionalmente `sender`, `app_name` y `title` (compatible con automatizaciones de Mensajes en iOS Shortcuts). |

Incluye `source` y `occurred_at` con zona horaria en todos los formatos. Si el cliente dispone de un `external_event_id`, reutilízalo en cada reintento. Sentinel poda pies de seguridad/promoción y descarta mensajes de autenticación, transacciones rechazadas (`dropped_declined`) y avisos operativos sin importe (`dropped_non_transactional`) antes de guardar alertas.

Entre correo y orígenes de iPhone (`ios_wallet`, `ios_push` e `ios_sms`, incluso entre fuentes distintas del mismo dispositivo), Sentinel enriquece automáticamente en Tier-1 solo cuando coinciden importe, moneda y cuentas compatibles dentro de 60 minutos con `merchant_similarity > 0`, preservando descripciones más ricas. Las coincidencias con `merchant_similarity = 0` o entre más de 60 minutos y 11 horas pasan a **Posibles duplicados** para fusionar, descartar o mantener por separado.

## Recategorizador determinista y reglas

El Libro Mayor separa `raw_description` (cadena original del extracto o alerta, estrictamente inmutable) de `display_name` (nombre limpio editable) y busca sobre ambos campos sin tildes ni mayúsculas.

- **Reclasificación atómica de 1 salto (`treasury_reclassify_entry` y `treasury_reclassify_batch`):** opera sobre asientos `provisional` y `reconciled` no anulados ni reversados (hasta 100 IDs por lote). Actualiza `display_name` y/o cambia únicamente el leg de categoría (`expense` o `income` de la misma clase) manteniendo intactos montos, monedas, fechas y legs bancarios o de tarjeta, con verificación diferida de suma cero por moneda. Las transferencias y pagos de tarjeta permiten renombrar `display_name` y rechazan cambios de categoría.
- **Filtro `Sin categorizar`:** `treasury_ledger_page(..., p_uncategorized_only => true)` aísla rápidamente movimientos en `Expense:Other`, `Income:Other` o sin categoría asignada para limpiar históricos importados.
- **Reglas deterministas (`treasury.categorization_rules`, cero LLMs):** evaluadas en [`lib/treasury/recategorizer.ts`](../lib/treasury/recategorizer.ts) por `priority` ascendente, `exact` antes de `contains` y patrón normalizado más largo primero. Sugieren nombre limpio y categoría automáticamente al importar extractos y al revisar alertas en The Sentinel, y pueden gestionarse desde **Reglas** en el Libro Mayor.

## The Memory (Slice 4)

**The Memory** (`/tesoreria/memoria`) amplía The Treasury a tres vistas de primera clase (**Bóveda**, **Libro Mayor** y **Memoria**) con rigor contable de partida doble en `BIGINT` y cero llamadas a LLM:

- **Liquidez libre real (`treasury_memory_overview`):** calcula en enteros exactos por moneda (principal `COP`):
  `unallocated_liquid_cash_minor = liquid_cash_minor - reserved_sinking_funds_minor - pending_commitments_minor - i_owe_open_minor`.
  Los saldos a favor (`owed_to_me_open_minor`) y los cobros compartidos pendientes (`pending_shared_receivables_minor`) se muestran solo como referencia informativa y nunca inflan la liquidez disponible. Todas las consultas excluyen estrictamente asientos `voided` o reversados.
- **Compromisos mensuales y sub-libro compartido (`recurring_commitments`, `commitment_occurrences`, `shared_participants`, `shared_participant_shares`):** materializa ocurrencias mensuales en zona `America/Bogota` ajustando días de vencimiento en meses cortos (como febrero 28/29). Los compromisos compartidos en `USD`/`EUR` pasan sus cuotas a `pending_fx` hasta confirmar el monto final en COP; al registrar el reembolso en Bóveda mediante `treasury_memory_settle_shared_share`, se contabiliza como **contra-gasto** (`Crédito Expense:*`, `Débito Bóveda`) o puente por cobrar, de modo que nunca infla `Income` ni distorsiona el gasto neto mensual.
- **Obligaciones informales (IOUs), cuotas y sobres (`informal_obligations`, `installment_plans`, `sinking_funds`):** los IOUs se liquidan parcial o totalmente contra cuentas reales usando las cuentas puente del sistema `Asset:InformalReceivables` y `Liability:InformalPayables` (`is_system = true`, ocultas de Bóveda y de `liquid_cash_minor`) sin tocar `Income` ni `Expense`, o se condonan con movimiento de caja cero. Las cuotas validan tarjetas de crédito activas y pasan automáticamente a `paid_off` al alcanzar `installment_count`; los sobres rechazan reservas negativas o metas no positivas.
- **Sentinel Smart Matching (`lib/treasury/memory-matching.ts`):** compara deterministamente alertas entrantes de Sentinel contra ocurrencias pendientes por comercio/palabras clave, tolerancia `fx_tolerance_bps` en `BigInt` y ventana de `+/-10` días. Al confirmar la sugerencia en Sentinel, `treasury_sentinel_promote_with_alias` promueve la alerta y liquida la ocurrencia en la misma transacción atómica.
- **Simuladores what-if en `BigInt` (`lib/treasury/simulators.ts`):** comparan compras (de contado con sobre opcional, cuotas 0 % o con tasa mensual M.V. en bps, y plan de ahorro mensual) y presupuestos de viaje multimoneda (`COP`/`USD`/`EUR`, TRM entera, colchón en bps y estado `viable`, `tight` o `over_budget`), reutilizables en el futuro Slice 5 (*The Strategist*).


---

[Arquitectura de CERBERONI](architecture.md) · [Card Engine](card-engine.md) · [Guía del Homeserver](homeserver.md) · [Guía de QA](qa.md)
