# ADR 0009: Authored changes live in the store, as acts, decisions and effects

**Status:** accepted (2026-12-06, Peter; the data model) · supersedes the
"in a file" half of [ADR 0007](0007-authored-changes-are-events.md) and its
snapshot and identity rules, outside the importer · amends
[ADR 0004](0004-correction-overlay.md) (what the merge base is) and
[ADR 0006](0006-migrations-for-deployed-stores.md) (boot may carry outside data
in once) · first step: the snapshot as a table (beeline-j5bd, pull request 539)
· each later step gets its own review before code

## Context

ADR 0007 kept authored changes in files "until cutover", because the overlays
and logs had to survive `pnpm db:build`, which throws the store away. Cutover
has happened. Production is migrated and never rebuilt (ADR 0006), so that
reason no longer holds there, and the files now cost more than they save:

- **The overlays keep only the latest decision.** A newer row for a field
  replaces the older one, so an earlier decision survives only where a log
  happened to catch its effect.
- **History is inferred, not recorded.** No writer records its own change. A
  pass compares the store with a snapshot of what the log last said and
  appends the differences. On the backup of 2026-11-24, 167 of 138,916 log
  entries had an author; the rest were found by the pass. A crash between a
  correction and its pass leaves the edit to be recorded later under the
  pass's name.
- **The snapshot makes every correction slow.** The pass reads and rewrites
  the whole 13 MB snapshot file on the app's one thread. On production on
  2026-12-06 a locality correction took 18 to 37 seconds and stalled every
  other request (beeline-j5bd). A collector's own edit costs the same.

Peter's view of change, in his words: "data is mostly immutable, and …
recalculating a value means looking at the versioned data used to produce the
current value, recalculating against the new value (or alternately, history of
changes), and recording pointers to those new values." Two rulings shape this
record: branching is for Dialictus to explore, and "a single timeline / single
sequence number per store is a nice constraint so long as it is workable
operationally, given our request model and shared DuckDB."

His Dialictus note on earlier states (`dialictus/docs/research/2026-12-earlier-states.md`)
separates two ways of finding an earlier state: by a position in the log, or
by a value in the facts. This record uses both, for different questions.

## Decision

**Authored changes are kept in the store as three kinds of record: an act, the
decisions a person made in it, and the effects it had. The store's sequence
numbers the acts, and orders recording only. Where Beeline needs to know what
something was "then", a record points at the version it read.**

### The records

- **`change`, one row per act.** An act is one correction someone made, or one
  pass of a job. Its id comes from `entity_id_seq` (ADR 0002). It carries when
  (UTC), the person's id and their login as it then was, the source, the
  reason, the request reference, the act that caused it, and the job run it
  belongs to.
- **`authored_decision`, what a person decided.** Only for an assertion that
  stands against a source that keeps changing: an override of an
  observation's value, a binding of a person to an account. It carries the
  field, the value (null withdraws the decision), the base value the source
  gave when they decided, the observation load they were looking at, and the
  key that outlives a store (`inat:<observation>`). A trap count or a release
  is an act with effects and no decision.
- **`entity_change`, what changed as a result.** One row for each field of each
  entity an act changed: the versions of an entity's stated values. For a
  person's act the writer records them in its own transaction. For promotion
  they are found by comparing the store with `sample_state`.
- **`sample_state`, the latest stated value of every field of every sample.**
  A cache of `entity_change`, kept so that a pass compares without reading
  history. NULL means the log has never stated that field.

A decision is not its effect. A "no floral host" decision can change nothing;
a point correction also changes the county, elevation and areas, which the
author never named. So a point correction is two acts, the second naming the
first as its cause.

The override tables keep the typed value in force and gain a pointer to the
decision that set it. `sample` and the other model tables are still updated in
place: they are the current reading of the versions, not the only record.
Determinations, print runs, releases, observation loads and `event_change`
keep their own append-only tables.

### Logical time

- **The change id orders recording, and promises order within one sample.**
  The act's transaction draws it first and inserts the `change` row before
  its decisions and effects, which refer to it. Every act takes one turn,
  held from the draw to the commit. DuckDB draws a sequence outside
  transactions, so without the turn two overlapping acts could commit in the
  other order. The turn stays short because an act works out what it will
  write before taking it: what the turn covers is the inserts and the
  commit.
- **No clock row.** A single row updated by every act would make any
  correction that overlaps a promotion fail, because DuckDB fails the second
  writer of a row and does not make it wait.
- **The turn is never held through a whole promotion.** Corrections that go
  through today must not newly wait for one.
