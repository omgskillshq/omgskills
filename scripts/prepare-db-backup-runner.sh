#!/usr/bin/env bash
# GitHub runner only: Postgres 18 tools (pg_dump must not be older than the server), age, and an
# empty throwaway database on 127.0.0.1:5432.
set -euo pipefail
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null
sudo apt-get install -y -qq postgresql-client-18 age >/dev/null
echo /usr/lib/postgresql/18/bin >> "$GITHUB_PATH"

# Not a workflow `services:` entry, and no logs: GitHub prints a service's log in the public job
# log, and Postgres quotes row values when a restore fails.
docker run --detach --log-driver none --env POSTGRES_HOST_AUTH_METHOD=trust \
  --publish 127.0.0.1:5432:5432 postgres:18 >/dev/null
for _ in $(seq 60); do
  /usr/lib/postgresql/18/bin/pg_isready --quiet --host 127.0.0.1 && exit 0
  sleep 1
done
echo "The throwaway database did not start"; exit 1
