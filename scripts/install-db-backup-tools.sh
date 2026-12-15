#!/usr/bin/env bash
# GitHub runner only: Postgres 18 tools (pg_dump must not be older than the server) and age.
set -euo pipefail
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null
sudo apt-get install -y -qq postgresql-client-18 age >/dev/null
echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"
