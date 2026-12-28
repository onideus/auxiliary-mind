# Upgrading from Context Library

This project was renamed from Context Library to Auxiliary Mind. This
document is for owners of an existing deployment under the old name.
For ordinary upgrades from one version to the next, see [Upgrading, and going back](upgrading.md).

## What changed

| | Old | New |
|---|---|---|
| Image | `ghcr.io/onideus/context-library` | `ghcr.io/onideus/auxiliary-mind` |
| Compose service / container | `context-library` | `auxiliary-mind` |
| Default `SERVER_NAME` | `context-library` | `auxiliary-mind` |
| Default Postgres database | `context_library` | `auxiliary_mind` |
| Default Postgres user | `cl` | `auxmind` |
| Export tarball prefix | `context-library-*.tar.gz` | `auxiliary-mind-*.tar.gz` |

## Why existing installs are affected

The `pgvector/pgvector:pg16` image applies `POSTGRES_DB` and `POSTGRES_USER`
only when it initializes an *empty* data directory. An existing database on
`./data/postgres` keeps its old database and role names regardless of the
new compose defaults — you either keep the old values (Route A), recreate
the database under the new names and import into it (Route B), or rename the
database and role in place (Route C). The old image name receives no further
releases; the image and service names move to `auxiliary-mind` as soon as
you take the new compose files, whichever route you pick.

## First start on the new compose files

The app service was renamed, so Compose does not recognize the running
`context-library` container as the same service — it is left running as an
orphan, still holding port 3100. Start with:

```bash
docker compose up -d --remove-orphans
```

Data under `./data` is not affected by any of this.

## Route A — keep the old names

Set in `.env`:
```
POSTGRES_DB=context_library
POSTGRES_USER=cl
```
`SERVER_NAME=context-library` is optional — set it too if wanted, e.g. to
keep an existing MCP client config pointed at the old server name without
having to update it.

Nothing else changes.

## Route B — export and import (recommended)

1. On the old install, export to a directory outside `./data` (the default,
   `<DATA_DIR>/exports/`, would be moved aside with it in step 2):
   `npm run export -- --out <dir outside ./data>`.
2. Move the old `./data` aside and keep it until the import below is
   verified — Postgres only applies new `POSTGRES_DB`/`POSTGRES_USER` values
   to an empty data directory, and `npm run import` refuses a non-empty
   destination.
3. Start the new stack against the now-empty `./data`.
4. `npm run import <dir outside ./data>/<tarball>`.

See [docs/backup-restore.md](backup-restore.md) for the full reference.

## Route C — rename in place

Do these steps **before** switching to the new compose files.

1. Stop the app container and anything else connected to the database — the
   rename fails while another session is connected.
2. Open `psql` inside the Postgres container as the existing superuser,
   connected to the `postgres` database:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.postgres.yml exec postgres psql -U cl -d postgres
   ```
   Then create a temporary superuser role with a login password — choose a
   real temporary password of your own; don't use `change-me` verbatim:
   ```sql
   CREATE ROLE temp_admin WITH LOGIN SUPERUSER PASSWORD 'change-me';
   ```
3. Reconnect as `temp_admin`, still to `postgres`, and run:
   ```sql
   ALTER DATABASE context_library RENAME TO auxiliary_mind;
   ALTER ROLE cl RENAME TO auxmind;
   ```
   The temporary role is needed because PostgreSQL will not let the current
   session's role rename itself, and will not let a session rename the
   database it is currently connected to.
4. Still as `temp_admin`, set the `auxmind` password to the
   `POSTGRES_PASSWORD` value in your `.env`:
   ```sql
   ALTER ROLE auxmind PASSWORD '<POSTGRES_PASSWORD from .env>';
   ```
   A SCRAM-SHA-256 password survives the role rename, but an MD5-stored
   password is cleared by it, so setting it here works either way. Then
   reconnect as `auxmind` with that password and drop the temporary role
   (`DROP ROLE temp_admin;`).
5. Take the new compose files, set `POSTGRES_DB=auxiliary_mind` and
   `POSTGRES_USER=auxmind` in `.env` (or remove both lines), and start with
   `--remove-orphans`.

This procedure was checked against PostgreSQL 16. Rehearse it on a copy of
your data first.
