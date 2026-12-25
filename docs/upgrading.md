# Upgrading, and going back

For a deployment that runs the compose files with PostgreSQL. If you come from
the project's former name, read
[Upgrading from Context Library](upgrading-from-context-library.md) first.

The commands below use the default database name (`auxiliary_mind`) and user
(`auxmind`). If you set `POSTGRES_DB` or `POSTGRES_USER` in `.env`, use those
values. Name your compose files once per shell, and add any other overlay you
use:

```bash
export COMPOSE_FILE=docker-compose.yml:docker-compose.postgres.yml
```

## 1. Before you upgrade

Write down the version you run now; `/health` shows it:

```bash
curl http://localhost:3100/health
```

Stop the app, so that the files and the database match. Then save both:

```bash
docker compose stop auxiliary-mind
docker compose exec -T postgres pg_dump -U auxmind -Fc auxiliary_mind > before-upgrade.dump
cp -a data/handoffs before-upgrade-handoffs
```

The files in `data` belong to the container's user, so the copy may need `sudo`.
Check that `before-upgrade.dump` is not empty.

If you run from a source checkout, `npm run export` makes a backup in one file
instead. See [Backup, Export & Restore](backup-restore.md).

## 2. Upgrade

Change the tag on the `image:` line of the `auxiliary-mind` service to the new
version, then:

```bash
docker compose pull auxiliary-mind
docker compose up -d
```

The server brings the database up to date by itself when it starts. Check the
version, and that the database is ready:

```bash
curl http://localhost:3100/health
curl http://localhost:3100/health/ready
```

The second answer should contain `"database":"ok"`. If it does not, see
[What the ready check says](#4-what-the-ready-check-says).

## 3. Go back

Put the old version back on the `image:` line and start it as above. **If it
starts and the ready check says `"database":"ok"`, nothing more is needed.**

Start the database before the app. `docker compose up -d` does that for you; it
matters when your database runs somewhere else. An older app that starts first
runs without the check until it tries the database again, after one minute at the
earliest, and can write to the newer database until then.

If the app stops, and its log says
`this database was used by a newer version`, the newer version has changed the
database in a way that the older one does not know. With the restart policy of
the compose files the message repeats in the log. Each start changes no data. But
look further up in the log for `Stopping: this database was used by a newer
version`: if it is there, the older version was already running when it found out,
and may have written to the database before that.

You have two ways on:

- **Start the newer version again.** Nothing is lost.
- **Restore the backup you made before upgrading.** Anything saved after the
  backup is not in it and will be gone.

To restore:

```bash
docker compose stop auxiliary-mind
docker compose exec -T postgres dropdb -U auxmind auxiliary_mind
docker compose exec -T postgres createdb -U auxmind auxiliary_mind
docker compose exec -T postgres pg_restore -U auxmind -d auxiliary_mind --exit-on-error < before-upgrade.dump
mv data/handoffs after-upgrade-handoffs
cp -a before-upgrade-handoffs data/handoffs
docker compose up -d
```

As with the backup, `mv` and `cp` may need `sudo`. Keep `after-upgrade-handoffs` until you are sure that you do not need it. If you
want to keep what the database holds now, dump it under another name before
`dropdb`.

Good to know:

- Never run two versions on one database. The check is made when a server starts;
  one that is already running goes on writing after a newer version has upgraded
  its database. Only its ready check tells you.
- An export made by the newer version cannot be imported into the older one.
- Versions released before this check start anyway on a newer database, and then
  fail on some writes. For those, restore the backup; do not rely on the version
  starting.
- A device that syncs with the server must do a full sync after a restore. See
  [the note in the backup guide](backup-restore.md#sync-client-invalidation--read-this-if-you-have-paired-clients).

## 4. What the ready check says

`GET /health/ready` answers with HTTP 200 when the server can do its work and
with 503 when it cannot. The field `database` says why:

| `database` | HTTP | What it means | What to do |
|---|---|---|---|
| `ok` | 200 | The database is there and up to date | Nothing |
| `not_configured` | 200 | No database is set up, and none has been used since the server started. Handoffs work; tasks, notes, artifacts and search need one | Nothing, if you only use handoffs |
| `unavailable` | 503 | A database is set up, but the server cannot use it, or it refuses every write | Check that Postgres runs and is not read-only, and the `PG*` settings. The app's log has the reason |
| `migrations_pending` | 503 | The database is not up to date | Look in the app's log for a migration that failed. The server tries again by itself |
| `newer_than_server` | 503 | A newer version has upgraded this database | See [Go back](#3-go-back) |

`"writable": false` also gives 503: the server cannot write to `data`.
