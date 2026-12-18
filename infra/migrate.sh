#!/usr/bin/env bash
# Apply SQL migrations in order, recording them in public.schema_migrations.
# Usage: DATABASE_URL=postgres://... infra/migrate.sh [--with-dev-shim]
# --with-dev-shim applies supabase/dev/00_auth_shim.sql (LOCAL/TEST ONLY; never against Supabase).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?DATABASE_URL is required}"
PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q)
if [[ "${1:-}" == "--with-dev-shim" ]]; then "${PSQL[@]}" -f supabase/dev/00_auth_shim.sql; fi
"${PSQL[@]}" -c "create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())"
for f in supabase/migrations/*.sql; do
  name=$(basename "$f")
  if [[ "$("${PSQL[@]}" -tA -c "select 1 from public.schema_migrations where name = '$name'")" == "1" ]]; then
    echo "skip   $name"; continue
  fi
  echo "apply  $name"
  # one transaction per migration: either fully applied and recorded, or not at all
  "${PSQL[@]}" --single-transaction -f "$f" -c "insert into public.schema_migrations(name) values ('$name')"
done
echo "migrations up to date"
