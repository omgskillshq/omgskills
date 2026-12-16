#!/bin/bash
# One-time setup for the nightly database backup (scripts/db-backup.md), run by the repo owner.
# Asks for each value without showing it, tests it, then saves it as a GitHub secret.
# Run it again to change a value: press Enter to keep the one already saved.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="omgskillshq/omgskills"

for tool in gh node pg_dump age; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool. Install it first (age: brew install age)."; exit 1; }
done
if [ "$(pg_dump --version | grep -oE '[0-9]+' | head -1)" -lt 18 ]; then
  echo "pg_dump is too old for the server. Update it first: brew install libpq"; exit 1
fi
SAVED="$(gh secret list --repo "$REPO" --json name --jq '.[].name')"

# Sets ANSWER, or leaves it empty when the saved value is kept.
ask() { # question, GitHub secret name, pattern
  while true; do
    read -rsp "$1 (hidden): " ANSWER; echo
    ANSWER="$(printf '%s' "$ANSWER" | tr -d '[:space:]')"
    if [ -z "$ANSWER" ] && grep -qx "$2" <<<"$SAVED"; then echo "  Keeping the saved one."; return; fi
    if [[ "$ANSWER" =~ $3 ]]; then return; fi
    echo "  That doesn't look right (pasted twice, or the wrong value?). Try again."
  done
}
save() { printf '%s' "$2" | gh secret set "$1" --repo "$REPO" >/dev/null; echo "  Saved $1."; }

echo; echo "1 of 3: the database"
ask "Production database connection string" DB_BACKUP_DATABASE_URL '^postgres(ql)?://[^:/@]+:[^/@]+@[^:/@]+(:[0-9]+)?/[^/@]+$'
if [ -n "$ANSWER" ]; then
  DB_BACKUP_DATABASE_URL="$ANSWER" node scripts/db-backup.mjs check-db
  save DB_BACKUP_DATABASE_URL "$ANSWER"
fi

echo; echo "2 of 3: the Cloudflare key for the bucket omgskills-db-backups"
ask "Access Key ID" DB_BACKUP_R2_ACCESS_KEY_ID '^[0-9a-f]{32}$'; ACCESS_KEY_ID="$ANSWER"
ask "Secret Access Key" DB_BACKUP_R2_SECRET_ACCESS_KEY '^[0-9a-f]{64}$'; SECRET_ACCESS_KEY="$ANSWER"
if [ -n "$ACCESS_KEY_ID" ] && [ -n "$SECRET_ACCESS_KEY" ]; then
  ENV_FILE="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/index/.env"
  ACCOUNT_ID="$(sed -n 's/^R2_ACCOUNT_ID=//p' "$ENV_FILE" 2>/dev/null | tail -1 || true)"
  [ -n "$ACCOUNT_ID" ] || read -rp "Cloudflare account ID: " ACCOUNT_ID
  R2_ACCOUNT_ID="$ACCOUNT_ID" R2_ACCESS_KEY_ID="$ACCESS_KEY_ID" R2_SECRET_ACCESS_KEY="$SECRET_ACCESS_KEY" \
    node scripts/db-backup.mjs check-bucket
  save DB_BACKUP_R2_ACCESS_KEY_ID "$ACCESS_KEY_ID"
  save DB_BACKUP_R2_SECRET_ACCESS_KEY "$SECRET_ACCESS_KEY"
elif [ -n "$ACCESS_KEY_ID$SECRET_ACCESS_KEY" ]; then
  echo "The two Cloudflare values belong together: enter both, or keep both."; exit 1
fi

echo; echo "3 of 3: the key that opens the backups"
# Read first, so a failed lookup stops here instead of looking like "no key yet".
VARIABLES="$(gh variable list --repo "$REPO" --json name --jq '.[].name')"
if grep -qx DB_BACKUP_AGE_RECIPIENT <<<"$VARIABLES"; then
  echo "  Already set up; keeping it, so one key opens every backup."
else
  # The classic key type: every version of age can use it. Older versions make only that one and
  # don't know the option.
  KEY="$({ age-keygen -pq=false 2>/dev/null || age-keygen 2>/dev/null; } | grep '^AGE-SECRET-KEY-1')"
  RECIPIENT="$(age-keygen -y - <<<"$KEY")"
  echo "  Nobody else has this key, and without it the backups can't be opened."
  while true; do
    printf '%s' "$KEY" | pbcopy
    echo "  It's on your clipboard now. In Apple Passwords, save it as the password of an entry"
    echo "  called 'omgskills database backup key'."
    read -rp "  Press Enter when it's saved. "
    printf '' | pbcopy # so only the saved copy can pass the check below
    read -rsp "  Now copy it from Apple Passwords and paste it here (hidden): " CHECK; echo
    if [ "$(printf '%s' "$CHECK" | tr -d '[:space:]')" = "$KEY" ]; then break; fi
    echo "  That isn't the same key. Let's save it again."
  done
  printf '' | pbcopy
  gh variable set DB_BACKUP_AGE_RECIPIENT --repo "$REPO" --body "$RECIPIENT" >/dev/null
  echo "  Saved. GitHub only has the half that locks backups."
fi

echo; echo "Setup finished."
