# Database backup

Every night the `db-backup` GitHub job copies the production database to Cloudflare, so a problem at
Netlify can't take the only copy. Netlify's own daily backups live inside Netlify.

1. `pg_dump` copies the whole database.
2. `age` encrypts the copy. GitHub has only the key that locks it.
3. The copy goes to the private R2 bucket `omgskills-db-backups` as `db/<time>.dump.age`.
4. The job restores the same dump into an empty throwaway database and compares every table's row count.

The bucket's own rules keep each copy: a lock blocks deleting or replacing it for 30 days, then it
expires. The job never deletes anything. `pipeline-health` reports it when no backup succeeded for more than two days.

Not covered: users' skill files (bucket for saved skills) and the public catalog (git).

## Setup

Needs the bucket, an R2 key limited to it (Object Read & Write), and `brew install age`.

```bash
./scripts/setup-db-backup.sh
```

It tests each value before saving it, and leaves a small test file in the bucket. Run it again if the database password changes.

| Where | Name | What |
| --- | --- | --- |
| Secret | `DB_BACKUP_DATABASE_URL` | Production connection string (read-only is enough) |
| Secret | `DB_BACKUP_R2_ACCESS_KEY_ID`, `DB_BACKUP_R2_SECRET_ACCESS_KEY` | Key for the backup bucket only |
| Secret | `R2_ACCOUNT_ID` | Cloudflare account, shared with the catalog jobs |
| Variable | `DB_BACKUP_AGE_RECIPIENT` | Locks backups; not secret |
| Apple Passwords | omgskills database backup key | The only thing that opens them |

## Restore

Needs `age` and the Postgres 18 (or newer) tools on your machine.

Download the newest `db/…dump.age` from the bucket in the Cloudflare dashboard. Copy the backup key from
Apple Passwords, then check that the file opens. This lists its tables and writes nothing to disk:

```bash
pbpaste | age --decrypt --identity - FILE.dump.age | pg_restore --list
```

To restore into a new, empty Postgres 18 (or newer) database:

```bash
pbpaste | age --decrypt --identity - FILE.dump.age | pg_restore --no-owner --no-acl --dbname "$NEW_DATABASE_URL"
```

Errors about extensions the new host doesn't have are expected. Anything else needs a look before use.