- **Order across samples is not promised** until something reads the number as
  a cursor. The number must not leave the store until then: a store restored
  from a backup hands the same numbers to different acts.
- **The number never decides whether a value is current.** Content does, as
  Stelis ADR 0005 says: a number cannot see a value go A, B, A.
- **"Then" in the domain is a value, not a position.** What a label printed,
  what load a person saw, what the labels carried in April and Beeline learned
  in December: each is a pointer to a load, a decision or a print run. An act's
  place in the log says when Beeline recorded it, not when it was true. So an
  act has one time, and no second "effective" time.

### Printing names what it read

A printed label records the observation load it was printed from and the
decisions in force for its sample. "What the observation said when this label
printed" is then a join (beeline-hhtr), and a label that differs from what the
rules derive from the versions it names is a fault to report.

### The past, kept as it is

- **The existing logs are imported verbatim,** every line as text, into tables
  of their own. They are the permanent record of the past.
- **Which sample or person each old line belongs to is a derived table**, with
  the rule that placed it. It can be recomputed without touching a permanent
  row. The 136,674 entries filed before ids existed are placed by today's
  reader (`sampleHistory`).
- **No change ids are drawn for the past.** A sample's history is one view:
  its imported lines in order of time and then line, followed by its effects in
  order of change id.

### Outside the store

- **A journal file.** One line for each committed act, with its decisions and
  effects, written after the commit, never read by the app for its own work,
  and kept in the nightly archive. Today the files beside the store survive a
  damaged store or a return to the copy made before a migration; the journal
  keeps that property. The store is its source: the journal's last line names
  the highest change id it holds, and after each commit, and again at boot,
  every act above that id is appended in order. So a process that stops
  between a commit and its append loses nothing while the store survives,
  and the journal catches up at the next boot. What is lost is only an act
  committed in the moments before the store itself was destroyed.
- **After a restore.** A restored store hands out again the change ids it had
  not reached, so ids in the journal can repeat. At boot, a store whose
  highest change id is below the journal's last one has been put back: boot
  appends a line saying so, naming the store's highest change id, and from
  that line on the journal follows the restored store. A reader takes the
  journal in the stretches between such lines. The acts that were lost are the
  ones between the restored store's highest change id and the restore line. A
  person goes through them and repeats each act a person made, through the
  API: a decision by its value, and an act with no decision (a trap count, a
  release) by the new values its effects record. Acts of a job, such as a
  nightly promotion, are not repeated; the next run derives them again.
- **What a polled source said is kept whole.** Beeline keeps every distinct
  iNaturalist response (`observation_load`). It keeps only the latest pull of
  the old Beeline, and on 2026-12-06 the label text of 78 samples was
  recovered only from a dump that happened to survive on the old host. Each
  pull is kept, named by its content, until the last import after the old
  Beeline closes on 31 December 2026.
- **These stay files:** the registry mark (its purpose is to be outside the
  store), print-run PDFs (a cache), uploads and newsletter files (blobs, hashed
  in the store), the Ecdysis archive (fetched, can be fetched again), and the
  curated person overlay in git.

### Schema rules for these tables

- `entity_change` and `authored_decision` refer to `change` by a declared
  foreign key. On DuckDB 2.0.1 that fixes only `change`'s existing columns
  against being dropped or renamed; a column can still be added to it, and the
  referring tables stay free (measured 2026-12-06; beeline-27zt corrects the
  older statement in `schema/075`).
- Nothing refers to `sample` or `person`: history must outlive a deleted
  sample or a merged person. Views hold those rules, and tests keep the views
  empty.
- Code names these tables' columns and never writes by position: a column
  added by migration lands last on a deployed store and possibly elsewhere in a
  fresh build.

### After a store is put back

The sample entries and the snapshot are both in the store, so a store restored to an earlier copy has an earlier copy of both, and they agree with each other. A check that compares them is not needed: a pass writes the entries and the `sample_state` rows in one transaction, so neither exists without the other.

**Addendum (2026-12-08, beeline-j5bd): the sample entries move into the store, the old file is frozen, and a journal follows the store.** An earlier draft of this step kept the entries in the file and recorded a position in the file in the store (a byte offset and a fingerprint), a boot check against the file, and a hold that refused edits when the two disagreed. Reviews of that design found thirteen faults, all in the machinery that existed to make two files agree that a single transaction makes agree. Peter decided instead:

