# Postgres backup and restore

## What is backed up

The `postgres-backup` service in `docker/docker-compose.yml` runs `pg_dump`
against the application database (`myev_media`) once a day and on every
start of the backup container. Each dump is a gzipped plain-SQL file with
no ownership or ACL statements (`--no-owner --no-acl`).

Dumps are written to the `postgres-backups` named volume, mounted at
`/backups` in the backup container:

| Folder     | File                              | Kept for  |
|------------|-----------------------------------|-----------|
| `last/`    | `myev_media-YYYYMMDD-HHmmss.sql.gz` | 24 hours  |
| `daily/`   | `myev_media-YYYYMMDD.sql.gz`        | 7 days    |
| `weekly/`  | `myev_media-YYYYww.sql.gz`          | 4 weeks   |
| `monthly/` | `myev_media-YYYYMM.sql.gz`          | 6 months  |

Each folder also has a `myev_media-latest.sql.gz` symlink. The folders
share files through hard links, so the copies do not multiply disk usage.
Old files are removed only after a new backup has succeeded.

All commands below are run from the repository root. `dc` stands for
`docker compose -f docker/docker-compose.yml`.

## Check that backups are running

```sh
dc ps postgres-backup                     # STATUS should say "healthy"
dc exec postgres-backup ls -lh /backups/last /backups/daily
dc logs --tail 50 postgres-backup
```

## Take a manual backup

Before a deploy or a migration:

```sh
dc exec postgres-backup /backup.sh
```

It writes a new file into `last/` and refreshes the daily, weekly and
monthly entries.

## Copy a backup off the volume

```sh
docker cp "$(dc ps -q postgres-backup)":/backups/last/myev_media-latest.sql.gz ./myev_media-backup.sql.gz
```

`docker cp` follows the symlink and copies the real file.

## Restore into a fresh database and verify

Restore into a NEW, empty database first. Do not restore over the live
database: the dump contains plain `CREATE TABLE` statements and will fail
halfway on a database that already has the schema.

```sh
# 1. Pick a backup (path inside the backup container).
BACKUP=/backups/last/myev_media-latest.sql.gz

# 2. Check that the file is a complete gzip stream.
dc exec postgres-backup gunzip -t "$BACKUP"

# 3. Create an empty database next to the live one.
dc exec postgres createdb -U myev myev_media_restore

# 4. Load the dump. ON_ERROR_STOP makes psql fail on the first error
#    instead of carrying on with a partial restore.
dc exec -e PGPASSWORD=myev_dev_password postgres-backup \
  sh -c "zcat $BACKUP | psql -v ON_ERROR_STOP=1 -h postgres -U myev -d myev_media_restore"

# 5. Verify: the migration history and a few row counts must match the
#    live database (allowing for writes made since the backup was taken).
for db in myev_media myev_media_restore; do
  dc exec postgres psql -U myev -d "$db" -Atc \
    "SELECT current_database(),
            (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL),
            (SELECT count(*) FROM workspaces),
            (SELECT count(*) FROM users),
            (SELECT count(*) FROM content_items),
            (SELECT count(*) FROM media_assets)"
done
```

Replace `myev_dev_password` with the real password on any non-local stack.

### Switching the application to the restored database

Only once step 5 looks right:

1. Stop everything that writes: `dc stop api worker render-worker web`.
2. Rename the databases (keep the old one until the restore is confirmed):

   ```sh
   dc exec postgres psql -U myev -d postgres -c 'ALTER DATABASE myev_media RENAME TO myev_media_old'
   dc exec postgres psql -U myev -d postgres -c 'ALTER DATABASE myev_media_restore RENAME TO myev_media'
   ```

3. Start the services again: `dc start api worker render-worker web`.
4. Jobs that were queued in Redis after the backup was taken refer to rows
   that no longer exist; they fail and are reported as such. Re-submit them
   from the application.
5. Drop `myev_media_old` when you no longer need it.

Run a restore drill (steps 1 to 5, then `dropdb myev_media_restore`) every
few months. A backup that has never been restored is not a backup.

## What this does NOT cover

- **Off-host copies.** The `postgres-backups` volume is on the same host
  and the same disk as the database. Losing the host, the disk, or running
  `docker compose down -v` loses the database and every backup together.
  Copy `/backups` to another machine or object store on a schedule (for
  example `rsync` or `rclone` from a host cron job). Nothing in this
  repository does that.
- **MinIO objects.** Uploaded and generated media (images, audio, rendered
  video) live in the `minio-data` volume and are not in the database dump.
  A restored database will reference objects that must still exist in
  storage. Back the bucket up separately (`mc mirror`, or bucket
  versioning/replication on a managed S3 provider).
- **Redis.** The queue state in `redis-data` is not backed up. It only has
  the append-only file on the same host. Job state that matters is also
  recorded in Postgres; jobs that were in flight are lost with Redis.
- **Point-in-time recovery.** These are daily logical dumps. Anything
  written after the most recent dump is lost on restore. There is no WAL
  archiving.
- **The staging host.** Staging runs from its own compose file, which is
  not in this repository. This service does not exist there until someone
  adds the `postgres-backup` service and the `postgres-backups` volume to
  that file by hand, with that environment's database name, user and
  password.
- **Encryption.** Dump files are not encrypted. Treat the volume, and any
  copy of it, as holding the full database.
