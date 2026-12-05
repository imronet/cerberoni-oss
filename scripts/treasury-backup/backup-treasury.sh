#!/usr/bin/env bash
# CERBERONI: Encrypted off-Supabase backup and restore-verification kit for The Treasury.
# Streams pg_dump (PostgreSQL 17+) and public.treasury_* RPC definitions directly into age
# (or gpg fallback) under umask 077 so plaintext dumps never touch disk during backup.
# Zero secrets belong in this script.
#
# Environment variables (load from a chmod 600 env file, never commit to Git):
#   TREASURY_PG_URI              Supabase Session Pooler URI (sslmode=require)
#   TREASURY_BACKUP_DIR          Destination directory (default: /DATA/Backups/treasury)
#   TREASURY_BACKUP_AGE_RECIPIENT  age public recipient (age1...)
#   TREASURY_BACKUP_GPG_RECIPIENT  Fallback GPG recipient if age is not configured
#   TREASURY_BACKUP_AGE_IDENTITY   Private age key path (ONLY for --verify-restore)
#   TREASURY_BACKUP_RETENTION_DAYS Days to keep encrypted archives (default: 30)
#
# Usage:
#   ./backup-treasury.sh                                 # Backup `treasury` schema + `public.treasury_*` RPCs
#   ./backup-treasury.sh --full                          # Backup `treasury` + `homelab_private` + `public.treasury_*` RPCs
#   ./backup-treasury.sh --verify-restore FILE           # Decrypt to temp dir and verify TOC + companion RPCs
#   ./backup-treasury.sh --verify-restore FILE --test-db-uri postgresql://...
#                                                        # Also run disposable restore with Supabase stubs + FK validation

set -euo pipefail
umask 077

MODE="backup"
INCLUDE_PRIVATE="false"
VERIFY_FILE=""
TEST_DB_URI=""
TMP_DIR=""

cleanup() {
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    rm -rf "${TMP_DIR}"
  fi
}
trap cleanup EXIT INT TERM

die() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --full)
      INCLUDE_PRIVATE="true"
      shift
      ;;
    --verify-restore)
      MODE="verify"
      [[ $# -ge 2 ]] || die "--verify-restore requires a backup file path"
      VERIFY_FILE="$2"
      shift 2
      ;;
    --test-db-uri)
      [[ $# -ge 2 ]] || die "--test-db-uri requires a disposable local PostgreSQL URI"
      TEST_DB_URI="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,23p' "$0"
      exit 0
      ;;
    *)
      die "Unknown argument: $1"
      ;;
  esac
done

check_pg_version() {
  local tool="$1"
  command -v "${tool}" >/dev/null 2>&1 || die "${tool} not found. Install postgresql-client-17."
  local ver_line major
  ver_line="$("${tool}" --version)"
  major="$(printf '%s\n' "${ver_line}" | sed -nE 's/.* ([0-9]+)\.[0-9]+.*/\1/p')"
  if [[ -z "${major}" || "${major}" -lt 17 ]]; then
    die "${tool} 17+ required (found: ${ver_line})."
  fi
}

encrypt_stream() {
  local dest="$1"
  if [[ -n "${TREASURY_BACKUP_AGE_RECIPIENT:-}" ]]; then
    age -r "${TREASURY_BACKUP_AGE_RECIPIENT}" -o "${dest}"
  else
    gpg --batch --yes --trust-model always --encrypt -r "${TREASURY_BACKUP_GPG_RECIPIENT}" --output "${dest}"
  fi
}

decrypt_file() {
  local src="$1"
  local dest="$2"
  if [[ "${src}" == *.age ]]; then
    command -v age >/dev/null 2>&1 || die "age not found in PATH."
    [[ -n "${TREASURY_BACKUP_AGE_IDENTITY:-}" ]] || die "TREASURY_BACKUP_AGE_IDENTITY is required to verify .age backups."
    age -d -i "${TREASURY_BACKUP_AGE_IDENTITY}" -o "${dest}" "${src}"
  elif [[ "${src}" == *.gpg ]]; then
    command -v gpg >/dev/null 2>&1 || die "gpg not found in PATH."
    gpg --batch --yes --decrypt --output "${dest}" "${src}"
  else
    die "Unsupported archive extension (expected .age or .gpg)."
  fi
}

PUBLIC_RPCS_QUERY=$(cat <<'SQL'
SELECT
  pg_get_functiondef(p.oid) || E';\n'
  || format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role;', p.oid::regprocedure) || E'\n'
  || CASE WHEN has_function_privilege('authenticated', p.oid, 'EXECUTE')
          THEN format('GRANT EXECUTE ON FUNCTION %s TO authenticated;', p.oid::regprocedure) || E'\n'
          ELSE '' END
  || CASE WHEN has_function_privilege('service_role', p.oid, 'EXECUTE')
          THEN format('GRANT EXECUTE ON FUNCTION %s TO service_role;', p.oid::regprocedure) || E'\n'
          ELSE '' END
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname LIKE 'treasury\_%' ESCAPE '\'
ORDER BY p.proname, p.oid::regprocedure::text;
SQL
)

if [[ "${MODE}" == "backup" ]]; then
  check_pg_version pg_dump
  check_pg_version psql
  [[ -n "${TREASURY_PG_URI:-}" ]] || die "TREASURY_PG_URI is required."

  if [[ -n "${TREASURY_BACKUP_AGE_RECIPIENT:-}" ]]; then
    command -v age >/dev/null 2>&1 || die "age not found in PATH."
    EXT="age"
  elif [[ -n "${TREASURY_BACKUP_GPG_RECIPIENT:-}" ]]; then
    command -v gpg >/dev/null 2>&1 || die "gpg not found in PATH."
    EXT="gpg"
  else
    die "Set TREASURY_BACKUP_AGE_RECIPIENT (recommended) or TREASURY_BACKUP_GPG_RECIPIENT."
  fi

  BACKUP_DIR="${TREASURY_BACKUP_DIR:-/DATA/Backups/treasury}"
  RETENTION_DAYS="${TREASURY_BACKUP_RETENTION_DAYS:-30}"
  [[ "${RETENTION_DAYS}" =~ ^[1-9][0-9]*$ ]] || die "TREASURY_BACKUP_RETENTION_DAYS must be a positive integer."

  mkdir -p "${BACKUP_DIR}"
  chmod 700 "${BACKUP_DIR}" || true

  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  SCOPE="treasury"
  DUMP_ARGS=(
    --format=custom
    --compress=6
    --no-owner
    --no-acl
    --schema=treasury
  )
  if [[ "${INCLUDE_PRIVATE}" == "true" ]]; then
    SCOPE="treasury-full"
    DUMP_ARGS+=(--schema=homelab_private)
  fi

  TMP_DIR="$(mktemp -d "${BACKUP_DIR}/.tmp-backup-XXXXXX")"
  OUT_FILE="${BACKUP_DIR}/cerberoni-${SCOPE}-${STAMP}.dump.${EXT}"
  RPC_OUT_FILE="${BACKUP_DIR}/cerberoni-${SCOPE}-${STAMP}.rpcs.sql.${EXT}"
  TMP_FILE="${TMP_DIR}/archive.dump.${EXT}"
  TMP_RPC_FILE="${TMP_DIR}/archive.rpcs.sql.${EXT}"

  # Stream directly to age/gpg so plaintext never touches disk.
  pg_dump "${DUMP_ARGS[@]}" "${TREASURY_PG_URI}" | encrypt_stream "${TMP_FILE}"
  {
    printf -- '-- CERBERONI public.treasury_* RPC definitions + least-privilege grants\n'
    printf 'BEGIN;\nSET LOCAL search_path = %s;\n' "''"
    psql "${TREASURY_PG_URI}" -X -v ON_ERROR_STOP=1 -At -c "${PUBLIC_RPCS_QUERY}"
    printf 'COMMIT;\n'
  } | encrypt_stream "${TMP_RPC_FILE}"

  [[ -s "${TMP_FILE}" ]] || die "Encrypted schema archive is empty; aborting."
  [[ -s "${TMP_RPC_FILE}" ]] || die "Encrypted public.treasury_* RPC archive is empty; aborting."
  mv -f "${TMP_FILE}" "${OUT_FILE}"
  mv -f "${TMP_RPC_FILE}" "${RPC_OUT_FILE}"
  chmod 600 "${OUT_FILE}" "${RPC_OUT_FILE}"

  # Prune archives older than RETENTION_DAYS.
  find "${BACKUP_DIR}" -maxdepth 1 -type f \( \
    -name 'cerberoni-treasury-*.dump.age' -o \
    -name 'cerberoni-treasury-*.dump.gpg' -o \
    -name 'cerberoni-treasury-*.rpcs.sql.age' -o \
    -name 'cerberoni-treasury-*.rpcs.sql.gpg' \
  \) -mtime "+${RETENTION_DAYS}" -delete

  SIZE_BYTES="$(wc -c < "${OUT_FILE}" | tr -d ' ')"
  RPC_SIZE_BYTES="$(wc -c < "${RPC_OUT_FILE}" | tr -d ' ')"
  printf 'Backup written: %s (%s bytes)\n' "${OUT_FILE}" "${SIZE_BYTES}"
  printf 'RPC backup written: %s (%s bytes)\n' "${RPC_OUT_FILE}" "${RPC_SIZE_BYTES}"
  exit 0
fi

# --verify-restore mode
check_pg_version pg_restore
[[ -f "${VERIFY_FILE}" ]] || die "Backup file not found: ${VERIFY_FILE}"

TMP_DIR="$(mktemp -d)"
DECRYPTED_DUMP="${TMP_DIR}/verify.dump"
decrypt_file "${VERIFY_FILE}" "${DECRYPTED_DUMP}"

TOC_LIST="${TMP_DIR}/toc.list"
pg_restore --list "${DECRYPTED_DUMP}" > "${TOC_LIST}"
TOC_LINES="$(grep -cE 'TABLE DATA treasury|FUNCTION treasury' "${TOC_LIST}" || true)"
[[ "${TOC_LINES}" -gt 0 ]] || die "Archive TOC contains zero treasury objects."
printf 'Archive TOC verified (%s treasury objects found).\n' "${TOC_LINES}"

COMPANION_RPCS=""
case "${VERIFY_FILE}" in
  *.dump.age) COMPANION_RPCS="${VERIFY_FILE%.dump.age}.rpcs.sql.age" ;;
  *.dump.gpg) COMPANION_RPCS="${VERIFY_FILE%.dump.gpg}.rpcs.sql.gpg" ;;