- **Entries from now on are rows of `sample_change`** (`schema/178_sample_change.sql`), written in the same transaction as the pass's `sample_state` rows. It is a table of the sample log's own, not the first piece of `change` and `entity_change`: those commit to columns (the request reference, the act that caused another) that belong to the person log's step. The fold later is mechanical, because `change_id` is already an act's id (one `change` row for each distinct id, one `entity_change` row for each entry, the two kinds of marker row to a table of their own). Each row also has `author_person_id` and `job_run_id`, both nullable, beside the login as it then was.
- **The old file is frozen, and not imported now.** `data/sample-change.csv` is parsed as before and read as the older part of every sample's history; nothing writes it after this release's first boot. Importing it verbatim waits for the person log's step, where the importer is written once for both.
- **A journal file outside the store** (`data/sample-journal.csv`, with its own header and the store's identity, `change_id` and `seq` on each record) is written from the store after each commit. This is the "journal file" of the section above, for this log only. Before a process's first pass, in the app's boot and in every command-line run, it is checked against the store by content: the last record is cut back to the last whole record if it was cut off; another store's journal is set aside and written again; and the last `(change_id, seq)` is looked up in the store with its instant. Found, the rows after it are appended (which completes a pass whose append stopped half way). Not found, the store was put back: the check looks back through the journal for the last record the store also holds (same pair, same instant and same content, since a restored store draws the same change ids again), and a restore record names that pair; from there the journal follows the store, so the rows the store has after the shared one are appended behind the record. A reader takes the stretches between restore records, since a restored store draws the change ids it had not reached again.
- **What a restore costs.** After a store is put back, the History panel no longer shows the edits made since the backup (the journal keeps them above a restore record), and there is in practice no rollback to a release before this one. The panel does not show restores in this change (Peter). The edit's own transaction is still apart from its pass: a crash between the two leaves the edit to be recorded under the next pass's name, as before, and ADR 0009's step 6 closes it.
- **Ids drawn again.** A store put back draws the sample ids it had not reached again, so the old file's entries under those ids would be shown to new samples. A pass over the table writes one `ids_restart` row first when the file files ids above the lowest of three numbers that no restart hides, and the ids were drawn again: the file files an id above the sequence's last value, or a live sample that has a reference but no row stands between the highest row and the highest filed id. The three numbers are the sequence's last value, the id before a sample the caller has just made, and the highest sample id that `sample_state` holds. Deleting the newest sample lowers that last number and so can write a row where nothing was put back; it is harmless, because a row that names too low an id hides more and never less, and the only entries it then hides are the deleted sample's own. The row hides what the file holds under higher ids and what the table held before it. Passes no longer write `ids_restart` rows otherwise, because the table goes back with the store.
- **The snapshot file** is imported once, in one transaction with the entries its pass finds, and a failure rolls everything back. A refusal remains only for a foreign snapshot file. A refused or failed import stops the boot: the app exits with the reason and does not listen (and reports it to Sentry first), so a deploy that cannot import is a failed deploy, not a running app with no history recorded. It is not rolled back for us: Fly has one machine, already replaced, which restarts the app over and over, each start repeating the import; the runbook gives the manual rollback (`fly releases --image`, then `fly deploy --image`). The import also refuses a file whose header it cannot read, or a file that is missing, when `sample_state` is empty and the frozen log has entries, and a file with a row it could not read, since a fresh baseline or an arrival entry would record nothing for what changed. The file is renamed to `.imported` only after the commit; a rename that fails after a commit is a warning, since the rows are in.
- **The table is the only way to record.** The file implementation of the snapshot is read-only and exists for the import; nothing in `src/` writes `sample-state.csv` or `sample-change.csv`.
- **The county backfill is retired** (its apply ran on production on 2026-12-03; a rerun found every entry already filed), and its code removed, since it wrote to the old file.

**Addendum (2026-12-20, beeline-bwhx): what step 3 turned out to be.** The addendum of 2026-12-08 had already built two of step 3's three parts for the sample log: a pass draws one change id in a turn of its own queue and writes all its entries under it in one transaction, and a journal file follows the entries. What was left was the table `change` and a turn that different kinds of act share, and that is all this step built (`schema/184_change.sql`, `src/change.ts`, migration 0156). Nothing a person sees changes and nothing reads `change`.

- **What it built.** `change` has one row for each act, with its id (no default; the writer draws it), the instant, the author's login and person, the source, the reason and the job run. `commitAct` draws the id inside the turn and then, in one transaction, inserts the row and runs the statements that `statementsFor(id)` returns; `statementsFor` is synchronous, so that inside the turn there is the draw, the inserts and the commit and nothing else. A pass writes one row, and none where it writes no entry. Migration 0156 writes a row for each act already recorded, taking the one value its entries state, and fails with nothing written if any act's entries state two. The view `change_fault` lists an entry with no act row and an entry that disagrees with its act; the app's boot reports a row of it to the log and to Sentry and goes on; the job `record-missing-changes` writes the rows that are missing. The step does not prove the turn's ordering on production: with one kind of act, each queued pass takes the turn alone.
- **What it left out.** The request reference and the act that caused another act (columns the ADR lists on `change`): nothing can fill the cause before step 6, and the request reference needs a decision first, since `api_key_use.reference` is described as kept "here and nowhere else". A nullable column can be added to `change` later by a migration. The journal: for an act that has an entry about a sample, `change` holds nothing the entries do not repeat, so `data/sample-journal.csv` is not changed; a journal of acts with their decisions and effects is needed when a second kind of effect exists, which is step 4, and the person log's file must not stop being written before it covers the person log's acts. `event_change`, which keeps its own table. The person log, and any reader of `change`. The duplicated columns: each entry still carries its act's instant, author, source, reason and job run, and the view holds the two in agreement until the entries are folded into `entity_change`. A check that every `change` row has an entry, which would stop being true at step 4.
- **A marker row's act can name an author its rows do not.** An authored pass narrowed to one sample can write a marker row (`shared_reference`) and no other row. The marker row carries no author, because it is about a reference and not about the person's edit, but the act is the pass and names the author it was called with. The journal, which carries only the entries, does not carry that author. None exists on production today.
- **An event change must take the turn before it is given a `change` row.** `event_change` draws its id (`logChanges` in `src/event.ts`) inside its own transaction and outside the turn. That does no harm while it has no `change` row, but the journal appends only what comes after the last id it holds, so an act that committed under a lower id than one already in the journal would be skipped for good. So event changes take the turn in the same step that gives them rows in `change`.

## Consequences

- The slow correction ends with the snapshot table, before any history moves.
- Matching a snapshot row to a sample without a trusted id, store identity,
  `ids_restart`, `shared_reference` and the refusal of a foreign snapshot
  remain only inside the importer, which stays as long as an archive that
  needs it is kept (monthly archives are kept a year).
- A dev store built by `pnpm db:build` starts with no authored history. A copy
  of a nightly backup is used when real history is wanted, as `bench/` does.
- `pnpm person:apply` applies only curated rows that have no decision yet, so a
  bare replay can no longer revert a renamed login.
- What a pass finds stays history by inference for machine writers. Making
  promotion record its own effects in its transaction is not planned: it would
  enlarge promotion's transaction and its conflicts to close a gap the next
  pass already closes.
- Derived values that point at the inputs they came from (as
  `sample_area_derivation` already does for areas) are a later step, not this
  one.

### Amendments

- **ADR 0004**, "no stored old value plays any role in merging": the base the
  merge compares against is the value stored on the decision. The load the
  author saw is kept beside it as provenance. The ADR's own reviews of
  2026-08-22 and 2026-09-25 already record that the code works this way.
- **ADR 0006:** boot code may carry data from outside the store in once, in one
  transaction, recorded in `store_import`, as the private-store carry did.
- **ADR 0007:** "a file, not a table", "keyed by person_ref, never by
  entity_id", the snapshot's first line and the identity rules are superseded
  outside the importer. That entries are found by comparison stays true for
  machine writers; decisions are announced by their writers, as the event
  change log already does.

## Order of work

Each step is useful alone, and each later one gets a review before code.

1. A benchmark of a correction's cost and the stall it causes.
2. The snapshot as a table, matched by id. The slow correction ends here. (The
   marker after a restore, and the position that replaced it, are gone: see the
   addendum of 2026-12-08.)
3. `change` and the short turn around its id; the journal begins, before any
   file stops being written. *Done (beeline-bwhx, 2026-12-20): the table, the
   turn, the rows for acts already recorded and the view of faults. Left out:
   the request reference, the act that caused another, a journal of acts, the
   person log, `event_change` and any reader of `change`; see the addendum of
   2026-12-20. The journal had begun already (beeline-j5bd).*
4. The person log moved and imported, as a pilot (3,381 entries).
5. The sample log moved and imported; readers switched. *Done in part (beeline-j5bd, 2026-12-08): the entries from now on are in the store and the readers switched; the old file is frozen and its verbatim import waits for the person log's step.*
6. Sample decisions written with their effects in one transaction; the
   nightly replay of the overlay file removed.
7. Printed labels name the load and decisions they read.
8. Removal of the file code, once the archives that need the importer have
   aged out.
9. Later: pointers from derived values to their inputs.
