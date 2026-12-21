# Deploy to Fly

Beeline runs on Fly as one app in the `osu-mm` organisation,
`beeline-production`: one machine and one volume in `sjc`, serving
`melittologist.org`. Tracked config:
[`fly.production.toml`](../../fly.production.toml),
[`Dockerfile`](../../Dockerfile),
[`infra/fly/entrypoint.sh`](../../infra/fly/entrypoint.sh). Deploy with
`fly deploy -c fly.production.toml`, and name the app (`--app
beeline-production`) on every other command. There is deliberately no
`fly.toml`, so a bare `fly deploy` fails rather than guessing. The sandbox,
`beeline`, was retired on 2026-11-05 ([below](#the-sandbox-retired)).

The shape is deliberate. Exactly one process may hold
`beeline.duckdb` ([ADR 0005](../adr/0005-app-process-owns-the-store.md)), and
a Fly volume attaches to exactly one Machine — so the platform enforces what
the systemd unit could only ask for. A second machine has no store to open.
Never `fly scale count 2`, and never the `bluegreen` strategy: both want a
machine that cannot get the volume.

## The three things that are not obvious

**Migrations run in the entrypoint, not a `release_command`.** Fly runs
release commands on a temporary machine with no volume mounted, so that
machine cannot see the store — the one job it would be for. The entrypoint
migrates and then `exec`s the app, which is the better shape anyway: Fly
replaces the machine in place, so the store is free for the whole of boot and
there is no window for a second process.

A failed migration fails the boot — but be exact about what that buys. There
is one machine and Fly has already replaced it, so **the site goes down**;
nothing keeps serving the previous release. What it guarantees is narrower and
still worth having: new code never serves against an unmigrated store, and the
machine restart-loops visibly rather than corrupting anything. Recovering means
fixing the migration and deploying again, or booting into maintenance mode and
restoring `beeline.duckdb.pre-migrate`.

**Node is PID 1, never `pnpm`.** pnpm does not forward SIGTERM: it takes the
signal, kills the app, and exits 1 in about a quarter of a second, so the
shutdown handler never runs, the running job is cut off, and the WAL is left
uncheckpointed. DuckDB ≤ 1.5.5 could fail to replay that WAL, leaving the file
unopenable; 2.0 replays it (beeline-c1b).
`kill_timeout` cannot help, because nothing is waiting. Hence
`exec node --import tsx src/app/main.ts`.

**Shutdown settles the running job before it closes the store** (beeline-fth).
On `SIGTERM` the app stops listening, gives whatever job is running a minute to
finish on its own, and past that interrupts it: the job's next step refuses,
the sync's paging loop stops at its next request, and a DuckDB query in flight
is cancelled so its transaction rolls back. The failure is recorded in
`job_run` like any other and the daily schedule retries it after its usual
pause. Only then is the store checkpointed — both catalogs, explicitly, with a
failure said out loud — and closed. A step that throws does not stop the later ones, but time does:
the app waits without a limit for the interrupted job to end, and if shutdown as
a whole runs past 110 seconds the process exits with status 1 without
checkpointing. Normally the whole thing fits inside the 120s `kill_timeout` with room to
spare, which is the point: host maintenance restarts a machine with little
warning and can land inside the 2am window, and the version that closed a busy
connection from an async callback could lose the checkpoint to an unhandled
rejection. A second signal is not handled: Node's default takes over and the
process dies on the spot, which is the escape hatch and exactly the unclean
exit the first signal avoids.

**DuckDB's budgets are stated, not detected.** `BEELINE_DUCKDB_MEMORY_LIMIT`
and `BEELINE_DUCKDB_THREADS` are set in `fly.production.toml` and read by `duckDbConfig`
([`src/db.ts`](../../src/db.ts)). Unset, DuckDB sizes itself from a cgroup
reading and can plan a query against memory the machine will not give it,
which the kernel answers with a kill rather than a spill. Stated, an
over-large query spills to disk: measured, a full legacy promotion completes
with the limit at 244 MiB, 16% slower than uncapped.

## The sandbox, retired

Until 2026-11-05 a second app, `beeline` at `beeline.fly.dev`, ran the same
image as a place to try changes; production was made a new app rather than
the sandbox promoted, so that its store started with no rehearsal print runs
or field numbers (Peter, 2026-10-30, beeline-83b8.1). Once production had run
for two days the sandbox was destroyed, with its machine, volume and secrets.
Its backups from before cutover, and a final archive of its store, private
store and the files written in the app (`sandbox-final-2026-11-05.tar.gz`,
encrypted private store and all, so it needs the private-store key), are in
the subfolder "sandbox, before cutover 2026-11-03" of the backup folder,
which retention ignores because the names are not a backup's.

To stand one up again: a new app and volume, `BEELINE_ENV=sandbox` (which
shows the environment banner and lets the backup job stand down), its own
iNaturalist OAuth app, since an OAuth app holds exactly one redirect URI, and
neither `BEELINE_DRIVE_KEY` nor `BEELINE_BACKUP_FOLDER`. Retention goes by
file name alone ([`src/store-backup.ts`](../../src/store-backup.ts)), so two
apps writing to one folder would each move the other's copies to the bin.

## Production's secrets, address and reports

**Its secrets** were copied from the sandbox machine to machine on
2026-11-02, so that no value passed through a terminal, except the
iNaturalist client id and secret, which are the old system's OAuth app's
(from its `.env` on the old server, renamed from `INATURALIST_CLIENT_*`;
beeline-83b8.3).

**Its address is `melittologist.org`**, and `www.melittologist.org`. Fly holds
a certificate for each name; `fly certs setup <name> --app beeline-production`
prints the records to add. The DNS is at domain.com, and Andony holds it. The
`_acme-challenge` CNAME records can go in ahead of the switch, so the
certificates are issued before any traffic moves; the A and AAAA records are
the switch itself. Sign-in works only once both names point at the app and the
OAuth app's one redirect URI reads `https://melittologist.org/auth/inat/callback`.
Production's responses carry HSTS with `includeSubDomains`
([`src/app/security-headers.ts`](../../src/app/security-headers.ts)), so a
browser that has visited it refuses plain HTTP on every subdomain for six
months: wherever the old system goes under `melittologist.org`, it needs HTTPS.

**Sentry** takes production's reports as `environment` `production`; see
[Errors, logs and job check-ins](#errors-logs-and-job-check-ins).

## One-time setup

Off-host first: the iNat OAuth app. It holds exactly **one** redirect URI —
iNaturalist does not take a list, despite Doorkeeper supporting them
elsewhere — and production's reads
`https://melittologist.org/auth/inat/callback`, matching `BEELINE_ORIGIN` in
`fly.production.toml`. The two move
together or not at all: `BEELINE_ORIGIN` is concatenated into the
`redirect_uri` (`src/app/auth.tsx`), and iNat matches it exactly, on the token
exchange as well as the authorize redirect — so a mismatch fails *after* the
person has signed in and shows only the generic sign-in failure page.
`configFromEnv` refuses a non-bare origin at boot for the same reason.

The DNS for `melittologist.org` is described under
[Production's secrets, address and reports](#productions-secrets-address-and-reports)
above.

```sh
fly apps create beeline-production --org osu-mm   # done
fly volumes create beeline_data --size 10 --region sjc --app beeline-production
fly secrets set --app beeline-production \
  INAT_CLIENT_ID=... INAT_CLIENT_SECRET=...
```

`BEELINE_FEEDBACK_EMAIL` is optional: set, it puts a "Send feedback" email
link in every page's header, pre-filled with the page, time, browser and a
short hash of the session; unset, there is no link. It is a secret only so the
address stays out of this public repository.

`SENTRY_DSN` is optional too: set, the app reports errors, its console log and
each job run to Sentry (see [Errors, logs and job check-ins](#errors-logs-and-job-check-ins));
unset, it reports nothing and behaves exactly the same.

`ECDYSIS_USERNAME` and `ECDYSIS_PASSWORD` are the Ecdysis login the
`ecdysis-fetch` and `ecdysis-taxonomy` jobs sign in with ([Ecdysis](#ecdysis)); set both or neither,
since half a login stops the app at boot.

`IDEAL_LOGIC_KEY` is the key Ideal Logic issued for its registrations API,
which the `ideal-logic-registrants` job reads each night
([Registrations, from Ideal Logic](../architecture/ideal-logic.md)). Unset,
the job fetches nothing and says so. The API allows 100 requests a day, so
do not test the key in a loop.

`REGISTRATION_EMAIL_KEY` keys the fingerprints of the registrations' email
addresses, with which a person who signs in with a confirmed iNaturalist email
is linked to the registration that has the same one. Generate it once with
`openssl rand -base64 48` and set it with `fly secrets set`. It must decode to
at least 32 bytes, or the app refuses to boot and says so. Unset, nothing is
fingerprinted, nobody is linked at sign-in, and the nightly job says so in its
detail. Changing it is safe: the next night's job replaces every fingerprint.
Keep it out of the store and its backups, since the fingerprints are only as
private as this secret is
([why](../architecture/ideal-logic.md#linking-at-sign-in)).

`BEELINE_DRIVE_KEY` is the service account's JSON key, whole, that the
`store-backup` job writes with ([Backups](#backups)); `BEELINE_BACKUP_FOLDER`,
in `fly.production.toml`, is the folder. Set both or neither, as with Ecdysis.

`OLD_BEELINE_USERNAME` and `OLD_BEELINE_PASSWORD` are an admin login on the
old Beeline at old.melittologist.org, which the `legacy-copy` job copies every
printed specimen in with (beeline-83b8.18) and the `legacy-volunteer-import`
job reads volunteers' determinations back with (beeline-c43w,
[the legacy-format export](../architecture/the-legacy-format-export.md)).
Make the account in the old Beeline's admin page, keep it for these jobs alone,
and set both or neither. Without them both jobs fail every night in production,
as the backup does. Try the login first from a workstation with
`pnpm legacy:copy <store copy> --dry-run`, which signs in and reads the old
system but sends nothing.

Then deploy, and fill the volume. **Deploy into maintenance mode first.** An
app that boots against an empty volume has no store; the entrypoint refuses to
start rather than letting `openAppDb` create an empty one and crash-loop while
you upload 266 MB into the path it keeps re-creating — which would be two
writers on a half-written file (ADR 0005).

The store must be a **reseeded** one — check with `pnpm db:migrate --check`
first, because a store shaped before beeline-6e9 cannot be migrated forward
and will boot into 500s on every listing
([ADR 0006](../adr/0006-migrations-for-deployed-stores.md)).

```sh
fly deploy -c fly.production.toml --env BEELINE_MAINTENANCE=1
fly ssh sftp shell --app beeline-production
#   put beeline.duckdb                       -> /app/data/beeline.duckdb
#   put data/corrections.csv                 -> /app/data/corrections.csv
#   put data/person-overlay.csv              (and sample-overlay, person-change and
#                                             sample-change, the frozen old log — the files a
#                                             rebuild cannot reconstruct; the sample snapshot
#                                             and the newer entries are in the store, and a
#                                             copy's data/sample-state.csv, if it has one, is
#                                             put beside it as it is. NEVER put an archive's
#                                             sample-journal.csv over the machine's: see
#                                             "Restoring and the drill")
#   put data/secrets/inat-oauth-token        -> /app/data/secrets/
fly machine update --env BEELINE_MAINTENANCE= <id> --app beeline-production
```

`data/secrets/inat-oauth-token` is easy to forget and nothing fails until 2am:
the nightly mints its 24h JWT from it (`src/app/jobs/registry.ts`) and aborts
the whole run rather than syncing anonymously. It cannot be minted on the
machine — `pnpm inat:login` is a browser flow — so run that on a workstation
and upload the file, mode 600.

The DEM tiles are the exception: 1.7 GB across 123 files on the sandbox, the last count,
from two public datasets that want no credential. The nightly fetches the
ones it needs by itself, up to 25 a night (beeline-z08), so a new volume fills
over a few nights; to fill it at once, run `pnpm elevation:fetch` **on the
machine** rather than uploading them — see below.

There is no private store to set up: sessions and sign-in records are tables
in the store itself since 2026-11-05 (beeline-4tdh). Until then they were in
an encrypted `private.duckdb` beside it ([ADR 0003](../adr/0003-private-data-store.md));
production's rows were carried across at its first boot after the change, and
the app no longer reads such a file.

## Deploying a change

`fly deploy -c fly.production.toml`. The machine is replaced in place: migrations run, then the app
starts. Downtime is one boot.

**Deploy the code only when the CPU burst balance is full.** The first boot of the release that moved the sample
entries into the store imports a 13 MB snapshot file, which at the baseline speed (12% of a core) took about 90
seconds in the measurement of 2026-12-07; with the balance empty the machine is held to that speed for the whole
boot, and a boot that runs long makes the health check fail. Read the balance in Fly's metrics (Grafana at
`fly-metrics.net`, or `fly_instance_cpu_balance` for the app, the same series the `resource-budget` job reads in
[`src/fly-usage.ts`](../../src/fly-usage.ts)), and deploy once it has recovered. The balance bottoms out near 1
when it is spent. `grace_period` in `fly.production.toml` is left as it is.

**Before deploying the code that imports the snapshot file.** This release has no migration (the migration went
out apart, as 0142), so the machine copies nothing aside before the first boot. Do these first:

1. Have a copy of the store from just before: run the `store-backup` job from `/jobs` right before the deploy, or
   deploy soon after the nightly.
2. Check the live `data/sample-state.csv` on the machine (`fly ssh console`): its header is one this code reads (the
   line `store,<identity>,<last id>` or `store,<identity>,<last id>,colliding_by_id`, then `sample_id,` and the
   columns), and it has no row whose first cell (the id) is empty. The import refuses a file that fails either, and the
   boot then stops.
3. Deploy with the CPU burst balance full (above).

**A failed boot is not rolled back for you.** A refused or failed import makes the app exit with the reason in
`fly logs` (and in Sentry) without listening. On Fly there is one machine and it has already been replaced, so the
site is down and the machine restarts the app over and over, and each start repeats the import. Roll back by hand:
find the previous image with `fly releases --image --app beeline-production`, then
`fly deploy -c fly.production.toml --image <ref>`. **Never move `sample-state.csv` aside on production to get the app
up**: the app would then take the store as a fresh baseline and swallow, unrecorded, every edit made since the
snapshot was last written (the import now refuses a file that is missing or unreadable beside a frozen log that has
entries, so the boot stops there too).

**After the boot, confirm three things** before calling the deploy done: the log line
`sample snapshot imported from <path> into the store: N row(s)` (`fly logs`); that `data/sample-state.csv.imported`
exists and `data/sample-state.csv` does not; and that `data/sample-journal.csv` exists, with its header, and with the
rows the import wrote to `sample_change` (none, when the import found nothing to record).

**The table `change` (migration 0156, beeline-bwhx).** The migration and the code that writes to the table go out in one deploy. Sent apart, as 0142 was, the old code would write entries with no act until the second deploy, and the boot would report them. The migration creates `change` and the view `change_fault`, writes one row of `change` for each distinct `change_id` in `sample_change` (608 acts on the copy of 2026-12-20), and restates three comments. It takes the one value an act's entries state for the instant, source, author, person, reason and job run, ignoring NULL and the empty string. **If the entries of one act state two different values for any of them, the migration fails and writes nothing**: the error reads `migration 0156-change.sql: `, then DuckDB's error text, which says `the entries of change <id> state two different values for <what>`; the runner rolls the migration back, and it is not recorded. A failed migration means the site is down: the machine restarts over and over on the new image, each start failing the same way, with the copy made before migrating still in place (`beeline.duckdb.pre-migrate`, see [the pre-migrate copy](#the-pre-migrate-copy)). That is still better than a wrong row, which could never be removed. So **run the guard's query on the morning's copy before the deploy**, with `pnpm store:query` (see "Asking the store a question while the app runs"); it must return no row:

```sql
SELECT change_id, count(DISTINCT changed_at) AS instants, count(DISTINCT nullif(source, '')) AS sources, count(DISTINCT nullif(author, '')) AS authors, count(DISTINCT author_person_id) AS persons, count(DISTINCT nullif(reason, '')) AS reasons, count(DISTINCT job_run_id) AS job_runs FROM sample_change GROUP BY change_id HAVING count(DISTINCT changed_at) > 1 OR count(DISTINCT nullif(source, '')) > 1 OR count(DISTINCT nullif(author, '')) > 1 OR count(DISTINCT author_person_id) > 1 OR count(DISTINCT nullif(reason, '')) > 1 OR count(DISTINCT job_run_id) > 1
```

If it returns a row, do not deploy: the act's entries need a decision about which value is right, which is Peter's. On the day of the deploy the evidence is the boot log: no line about `change_fault` and no report in Sentry. `pnpm store:query` reads the copy the nightly keeps, which has no `change` table until the next nightly, so the count check cannot be made that day. The next morning, check that `SELECT count(*) FROM change` equals the count of distinct `change_id` in `sample_change`, and that `change_fault` is empty. **Going back to a release older than this one, then forward again.** The older release ignores `change`, and writes entries for its passes with no row for their act. After going forward again the boot reports them (a warning in `fly logs` and in Sentry: how many entries have no row in `change` or disagree with it), and the migration cannot repair them, because the ledger records it as applied. Run the `record-missing-changes` job from `/jobs` (or `POST /api/v1/jobs/record-missing-changes` with an API key): it writes a row for each act that has entries and none, by the migration's rule, with the app up, and says how many it wrote; a second run writes none. If it refuses because the entries of an act state two values, it names the act and writes nothing.

**Rolling back past migration 0123, then forward again** (beeline-ni5m.15). The old code writes a sample's method as written without its `sample_method` row, so after the release goes forward again the nightly's last check ("check stored sample methods") fails until the rows are repaired. Repair them with the app stopped, with these two statements in this order, which are also in the header of `migrations/0123-a-controlled-list-of-methods.sql`. The first repairs the methods and counts from `method_text` and the count the old code wrote into the effort; the second writes the old effort column from the stored count (a sample with no method has no count, so its effort is emptied):

```sql
MERGE INTO sample_method m
USING (SELECT s.entity_id AS sample_id, t.method_code,
              CASE WHEN d.is_trap THEN coalesce(
                TRY_CAST(nullif(regexp_extract(s.sampling_effort, '^([1-9][0-9]{0,5}) .+$', 1), '') AS INTEGER),
                t.trap_count) END AS trap_count
       FROM sample s JOIN method_text t ON t.text = s.protocol JOIN method d ON d.code = t.method_code) x
ON m.sample_id = x.sample_id
WHEN MATCHED AND (m.method_code IS DISTINCT FROM x.method_code OR m.trap_count IS DISTINCT FROM x.trap_count)
  THEN UPDATE SET method_code = x.method_code, trap_count = x.trap_count
WHEN NOT MATCHED THEN INSERT (sample_id, method_code, trap_count) VALUES (x.sample_id, x.method_code, x.trap_count)
WHEN NOT MATCHED BY SOURCE THEN DELETE;

UPDATE sample SET sampling_effort = x.expected
FROM (SELECT s.entity_id AS sample_id,
             CASE WHEN m.trap_count IS NULL THEN NULL
                  ELSE concat(m.trap_count, ' ', m.method_code, CASE WHEN m.trap_count = 1 OR lower(m.method_code) LIKE '%s' THEN '' ELSE 's' END) END AS expected
      FROM sample s LEFT JOIN sample_method m ON m.sample_id = s.entity_id) x
WHERE sample.entity_id = x.sample_id AND sample.sampling_effort IS DISTINCT FROM x.expected;
```

**A deploy while a samples file is being applied** (beeline-kgyd.4.10) loses nothing. The `apply-uploads` job stops at a row boundary when the machine is told to shut down (a minute's grace, the nightly's rule; a row cut short by the interruption stays `pending` too, never refused), the rows it did have their outcome and the rest stay `pending` in `upload_sample_outcome`, and the scheduler starts the job again within a minute of the app coming back. The uploader's page shows "Applying: N of M" meanwhile. A creation already begun when the machine is told to stop is finished, not cut off (one creation behind the print runs' lock, seconds); none begins after. Migration 0110 adds two empty tables and two columns on `upload_applied`; no existing row changes. An upload the job stopped on because of an error (the Jobs page shows the job failing, and Sentry has the error) is left alone until staff press Try again on its page.

**A change to the curated person overlay is not live after a deploy.** The
app reads `ingest/person-overlay.csv` at boot only to guard the admin seed; it
applies nothing from it. Only a legacy promotion, `pnpm person:apply`, and the
People screen's own saves do. So a merged overlay row — a person created, an
account bound, an admin granted — changes nothing on a deployed store until it
is applied there, and a person who exists only in that file still cannot sign
in. After the deploy is healthy:

```sh
fly machine update --env BEELINE_MAINTENANCE=1 <id> --app beeline-production --yes
fly ssh console --app beeline-production -C "sh -c 'cd /app && pnpm person:apply'"
fly machine update --env BEELINE_MAINTENANCE= <id> --app beeline-production --yes
```

`person:apply` prints how many rows it applied and lists any it could not
resolve — a row naming a person the store does not hold, say. An unresolved
row is reported and skipped, not an error: it changes nothing, and since
applying is idempotent the fix is to correct the row and run it again. The
next boot then logs `recorded N person change(s) made while the app was
down`, which is the applied rows reaching the change log, attributed to the
pass rather than to a person. `N` counts what *changed*, not what was applied:
replaying a row the store already agrees with changes nothing, so on
2026-09-17 the whole overlay went on as 417 rows and the boot recorded 7, all
of them one new person.

**Maintenance mode answers the health check.** While the app is stopped, a
small responder (`src/app/maintenance.ts`) answers `/healthz` with 200 and
every other path with a 503 page saying Beeline is down for maintenance, and
never opens the store. So switching into the mode — `fly machine update` or
`fly deploy -c fly.production.toml --env BEELINE_MAINTENANCE=1` — finishes in a boot, like any other
update. Until 2026-10-04 nothing listened: the update sat for five minutes on a
check nothing could pass, holding the machine's lease, so the update back out
had to wait for the lease to lapse, and a deploy into maintenance always
reported a timeout. If the responder itself ever fails to start, the entrypoint
says so in `fly logs` and holds the machine up anyway, since a shell is what
the mode is for; the check then fails as it used to, and the wait is back.

**IP allocation can fail on an app's first deploy.** The sandbox's did, with
an internal error (`org_slug is only supported with private_v6 type`),
leaving it with no addresses. `fly ips allocate-v6 --app beeline-production`
and `fly ips allocate-v4 --shared --app beeline-production` fix it; check
`fly ips list --app beeline-production` if the hostname does not resolve.

**The first boot after the release of beeline-vdd3 (2026-12)** gives about 1,900
samples that share a collector, number and date with another a row in
`data/sample-state.csv`, which grows by about 1.3 MB, and appends nothing for
them, and files one `shared_reference` line in `data/sample-change.csv` for
each reference they share. Read the boot log for `N samples that share a collector, number and date
with another were given a row`: N should be about 1,900 on the first boot and
the line should not appear again. Confirm the boot by that message and by the
snapshot's first line ending in `,colliding_by_id`, not by how much the log
grew: ordinary changes made while the app was down land at that boot too. Rolling back to a release older than this
one makes the next boot re-baseline the snapshot and lose the changes made
since.

The 198 counties of 2 December that the log lacked were filed afterwards, by two
jobs that ran only when someone started them, `county-stamp-backfill-dry-run`
and `county-stamp-backfill-apply`. The apply ran on production on 2026-12-03
(198 samples, 3,880 entries; a rerun found all of them already filed), and the
jobs and their code were removed with the release that moved the entries into
the store (beeline-j5bd), because they wrote to a file that is now frozen.

## Running a CLI against the store

The store is reachable only from inside the single machine that also runs the
app, and a stopped machine cannot be reached at all. Maintenance mode is where
you stand:

```sh
fly machine list --app beeline-production
fly machine update --env BEELINE_MAINTENANCE=1 <id> --app beeline-production   # app down, volume mounted
fly ssh console --app beeline-production
  cd /app && pnpm db:reseed data/beeline.duckdb data/new.duckdb   # etc.
fly machine update --env BEELINE_MAINTENANCE= <id> --app beeline-production    # back to serving
```

This is where `pnpm db:reseed`, `pnpm person:apply`,
`pnpm person:orcids`, `pnpm inat:fetch-orcids`, `pnpm disposition:load`, `pnpm determinations:load` and
`pnpm elevation:fetch` run. A list of confirmed ORCID iDs names people, so it
goes up with `fly ssh sftp put --app beeline-production` into `data/` and never into git; so does a
staff inventory file (`data/dispositions/<file>.xlsx`, loaded with
`pnpm disposition:load data/dispositions/<file>.xlsx data/beeline.duckdb --by "<name>" --on <date>`,
which leaves what it could not place in `<file>.xlsx.held.csv` beside it), and a file someone sent, stored with `pnpm received:store`, is fetched on the machine itself with `pnpm received:fetch <drive-id>` (the machine's `BEELINE_DRIVE_KEY` is the account that stored it) and loaded with `pnpm determinations:load data/received/<id> data/beeline.duckdb` after a `--dry-run`. The image
has `curl` and `jq` for asking iNaturalist or Ecdysis something with the
machine's own secrets, `unzip`, `ps`/`top`/`free` for watching a long run, and
`less`. It has no editor. It has the `duckdb` command, on exactly the
version inside `@duckdb/node-api` (a test holds the two together, because a
newer command could write a store format the app cannot read), for a query by
hand in maintenance mode only: `duckdb -readonly data/beeline.duckdb`. What to run
after a change under `ingest/`, and why re-fetching is not the fix, is
[below](#re-deriving-the-model-after-a-promotion-change).

The CLIs do not read `BEELINE_DB` for the store they open: `inat:sync` takes
`--db <path>`, and `inat:promote`, `inat:fetch-places` and `legacy:promote`
take it as their first positional argument, defaulting to `./beeline.duckdb` —
which on the machine is a store that does not exist and would be created empty.
Name `data/beeline.duckdb` every time. A promotion pointed at the live store
records into the change logs; pointed anywhere else it says so and records
nothing. Syncing one project by hand — the 2026-09-23 case was project 99706
after rainhead was made its manager, so that its obscured observations arrive
with their true coordinates — is:

```sh
wc -l data/sample-journal.csv                   # before: expect hundreds to low thousands appended, never ~1M (beeline-hrw)
INAT_JWT=<minted> pnpm inat:sync 99706 --db data/beeline.duckdb   # the CLI reads INAT_JWT or data/secrets/inat-jwt; the machine
                                                                  # holds only the OAuth token — mint from it as mintJwt does (src/app/jobs/registry.ts)
pnpm inat:fetch-places data/beeline.duckdb
pnpm inat:promote data/beeline.duckdb
wc -l data/sample-journal.csv
```

## Asking the store a question while the app runs

A lookup does not need maintenance mode, and does not need a backup
downloaded. Maintenance mode is for a command that opens the live store, which
only one process can hold. `pnpm store:query` opens a different file: the copy
of the store that the nightly backup leaves in `data/query-copy/`
([Backups](../architecture/backups.md)), which no process holds open. So it
runs over `fly ssh` with the app serving:

```sh
fly ssh console --app beeline-production -C "sh -c 'cd /app && pnpm --silent store:query \"SELECT count(*) FROM sample\"'"
```

A statement with quotes of its own is easier sent on standard input, with `-`
in place of the statement:

```sh
fly ssh console --app beeline-production -C "sh -c 'cd /app && pnpm --silent store:query -'" < lookup.sql
```

It answers one `SELECT`, as a tab-separated table with a header row (`--json`
for the whole result), and says on standard error how many rows there were and
when the copy was made. The copy is taken at 3am Pacific, so the answer is up
to a day old; a question about this minute's data still needs a page of the
app or maintenance mode. `--rows <n>` and `--timeout <seconds>` raise the
limits (5,000 rows and 10 seconds by default), and `--explain` prints the plan
without running the statement. The query runs in a process of its own that is
killed at the time limit and at 768 MB of memory, so a heavy one cannot take
the app down with it; it then answers `timeout` or `memory`.

A query that needs more than the 256 MB DuckDB is given (a large sort, or a join
that builds big intermediate results) also answers `memory`, saying it would
have to spill. That is deliberate: DuckDB would otherwise write temporary files
beside the copy, its size cap is not enforced, and the volume is the one the
live store writes to. So `store:query` never spills (its temporary directory is
a path that cannot be created, `openQueryCopy` in `src/db.ts`) and nothing is
written. Make the query smaller: select fewer columns, filter or aggregate
before joining, or run the pieces as separate queries.

There is no way to do this over HTTP, on purpose (Peter, 2026-11-13): a server
that accepts SQL from the internet has one key between a stranger and a copy
of everything, and whoever needs a lookup already has this shell.

## Re-deriving the model after a promotion change

> **Refused on production from its first print run (3 November 2026).** A
> reseed carries no print run and no minted field number, so the new store's
> next run would issue numbers that are already on pins; and legacy promotion
> rebuilds the people, samples and specimens those runs hang off. So
> `pnpm db:reseed` refuses a source store that holds any row in `print_run` or
> `minted_field_number`, and `pnpm legacy:promote` refuses a target that holds
> any, both before changing anything and with no override
> ([`src/registry-guard.ts`](../../src/registry-guard.ts), beeline-83b8.13).
> `db:reseed` and `pnpm db:build` also refuse to delete a target that holds
> any. **Never move a store that has not printed over one that has.** The
> app refuses to boot on a store that holds fewer print runs or minted field
> numbers, or a lower highest number, than `data/registry-mark.json` records
> this deployment has held
> ([`src/registry-mark.ts`](../../src/registry-mark.ts), beeline-l3w7), so
> the machine fails its health check instead of serving a store whose next
> run would issue numbers already on pins. The fix is to put back the store
> that held them. Delete the mark only when losing those numbers is
> understood and accepted, such as restoring a backup after the live store
> was destroyed; the next boot starts it again from the store it finds.
> This remains the procedure for any store that has printed nothing; a sandbox
> store holding rehearsal runs is refused as well. How a promotion-rule change
> reaches a store that has printed is not decided (beeline-131s): carry the
> print runs and minted numbers across a reseed by natural key, or make
> corrections and migrations the only way to change such a store.

Migrations carry a change to the **schema**. They cannot carry a change to
**promotion**, the rules that derive the model from staged rows, so after one
the store is shaped right and derived wrong, and `pnpm db:migrate --check`
sees nothing, because no table has drifted. Check after any change under
`ingest/`. The same procedure is the answer to a schema change that cannot be
migrated at all, such as dropping a column from `person`, which nine tables
reference ([ADR 0006](../adr/0006-migrations-for-deployed-stores.md)).

Re-promoting is the fix and re-fetching is not, because the staged sources are
already in the store: `legacy_occurrence`, and the `observation_*` rows whose
presence proof deletion detection reads (beeline-3hj). `pnpm db:reseed` builds
a fresh store from `schema/*.sql` and carries exactly those across,
renumbered, with the tables promotion cannot recompute (`inat_place`, the
Ecdysis thesaurus). Then the promotions run over the new store.

Deploy the code first, since the reseed runs the new rules. Then, in
maintenance mode ([above](#running-a-cli-against-the-store)), write the steps
as a script in `data/`, named for the day, and run it with `nohup` so that a
dropped SSH session does not stop it, its log beside it:

```sh
nohup sh data/reseed-<date>.sh > data/reseed-<date>.log 2>&1 &
```

The script builds `data/beeline-new.duckdb` from the live store and never
writes the live one. The usual steps, in order: `pnpm db:reseed
data/beeline.duckdb data/beeline-new.duckdb`, `legacy:promote`,
`inat:fetch-places`, `inat:promote`, `inat:backfill-accounts`,
`elevation:derive`, then the loads a reseed does not carry —
`ecdysis:load data/ecdysis/44 <new> --prefix WSDA_` and `worksheets:load
data/worksheets <new>` — each naming `data/beeline-new.duckdb`, and finally
`chown -R node:node` over what it wrote, since the shell is root and the app
is not. Loading a new legacy pull adds `legacy:load` after the reseed
([Legacy pulls](#legacy-pulls)). The scripts already on the volume
(`data/reseed-*.sh`) are the worked examples, with the reasons for each step in
their comments; copy the latest.

**Leave `BEELINE_DB` set to the live store.** A change log belongs to one
store, and each promotion records into the change logs only when its target
is that store. Pointed at the half-built new one, every step would record its
intermediate state as changes nobody made, which on 2026-09-15 appended 70,380
false sample entries (beeline-6cr). Left alone, each step says it is not
recording, and the app's first boot on the new store records the net
difference once, as `reconcile`. Read the boot log for `recorded N sample
change(s) made while the app was down`: a large N is either the promotion
change that was the point of the rebuild, or a derivation that went wrong.

Once the counts look right, swap, keeping the old store until the app has been
checked against the new one:

```sh
ls data/beeline.duckdb.wal       # must not exist: a WAL left beside a store is replayed onto it
mv -f data/beeline.duckdb data/beeline-prev-<date>.duckdb
mv -f data/beeline-new.duckdb data/beeline.duckdb
```

Then leave maintenance mode. Sessions and sign-in records survive: a reseed
carries them, since they are keyed by the iNaturalist user, not by the person
number a reseed redraws (beeline-ten). The overlays in `data/` replay onto the
new store during promotion, which is what they are for. Delete old
`beeline-prev-*` stores when the volume needs the room. Rehearse on a copy of
the store first when the change is large: comparing the two side by side is
how 1,019 new findings turned out to be the sandbox catching up rather than a
regression.

## Admitting a person who has no records

Promotion makes people from the records, so somebody who collects nothing,
such as staff, an intern or a coordinator, is in no store and cannot sign in:
what lets a person in is an iNaturalist account bound to a person. Add them
at **People → Add a person** (`/people/new`, beeline-2c3.33): it looks the
account up on iNaturalist, and writes the same overlay rows as every other
decision about a person, applied at once. Nothing needs deploying. The page
also lists everyone turned away at sign-in, each a click from the form.

Somebody whose collection records are waiting is added from Unknown
collectors instead, which also makes those records into samples; the form
says so and links there.

## The taxonomy's reference

The curated taxonomy is matched against the taxonomic thesaurus of Ecdysis
(beeline-7gob): `ecdysis_taxon` holds every insect name Ecdysis has at the
ranks the tree admits, and `animal.ecdysis_tid` is read against it. The
machine fetches it itself — Symbiota exports it to a signed-in session (the
`ECDYSIS_USERNAME` login, since Ecdysis's CAPTCHA turns everyone else away,
beeline-p3gc), about three minutes of requests and a 72 MB CSV in `/app/data/ecdysis-taxonomy/` — so
fetch while the app runs and stop it only for the load, which writes the store:

```sh
fly ssh console --app beeline-production -C "sh -c 'cd /app && pnpm ecdysis:taxonomy --fetch-only'"
fly machine update --env BEELINE_MAINTENANCE=1 <id> --app beeline-production    # the load writes the store
fly ssh console --app beeline-production -C "sh -c 'cd /app && pnpm ecdysis:taxonomy --cached'"
fly machine update --env BEELINE_MAINTENANCE= <id> --app beeline-production
```

`--cached` loads the last fetch into the machine's `BEELINE_DB`, replaces the
table and re-matches every node in one transaction, in about three seconds,
and refuses a fetch with no name at a rank the tree admits. A reseed carries
the table and legacy promotion re-matches the tree it rebuilds, so this is
needed only when Ecdysis's names should be read again — they change name by
name, with no releases. Until it has run, `animal_ecdysis` answers
`not loaded` for every node. A store migrated past 0058 keeps the old
`animal.itis_tsn` column, unread, until its next reseed.

### The first filing under subfamilies and tribes (beeline-stoi)

After the deploy that brings in the subfamily, tribe and subtribe ranks
(migration 0122), run the `ecdysis-taxonomy` job once to file the tree under
Ecdysis's subfamilies, tribes and subtribes: `POST /api/v1/jobs/ecdysis-taxonomy`
with an API key, which starts the job on the running app. It fetches and
loads as the weekly run does, in one transaction, so a failed fetch or a
refused load leaves the store as it was. Until it runs, the filing finds no
subfamily or tribe in the loaded thesaurus and does nothing, so the nights
between the deploy and the job are harmless.

- **When.** Start it in the evening, not in working hours: the fetch holds
  about 1.3 GB on a 3 GB machine, and the load holds a write transaction for
  a few seconds.
- **What a good report looks like.** On a copy of production's store of
  2026-11-23 it moved 118 genera (the first ten named, then the count),
  created 94 intermediates (31 subfamilies, 50 tribes, 13 subtribes), placed
  every one, said no filing moves were pending, and counted 33 nodes the rule
  does not reach (16 families and 17 species, none of them genera).
- **The next night.** The 3am `ecdysis-fetch` job loads the kept archives
  even when Ecdysis has not changed, and that load re-records the 83 Ecdysis
  records that were filed under a family (65 Eumeninae, 18 Tenthredininae) under
  their own names: its report says 83 re-recorded, and the legacy-format
  export that follows carries those rows with `taxonRank` Subfamily. Later nights
  re-record none.
- **Rolling back the code** after the job has run is harmless: the old code
  reads `animal.parent_id`, so genera show under their families again and the
  94 new nodes show with nothing below them.

A dev store reseeded from a copy made before those ranks were kept needs
`pnpm ecdysis:taxonomy --cached`, which the filing step says when it finds no
subfamily or tribe in the thesaurus.

### The first filing under subgenera (beeline-2zst)

After the deploy that brings in migration 0144, run the `discoverlife` job at
once: `POST /api/v1/jobs/discoverlife` with an API key. The migration only adds
the columns and restates the views; it files nothing. Until the job runs,
`animal_filing_stale` lists about 2,551 rows (every species Discover Life
places under a subgenus), and the first weekly refresh or adoption would do
the whole move, with 190 nodes created, inside its own transaction. The job
does it in one transaction after fetching the checklist, and reports how many
species moved, the nodes created, the bees it does not place, and that no
filing moves are pending.

## The gazetteer

The nightly names each sample's locality from its coordinates, out of a
gazetteer of public place names and outlines
([Localities from coordinates](../architecture/localities-from-coordinates.md),
beeline-7i6). Unlike the DEM tiles, the machine cannot fetch it itself: it is
built from about 2 GB of downloads, most of them OpenStreetMap extracts. So
build it on a workstation and put the file up. It is read only while the
nightly's "name localities" step runs, so it can be replaced while the app
serves; put it beside its place and move it in, so no run ever opens half a
file:

```sh
pnpm locality:fetch                      # once; later runs keep what is there
pnpm locality:gazetteer                  # about a minute → data/gazetteer.duckdb
fly ssh sftp shell --app beeline-production
#   put data/gazetteer.duckdb  -> /app/data/gazetteer.duckdb.new
fly ssh console --app beeline-production -C "mv -f /app/data/gazetteer.duckdb.new /app/data/gazetteer.duckdb"
```

Each build has its own id, so the next nightly names every sample again,
about 70,000 on the sandbox, and tests every sample again for the areas it
lies inside ([Areas](../architecture/areas.md)). Until a gazetteer is there,
the nightly's detail reads "localities: no gazetteer on this machine" and
nothing else changes; a gazetteer built before the wildernesses were added
still names localities, and the detail reads "areas: the gazetteer predates
them; rebuild it" until it is replaced. One built before refuges, parks and
islands became areas (2026-11-17, beeline-9jd4) finds wildernesses, counties
and ecoregions as before and none of those, so `/areas` lists no refuge until
a gazetteer built since is uploaded. To see the names straight away, run
`pnpm area:derive data/beeline.duckdb` and `pnpm locality:derive
data/beeline.duckdb` in maintenance mode, as for any CLI that writes the
store. Rebuild when a
source changes enough to matter: a new Census vintage, BC's boundaries, a
refuge added. Delete the files in `data/gazetteer-sources/` to fetch them
again; `pnpm locality:fetch` itself replaces a boundary file that was
downloaded before its source's id was asked for.

## The pre-migrate copy

When a boot finds pending migrations it copies the store to
`beeline.duckdb.pre-migrate` first, and on success rotates that to
`.pre-migrate.last`. An existing `.pre-migrate` is never overwritten: a
migration that fails part-way leaves the earlier ones committed and the
machine restart-looping, and a blind copy on the second boot would replace the
pristine store with the half-migrated one, seconds after the failure.

To restore one, boot into maintenance mode and move it back over
`beeline.duckdb` — **and delete any `beeline.duckdb.wal` beside it first**, or
DuckDB replays the newer WAL onto the older file.

## Errors, logs and job check-ins

With `SENTRY_DSN` set ([`src/app/error-reporting.ts`](../../src/app/error-reporting.ts),
beeline-8w6.1), the app sends Sentry five things, tagged with `BEELINE_ENV` as
the environment and the Fly deployment as the release:

- **Errors.** A request that fails with a 500 is reported with its route
  pattern (`GET /samples/:id`, never the id), the signed-in iNaturalist
  login, and a `reference` tag; a failed job is reported with the job's name.
  The reference is the eight hex digits the person's error page shows and
  their feedback email carries ("Error reference: …"): search Sentry for
  `reference:<it>`, or `fly logs` for `[<it>]`, which ends the failure's log
  line.
- **The console log.** Every `console.log`, `warn` and `error`, searchable,
  and kept past the rolling window `fly logs` shows — which is where the boot
  pass's `recorded N sample change(s)` line lives.
- **Listing usage.** Each request to `/samples`, `/specimens` or `/people`,
  page, CSV or Excel file, is counted as the metric `listing.view` with the scope, sort,
  page band and the filters in use as attributes — which filters, never what
  was typed in them — and whether the viewer was staff, a volunteer, or staff
  impersonating one. Query it in Sentry's metrics explorer, grouped by
  `filters` or `sort`.
- **Request durations.** Every request records the metric `request.duration`
  in milliseconds ([`src/app/request-timing.ts`](../../src/app/request-timing.ts)),
  with the route pattern, method and status as attributes: a route's p95 over
  time is a query grouped by `route`, and a Sentry alert on it is how a page
  getting slower gets noticed. A request over a second also logs
  `[request] slow: GET /samples/:id took 2345ms (status 200, signed in as …)`,
  so search the log for `[request] slow` to see which pages and whose. It is
  the time to a response; a listing's CSV or Excel file fetches its rows after that, as the
  client reads, so that time is its own metric, `csv.generation` — the time
  its pages spent in the store, by listing and by whether the download
  completed, failed or was abandoned — with its own slow line past a second.
  It leaves out the client's connection, so a slow download over a slow link
  is not a slow server.
- **Job check-ins.** Every job sends its runs as check-ins to a cron monitor
  named after it, which Sentry creates on the first run from the schedule the
  scheduler already uses. **Only `nightly-pipeline`'s is active**: Sentry's
  free plan includes [one cron monitor](https://docs.sentry.io/pricing/quotas/manage-cron-monitors/),
  and more need a pay-as-you-go budget, so when the organisation's trial of
  the Business plan ended on 2026-10-12 Sentry disabled the other eight, and
  it drops their check-ins. So Sentry says when the nightly fails
  or has not started by the end of the night window, and about any other job
  only through the error a failed run reports and through the uptime monitor
  below. Which monitor holds the one slot is set on Sentry's Crons page.

A Sentry uptime monitor polls [`/healthz/jobs`](#knowing-the-nightly-is-running)
every five minutes and alerts after two failures in a row. It is the plan's
one uptime monitor, which is why it watches `/healthz/jobs` rather than
`/healthz`: `/healthz/jobs` reads the store, so it fails when the app is down
or the store cannot be read as well as when a job is failing or overdue,
while Fly already restarts the machine on `/healthz` itself. A monitor alerts
only through an alert it is connected to, and until 2026-10-24 neither was, so
neither had ever told anybody anything. Both are now connected to the alert
"Monitors: production or its jobs are down, or the nightly failed", which
emails Peter when a monitor's issue first appears, comes back after being
resolved, or recurs. A new monitor needs connecting to it too. Tested on
2026-10-24 by pointing the monitor at an address that answers 401: the email
arrived within a minute of the second failed check, once Peter had turned on
alert emails in his own Sentry notification settings, which were off and
which an alert's own settings do not override (beeline-997i). Anyone else to
be told needs the same setting, and adding to the alert's actions. All of this
lives in Sentry's settings, not in this repo.

**What never leaves the machine.** An error from DuckDB quotes the value it
choked on, and a stack frame's locals hold the row being read. So the SDK
collects no request body, query string, cookie, header other than the user
agent, database parameter or local variable. Every message that does go —
exception text, log line, breadcrumb — is passed through `redact` first:
anything quoted, any decimal with four or more places (every coordinate this
store holds), tokens, and email addresses are replaced. Log a message as a
string, not as an object: the log integration serialises an object as JSON,
whose every key is quoted and so redacted into nothing.

## The machine's budget

The machine is `shared-cpu-2x`, 3 GB with 1 GB of swap (2 GB until
2026-10-04, beeline-1w2d), and a volume Fly grows by 5 GB at 80% full — 10 GB
until a failed reseed filled it on 2026-10-04, 15 GB since ([`fly.production.toml`](../../fly.production.toml)). What it actually used,
2026-09-12 to 10-01 from Fly's own metrics: a normal day ~0.003 cores and
0.5–0.65 GB of memory, no swap, ~2.4 GB on the volume, no OOM kills. The one
limit it reaches is the **CPU burst balance**: a shared vCPU may run above its
baseline only while the balance lasts, and a reseed or a large manual load
empties it and is held to the baseline for the rest of the run — 15–40
minutes on each of the three days it happened, and most likely why the
2026-10-01 reseed took 38 minutes where the 09-28 one took 23. Memory peaked
at 1.4 GB during those runs.

The `resource-budget` job reads the last 25 hours at 4am Pacific
([`src/fly-usage.ts`](../../src/fly-usage.ts)) — a day and an hour, because
it starts just before the legacy export, so the previous morning's export
peak sits at the very start of its window and an exact day let a few seconds
decide whether it counted — and **fails** when a limit in
`BUDGET` was crossed — memory past 85%, swap past 256 MB, any OOM kill, the
volume past 70% (short of the 80% that costs money), or the burst balance empty
for an hour — so `/healthz/jobs` and its Sentry check-in say so. Otherwise its
`job_run.detail` on `/jobs` is the day's numbers. A day with one reseed in it
stays green; a machine throttled every night does not.

It reads Fly's Prometheus store with a read-only org token held as the
`FLY_METRICS_TOKEN` secret; the app name comes from `FLY_APP_NAME`, which Fly
sets. An expired token fails the job with `Fly metrics answered 401`. To mint
or rotate it, and to measure by hand:

```sh
fly tokens create readonly osu-mm --name "beeline resource-budget job" --expiry 8760h
fly secrets set --app beeline-production FLY_METRICS_TOKEN='FlyV1 …'      # restarts the machine
FLY_METRICS_TOKEN="$(fly tokens create readonly osu-mm --expiry 1h)" pnpm fly:usage 168
```

Read `fly_instance_cpu` as clock ticks, a hundredth of a second, not seconds:
it matches the machine's `/proc/stat` tick for tick, and read as seconds it
says the machine is a hundred times busier than it is.

## Knowing the nightly is running

`/healthz` proves the store is readable, and Fly restarts the machine when it
fails — which is why job staleness is **not** on it. Restarting is the wrong
answer to a job that failed, and on a bad night it would loop.

`/healthz/jobs` is the one to poll: `ok` when every registered job is healthy,
503 with a line per problem otherwise. It distinguishes `failing` (the last run
happened and did not work — no waiting period, this is true now), `overdue`
(nothing has succeeded in two full periods, so the scheduler or the machine is
the suspect) and `never-run` (registered but never scheduled, which is a
half-finished deployment rather than a breakage). Unauthenticated: job names
are already public in this repo and no record data passes through it.

Sentry's uptime monitor polls it every five minutes and alerts after two
failures in a row ([above](#errors-logs-and-job-check-ins)), so a silent stall
reaches somebody. It replaced a cron
line on maderas that polled every twenty minutes until 2026-10-24
(beeline-htcw.1), whose mail went to a mailbox on maderas that nobody read:
the polls that failed, `legacy-export` on every one from 5 to 8 October
among them, were all found there unread that day. The monitor has response capture
turned on, so Sentry keeps a failed check's response, whose lines name the
jobs; `/healthz/jobs` itself says the same thing to anyone who asks. A job that keeps failing keeps the endpoint at 503 until its next
success, which for a nightly job is a day, and that is one issue, not one per
check.

The response says which job and what kind of wrong — `failing`, `overdue`,
`never-run` — and deliberately not why. `job_run.detail` holds whatever a
caught error said, and those come from DuckDB, the filesystem and the iNat
API; a constraint violation quotes the offending value, so a failure in person
promotion would put a volunteer's name on an endpoint anybody can read. The
reason is on `/jobs`, behind the admin gate, which is where this sends you.

This exists because the nightly failed on every run for about half a day and
nothing said so (beeline-6td): `job_run` recorded it and `/jobs` displayed it,
to an admin who went looking. It was found by accident.

## Ecdysis

The `ecdysis-fetch` job brings back determinations made in Ecdysis at 3am
Pacific, between the nightly sync and the legacy export (beeline-9ut.1). It
asks Ecdysis's public API whether Washington's dataset has changed since the
last download, signs in and downloads the archive (about two minutes for
Ecdysis to build) only if it has, and otherwise reloads the archive it kept.
The loader is idempotent, so a reload records nothing on an ordinary night,
and after a reseed — which drops every Ecdysis determination — it puts them
back by the next morning. The archive and the probe's baseline live in
`data/ecdysis/` (config `ecdysisDir`, `BEELINE_ECDYSIS`) as `44.zip` and
`44.probe.json`; deleting the baseline forces the next run to download. The
run's detail on `/jobs` says what it did and why, and names any names it
adopted from Ecdysis's thesaurus or could not place. Without the login (above) the job
reports that it has nothing to fetch.

## The legacy-format export

The `legacy-export` job writes every specimen as the legacy system's
occurrences file at 4am Pacific, to `data/exports/occurrences.csv` (config
`exportsDir`, `BEELINE_EXPORTS`), and admins download it from `/exports`
(beeline-6q8). It is regenerable, so the backup below leaves it out. To write
it now, press Run now on `legacy-export` at `/jobs`. It runs on one thread
whoever starts it, the job or `pnpm legacy:export`: on two it needs 1,150 MB
of the 1.5 GB DuckDB is given here, where one needs 830 MB (beeline-1w2d). It
sorts its rows only after writing them to a temporary table, because sorting
them straight out of the joins failed at 1.5 GB while fitting in 1 GB — more
memory did not cure it, and it failed every night from 5 to 7 October; a
"failed to pin block" from this job is that, not a budget to raise. To check how close it is
to what the legacy system held, run `pnpm legacy:compare-export` against a
copy of the store — it needs the staged legacy records, which a reseeded
store carries. It lists every kind of difference with how many records it touches and a few
examples, and says which of them
[`ingest/legacy-export-rulings.csv`](../../ingest/legacy-export-rulings.csv)
explains and which nobody has.

## Backups

Fly's own advice is that an app should have two volumes and that snapshots are
not a primary backup. **We can take neither**: ADR 0005 and single-attach
volumes mean there is one copy of the store on one host's local disk, with a
daily block-level snapshot (`snapshot_retention = 14`). From cutover the store
holds what exists nowhere else — the numbers printed on pins, print runs,
determinations entered in the app, staff decisions — so the backup is a copy
somewhere else, every night, that has been shown to restore.

### The nightly copy on the OSU shared drive

The `store-backup` job ([`src/store-backup.ts`](../../src/store-backup.ts),
beeline-elf, [#126](https://github.com/melittologist/beeline/issues/126)) runs at
3am Pacific, after the night's determinations and promotion (and ahead of the
Sunday sweep and the Ecdysis fetch, so neither can push it past the 5am end of
the night window; what Ecdysis sends back is in the next night's copy), and
puts one file, `beeline-backup-<UTC instant>.tar.gz`, in the
`databaseBackups` folder inside Bee Line on the OSU shared drive
(`BEELINE_BACKUP_FOLDER` in [`fly.production.toml`](../../fly.production.toml)). It is for recovery
only: nobody opens these. **The main store's copy is not encrypted**, so every
member of the drive can read the whole store, the true coordinates of obscured
observations and every volunteer's name included. That is a decision, not an
oversight: the drive's members are the staff already trusted with the store
(Andony, 2026-09-11, beeline-elf). Encrypting it too would take one argument
to the copy, if that ever changes. Inside:

- `beeline.duckdb` — a consistent copy of the store, taken inside the app
  because nothing else may open it (ADR 0005); an ordinary store the app
  opens as it is. Archives from before 2026-11-05 also hold `private.duckdb`,
  the retired private store, encrypted with `BEELINE_PRIVATE_DB_KEY`
  ([ADR 0003](../adr/0003-private-data-store.md)); its only copy off the
  server is in Peter's password manager.
- `authored/` — the overlays and change logs a rebuild cannot reconstruct. The
  sample snapshot is not among them as a live file: since beeline-j5bd it is the
  `sample_state` table in the store and is restored with it, and so are the
  sample entries from that release on (`sample_change`). The frozen old log,
  `sample-change.csv`, and the journal, `sample-journal.csv`, are carried as
  files, and so is the file the snapshot was imported from,
  `sample-state.csv.imported`, while it exists.
- `manifest.json` — what each store held, table by table and in the rest of
  its schema, the DuckDB version that wrote the copies, and the SHA-256 of
  every file.

Why the copy is made the way it is — DuckDB's one-line `COPY FROM DATABASE`
cannot copy this schema — is in
[`src/store-snapshot.ts`](../../src/store-snapshot.ts).

**Each step is checked rather than trusted.** The copies are reopened on an
instance of their own, and their rows, constraints, indexes, views, macros,
sequences and comments counted against the store's, so a DuckDB upgrade that
stops carrying any of them fails the night it is deployed. The size and MD5
that Drive computed from what it stored must match the file sent; an upload
that does not is moved to the bin before the run fails, so it can never become
a month's kept copy. Only then are old copies moved
to the drive's bin, which empties itself after 30 days: every night's copy is
kept for two weeks, and the first copy of each month for a year (Peter,
2026-10-12). A shared drive's Content manager cannot delete outright, which is
why it is the bin. Anything that fails, fails the run, so a missing backup
shows on `/jobs` and on `/healthz/jobs`, which Sentry polls, with the step
that failed named in the run's detail. Its own Sentry cron monitor is one of
the eight the plan keeps disabled.
In production it also fails rather than succeeding at nothing when the
folder or the Drive key is not set; a sandbox says it backed nothing up
([The sandbox, retired](#the-sandbox-retired)). A run killed partway, by memory or a
restart, leaves its work directory under `data/backups/`; the next run
removes it and says so.

The writer is a service account,
`beeline-production@beeline-510517.iam.gserviceaccount.com`, whose JSON key is
the secret `BEELINE_DRIVE_KEY`. It holds the `drive.file` scope, so it sees
only the files it made: a key that leaked reaches the backups, which are the
whole store, and nothing else on the drive. The Cloud project that owns it,
`beeline-510517`, has been in the melittologist.org organisation (Andony's
Google Workspace) since 2026-11-05 (beeline-9xxl); its owners are Andony
(info@oregonbeeproject.org), Peter (rainhead@gmail.com) and Nora. The same
project holds melittologist.org's DNS zone, in Cloud DNS.

**Rotate the key, never the account.** Because the scope is `drive.file`, a
new service account cannot see the old one's files: it would never move them
to the bin, and the year of monthly copies would start again from nothing. So
a new key is made for the same account
(`gcloud iam service-accounts keys create … --iam-account beeline-production@beeline-510517.iam.gserviceaccount.com`),
set with `fly secrets set --app beeline-production BEELINE_DRIVE_KEY=…`, and the old key deleted once
a night's run has succeeded with the new one.

### Restoring, and the drill

Download the copy from the folder (any member of the drive can), then check
it before trusting it:

```sh
pnpm backup:check ~/Downloads/beeline-backup-….tar.gz [dir]
```

It extracts the archive with the system's tar, checks every file against the
manifest, and opens and counts the store. An archive from before 2026-11-05
also holds the retired private store: with `BEELINE_PRIVATE_DB_KEY` set it is
opened too, and without the key the check says it was **not** checked rather
than passing it. What it leaves in `dir` is what a restore puts back.

1. `fly deploy -c fly.production.toml --env BEELINE_MAINTENANCE=1`, so nothing holds the store.
2. On the volume, **delete `beeline.duckdb.wal`** if it exists. A WAL left
   beside an older store is replayed onto it, as with
   [the pre-migrate copy](#the-pre-migrate-copy).
3. `fly ssh sftp shell --app beeline-production`, and `put` the store to `/app/data/beeline.duckdb`
   and each `authored/*.csv` to `/app/data/`, except `sample-journal.csv` (never over the machine's, below). **One
   rule for the two sample files:** put back the archive's `sample-change.csv` and `sample-state.csv` together, as a
   pair. For a backup from before this release the pair is the consistent one (the store has no `sample_state`, so
   the file is the snapshot and the next boot imports it). For a backup from after it the archive's two copies are
   the same as the machine's (`sample-change.csv` is frozen, and the snapshot is in the store). An archive from before
   2026-11-05 also holds `private.duckdb`, which the app no longer reads:
   restoring such an archive starts with no sign-in history and nobody ever
   seen, since its store predates the sign-in tables and boot creates them
   empty. Everyone signs in again, and "Last seen" starts over.
4. On a new volume, also what the archive does not hold: the pipeline's
   `data/secrets/inat-oauth-token` ([One-time setup](#one-time-setup)), and
   the DEM tiles, which the nightly fetches again by itself, 25 a night, or
   `pnpm elevation:fetch` on the machine at once. Ecdysis's archive and
   the print runs' sheets come back by themselves: the first is fetched
   again, the second re-rendered from the store.
5. `fly machine update --env BEELINE_MAINTENANCE= <id> --app beeline-production`. Boot applies any
   migration newer than the copy, as it does for every deploy.

**The sample snapshot and the newer sample entries come back with the store.**
A backup made after this release's import holds `sample_state` and `sample_change` in the store, and the two agree,
because a pass writes them in one transaction. Its `sample-change.csv` is the frozen old file, the same as the
machine's, and there is no `sample-state.csv` in it (only `sample-state.csv.imported`, which is not put back). A live
`/app/data/sample-state.csv` beside the restored table no longer wins: boot warns, renames it to
`sample-state.csv.ignored-<date>` and imports nothing, so there is no need to move it aside first. A backup made
before the import holds `sample-state.csv` and `sample-change.csv` in `authored/` and a store with an empty
`sample_state`: put both back together (step 3), and the next boot imports the snapshot into the restored store. The
machine's own `sample-change.csv` is not kept in place of the archive's in either case.

**On a new or lost volume, put the archive's journal back.** If the machine has no
`sample-journal.csv` at all (a new volume, or the volume was lost), restore the archive's
into `data/` before the first boot: the journal is the one record outside the store, and with
none the next boot writes a new one from the store alone, which is complete for the rows the store
has but has lost what a restore took out of it. The archive's is older than the machine's would
have been, and the boot's check (below) adds the rows the store has after it.

**Restoring a backup from before this release.** Put back the archive's `sample-change.csv` and `sample-state.csv` as
a pair (step 3). The machine's frozen `sample-change.csv` may hold entries for changes the restored store no longer
has, under ids the restored store draws again, so it is not kept: the archive's copy matches the archive's snapshot.
The first pass after such a restore writes the `ids_restart` row below where the archive's file still files ids above
the store's.

**Never put an archive's `sample-journal.csv` over the machine's.** The journal
is the one record that is outside the store: it keeps the entries a restore
takes out of the store. The machine's journal is newer than any archive's, so
leave it where it is and do not restore the archive's. The frozen `sample-change.csv` is
put back from the archive as step 3 says; it never changes after the import, so the archive's copy is the
machine's.

**What a restore shows.** At boot, and at the first pass of every command-line
run, the journal is checked against the store by content: is the journal's last
record in the store, with the same change id, sequence number, instant and
content (sample, reference, field, old and new value, source)? A restored store
draws the change ids it had not reached again, so the pair and the instant alone
do not say it is the same edit. If the last record is not there, the store was
put back. The check looks back through the journal for the last record the store
does hold, the last shared record, and the boot appends a `store_restored`
record naming that row (its `(change_id, seq)`, its instant in `old_value`, and
its content in `reason`), then appends the store's rows after it. It warns
`<path> ends at change N, seq M, which this store does not have as the journal says`.
The acts the restore lost are the journal records **between the row the
`store_restored` record names and the record itself**, found by that row's pair
and instant, and not by comparing with the store's highest change id (a second
restore can put back a different branch that reuses ids below it). A person goes
through those records and repeats each act that a person made, through the API;
the acts of a job (the nightly) are not repeated, since the next run derives
them again. **The History panel does not show the restore**:
after it, the edits made since the backup are simply missing from the panel,
along with the changes they describe (Peter's decision; showing restores comes
with ADR 0009's person log). A `store_restored` record in the journal is how to
tell that a store was put back. Another store's journal (a new volume with an
old journal on it) is not overwritten: the boot renames it to
`sample-journal.csv.other-store` (with a counter where that name exists) and
writes a new one from the store.

**The frozen old log and sample ids.** A store put back draws the sample ids it
had not reached again, and `sample-change.csv` has entries under those ids for
samples that are gone. The first pass after such a restore writes one
`ids_restart` row to `sample_change`, naming the last id that is the store's
own, and the history panel stops showing the file's entries above it. Nothing
is to be done by hand.

**Going back to a release older than this one is not practical.** The older
release finds no `sample-state.csv`, takes the store as its baseline, records
nothing for the changes made since, appends to the old log (which the newer
release treats as frozen) and files one `ids_restart` line. To go back anyway:
rename `sample-state.csv.imported` back to `sample-state.csv` first, if the
store it came from is the one being run, and expect the sample history from the
newer release's passes (the rows of `sample_change`) not to show on the older
release's pages. Sample history restarts from a fresh baseline there, and a
later move forward again finds the older release's appended lines in the old
log, which the newer release reads as old entries. Do not do it for a change you
could fix forward.

**The two deploys of this release.** Deploy the migration alone first
(`0142-sample-change.sql`, new and empty, about two minutes of downtime with the
copy-aside that boot makes before migrating), as 0139 was, so that the migration
is not in the same boot as the first import and first pass. Then deploy the code.
Its first boot imports `data/sample-state.csv` (about 13 MB) into the
`sample_state` table, which production has not had filled before, writing any
entries that pass finds to `sample_change` in the same transaction (the backup of
2026-12-07 held none), renames the file to `sample-state.csv.imported`, checks the
journal, and writes `data/sample-journal.csv` from the first
row on. The import's own pass is the full pass, so the boot makes no second one
unless the store needs an `ids_restart` row. The
journal starts empty: nothing before this release is in it, and the frozen
`sample-change.csv` is the history until then.

**`store-backup` then reads as failing on `/jobs` and `/healthz/jobs`, and
that is expected.** The copy was taken while that run was in progress, so the
restored store holds it unfinished, and boot marks every unfinished run
failed as "orphaned". It clears with the next backup, which can be run from
`/jobs` straight away; the restored store is a good reason to.

The drill is to download a real copy, `backup:check` it, and start a scratch
app against what it extracted. Point every path the app writes — the stores,
`BEELINE_CORRECTIONS`, both overlays, `BEELINE_SAMPLE_CHANGES`,
`BEELINE_SAMPLE_STATE`, `BEELINE_PERSON_CHANGES` — at a copy, never at
`data/`, and give it `BEELINE_DEV_LOGIN` and placeholder
`INAT_CLIENT_ID`/`INAT_CLIENT_SECRET`, since it signs nobody in. Run it once
before cutover, not after something has gone wrong. **First run, 2026-10-12**
(beeline-elf): the sandbox's first copy, downloaded by a member of the drive,
passed `backup:check` with both stores opened, and the scratch app served
every main page from it, the orphaned run above included.

### The pull from maderas, retired

Before the nightly copy existed, maderas pulled the authored files alone off
the volume every night. That pull stopped on 2026-10-24, after twelve nights
of Drive copies without a miss and a passed drill (beeline-elf), and its
scripts are in git history before that date.

## Legacy pulls

`pnpm legacy:fetch` pulls the Mongo export, the taxonomy CSV and the usernames
register from the legacy production host over SSH, as `beeline` in
`~/.ssh/config`. The Fly machine does not hold that key and must not be given
it, so the pull is made on Peter's workstation (`desktop-wsl`), whose key the
production host accepts, and the files are uploaded to the volume. Legacy
pulls end at cutover, when the legacy system freezes.

```sh
pnpm legacy:fetch                          # data/legacy/: occurrences.jsonl.gz, taxonomy.csv, usernames.csv
fly ssh sftp shell --app beeline-production
  mkdir /app/data/legacy-<date>
  put data/legacy/occurrences.jsonl.gz /app/data/legacy-<date>/occurrences.jsonl.gz
  put data/legacy/taxonomy.csv /app/data/legacy-<date>/taxonomy.csv
  put data/legacy/usernames.csv /app/data/legacy-<date>/usernames.csv
```

Then rebuild from it as in
[re-deriving the model](#re-deriving-the-model-after-a-promotion-change), with
two more steps in the script: copy the two CSVs into `data/legacy/` before the
reseed, and load the pull into the new store with `pnpm legacy:load <new>
data/legacy-<date>/occurrences.jsonl.gz` straight after it.
`data/reseed-2026-10-24b.sh` on the volume did exactly this.