esac

DECRYPTED_RPCS=""
if [[ -n "${COMPANION_RPCS}" && -f "${COMPANION_RPCS}" ]]; then
  DECRYPTED_RPCS="${TMP_DIR}/verify.rpcs.sql"
  decrypt_file "${COMPANION_RPCS}" "${DECRYPTED_RPCS}"
  RPC_COUNT="$(grep -cE '^CREATE OR REPLACE FUNCTION public\.treasury_' "${DECRYPTED_RPCS}" || true)"
  [[ "${RPC_COUNT}" -gt 0 ]] || die "Companion RPC archive contains zero public.treasury_* functions."
  printf 'RPC archive verified (%s public.treasury_* functions found).\n' "${RPC_COUNT}"
fi

if [[ -n "${TEST_DB_URI}" ]]; then
  check_pg_version psql
  HAS_HOMELAB_PRIVATE="$(grep -cE 'SCHEMA - homelab_private' "${TOC_LIST}" || true)"

  # Bootstrap minimal disposable Supabase role/schema stubs so RLS policies, FK references to auth.users,
  # and SECURITY DEFINER functions restore cleanly into a fresh local PostgreSQL 17 database.
  psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
CREATE TABLE IF NOT EXISTS auth.mfa_factors (user_id uuid, status text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('aal', current_setting('request.jwt.claim.aal', true));
$$;
SQL

  if [[ "${HAS_HOMELAB_PRIVATE}" -eq 0 ]]; then
    psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE SCHEMA IF NOT EXISTS homelab_private;
CREATE TABLE IF NOT EXISTS homelab_private.accounts (email text, enabled boolean, is_admin boolean);
CREATE OR REPLACE FUNCTION homelab_private.google_session() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true; $$;
CREATE OR REPLACE FUNCTION homelab_private.account_email(uuid) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT $1::text; $$;
SQL
  fi

  # Clean existing treasury schema (and homelab_private when --full) before staged restore.
  if [[ "${HAS_HOMELAB_PRIVATE}" -gt 0 ]]; then
    psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS treasury, homelab_private CASCADE;"
  else
    psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 -c "DROP SCHEMA IF EXISTS treasury CASCADE;"
  fi

  # Restore pre-data + data first, seed stub auth.users for restored owner_ids, then validate post-data FKs/triggers.
  pg_restore --no-owner --no-acl --exit-on-error --section=pre-data --dbname="${TEST_DB_URI}" "${DECRYPTED_DUMP}"
  pg_restore --no-owner --no-acl --exit-on-error --section=data --dbname="${TEST_DB_URI}" "${DECRYPTED_DUMP}"

  psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'accounts', 'journal_entries', 'postings', 'statement_imports',
    'active_dedup_fingerprints', 'statement_reconciliations', 'account_card_aliases'
  ] LOOP
    IF to_regclass('treasury.' || v_table) IS NOT NULL THEN
      EXECUTE format(
        'INSERT INTO auth.users (id) SELECT DISTINCT owner_id FROM treasury.%I WHERE owner_id IS NOT NULL ON CONFLICT DO NOTHING',
        v_table
      );
    END IF;
  END LOOP;
END
$$;
SQL

  pg_restore --no-owner --no-acl --exit-on-error --section=post-data --dbname="${TEST_DB_URI}" "${DECRYPTED_DUMP}"

  if [[ -n "${DECRYPTED_RPCS}" ]]; then
    psql "${TEST_DB_URI}" -X -v ON_ERROR_STOP=1 -f "${DECRYPTED_RPCS}"
  fi

  printf 'Disposable local restore dry-run succeeded.\n'
fi
