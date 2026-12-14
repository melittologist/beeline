# ADR 0008: Specimen identity — occurrenceID is permanent, the field number is a label

**Status:** **accepted** (2026-10-21) · proposed 2026-09-09, awaiting Arthur
and Andony settling the one question left on
[gh-17](https://github.com/melittologist/beeline/issues/17) · accepted on
[Arthur's answer](https://github.com/melittologist/beeline/issues/17#issuecomment-6327562233)
that a bad-data reprint keeps its number, which is decision (2) as written,
so nothing below changes and the reprint path of phase 5 (beeline-1kb.5) is
no longer gated · the evidence is
[field-number-history.md](../field-number-history.md) · the rest was built
while proposed — print runs mint the `occurrence_id` and the
`minted_field_number` row (PR #74), as the closing paragraph of
*Consequences* allows · reframed the
same day it was drafted: the first version was titled *A field number is minted once and never moves* and answered the right
question with the wrong identifier (beeline-1kb.14, beeline-1kb.15) ·
**reviewed 2026-09-25** (Peter): (1) overstated its own case against a URI
that carries the field number — see the note under it and open question 1 ·
**reviewed 2026-10-01**: open question 3 answered from what OSAC has
actually published, which also undercuts the reason the corpus paragraph
gave for keeping imported `occurrenceID`s verbatim ·
**amended 2026-10-22**: the field number goes out as `dwc:fieldNumber`, and
`dwc:catalogNumber` is left to the museum (*Amendment*, below) ·
**amended 2026-10-23**: Beeline mints no `occurrenceID`; a specimen gets one
from the museum database its record reaches, which replaces decision (1)
(*Second amendment*, below)

Throughout, *Beeline* is this codebase. The system it replaces is *the
reference implementation* — OBP-Server, which staff also call Beeline — and
this document never means it by that name.

## Context

### Two identifiers, and only one of them is allowed to move

Darwin Core gives a specimen record two identifiers and means them to behave
differently:

- **`dwc:catalogNumber`** is the collection's number for the specimen. It is
  *expected* to change now and then — a recatalogue, a merged collection, a
  repaired duplicate — and the vocabulary has a field for what it used to be:
  `dwc:otherCatalogNumbers`, "a list (concatenated and separated) of previous
  or alternate fully qualified catalog numbers or other human-used
  identifiers for the same Occurrence"
  ([dwc.tdwg.org](https://dwc.tdwg.org/list/#dwc_otherCatalogNumbers)).
  Symbiota, which is what Ecdysis is, enforces one `catalogNumber` per
  collection and offers tagged additional identifiers — a suggested tag is
  literally *Previous Catalog Number*
  ([docs.symbiota.org](https://docs.symbiota.org/Editor_Guide/Editing_Searching_Records/catalog_numbers/)).
  SPNHC's guidance on numbering is cool on leaning on `otherCatalogNumbers` —
  it prefers a relational system with a persistent identifier beside the
  number — and notes that recataloguing a large collection is often
  unfeasible and that a superseded number may already be in print; but it
  treats recataloguing as regrettable and normal, not forbidden
  ([spnhc.org](https://spnhc.org/numbering-natural-history-collections/)).
- **`dwc:occurrenceID`** is the record's persistent, globally unique
  identity, and it must never change. GBIF treats a changed `occurrenceID` as
  a **new record**: a fresh `gbifID`, a fresh URL, the old one deprecated and
  every link to it broken. Since 2022 GBIF polices it — ingestion **pauses**
  when more than half the identifiers in a new version differ from the last,
  an issue is opened and the publisher emailed — and an intentional change is
  migrated only against an old→new list the publisher supplies, which GBIF
  uses to carry the `gbifID`s and URLs across
  ([data-blog.gbif.org](https://data-blog.gbif.org/post/improve-identifier-stability/)).
  Symbiota mints its own UUID for it and advises that the value be kept with
  the canonical record wherever that record is managed outside Symbiota.

Beeline has the first and not the second. The store carries no
`occurrenceID` at all — nothing in `schema/*.sql` or `src/model.ts` outside
the legacy staging — and this ADR is the decision that supplies one. What it
does carry is the **field number** (*Field number* in
[CONTEXT.md](../../CONTEXT.md)): the per-specimen number Beeline mints and
prints on the label, `specimen.field_number` in the store. It goes onto a pin
in a museum drawer, becomes the stem of the museum's identifier in Ecdysis
(`WSDA_2303966`), and travels to GBIF — and it is a `catalogNumber` in Darwin
Core's terms, the collection's number, the one that is allowed to move.

One word does two jobs here, so it is worth being exact once. In this
project's own vocabulary *catalog number* means the **museum's** identifier —
Ecdysis's `WSDA_…`, which fills `dwc:catalogNumber` in what the museum
publishes — and ours is the field number; that is the distinction beeline-nfo
settled, and nothing here changes it. But `dwc:catalogNumber` is also a
*slot*, and this ADR first had the field number fill it in the exports
Beeline writes itself. The museums asked otherwise (*Amendment*, below): the
slot is theirs, and the field number goes out as `dwc:fieldNumber`. Oregon does
not use Ecdysis; its records carry an OSAC URI as their `occurrenceID`, and
that URI is the subject of the next section. OSAC publishes Oregon's records
to GBIF itself, from its own IPT, as the
[Oregon Bee Atlas](https://www.gbif.org/dataset/1fa69ff3-3e40-465f-927f-12b1484d3731)
dataset — 64,913 records through the 2024 season as of the 2026-07-28
release, Lincoln Best its originator.

### The reference implementation derives the permanent one from the mutable one

Oregon's `occurrenceID` is built *from* the field number —
`https://osac.oregonstate.edu/OBS/OBA_${fieldNumber}` at `#indexOccurrences`
in `worker/src/handlers/ObservationsSubtaskHandler.js` — so the identifier
that must never change is a function of the one that is allowed to. It is
written only where the field is empty (an `occurrence[occurrenceId] || …`
guard), so a URI that later diverges from its field number is never
corrected: it fossilises, and then it names somebody else's specimen.

One record from the production dump: field number `25055898`, occurrence URI
`https://osac.oregonstate.edu/OBS/OBA_25048415`. The number in the URI is a
different record's field number, and the seventeen records after it carry
the same offset of 7,483. That is one block of eighteen; the largest is 214
consecutive numbers, `25056482`–`25056695`, all offset by 6,899, and every
block falls inside `25055898`–`25057412`. Measured over the 383,032 records
(2026-09-09): 592 carry an OSAC URI whose embedded number is not their own
field number, and in **every one** of the 592 that number is some other
record's — consecutive blocks, a constant offset per block, all from 2025.

Separately, 216 `occurrenceID` values sit on more than one record, 598
records in all: 210 OSAC URIs on 462 records, the widest (`…/OBA_25016980`)
on 29, and 6 bare numbers of unestablished origin on 136 records across three
states, the widest of those on 51. Whether the misembedded URIs and the
duplicated ones share a cause is **not** established. They overlap on 251
records, which is suggestive and not proof, and the bare-number population
looks different in kind from either.

The cause of the misembedding is not established either, but its shape
argues for one hypothesis and against the obvious one. Constant offsets over
contiguous runs of field numbers are the fingerprint of a **misaligned
assignment pass** — two ordered sequences zipped together from different
starting points, which `#indexOccurrences` could produce by numbering over a
differently ordered or differently sized set than the one it wrote URIs for.
The first suspect, the reference implementation's primary key (a sha256 over
business data that can be edited), would insert *duplicate rows* when a
hashed field changes; it would not shift a whole block of URIs by a constant.
Oregon publishes to GBIF by hand and only after the embargo, so this is very
likely caught *before* publication; whether any of the 598 has already gone
out is an open question below. The defect is beeline-1kb.14; the minting
proposal it motivates is beeline-1kb.15.

### What staff have said

Phase 5 has to decide how a number behaves after it is printed, and the two
people who run printing have answered in opposite directions. Andony, the
program lead ([gh-17](https://github.com/melittologist/beeline/issues/17),
2026-08-31): *"Field numbers are not voided, even if no physical specimen
exists for a given number"*, and the label system should *"support
reprinting of existing IDs when label metadata is updated"*. Arthur, who runs
the printer (2026-09-08): numbers *"have been permanently scrapped"*, and a
label that disagrees with its record is reprinted *"under a different field
number"*.

The gap narrowed the next day. Arthur confirmed (2026-09-09) that a
lost-label reprint keeps its field number — same data, same number — so the
renumbering he describes is confined to the case where a printed label
disagrees with the record behind it, and does not extend to every reprint.
His wording elsewhere — *"check which label matches the information
associated with a field number"* — only parses if two labels already carry
one number, which is duplicate repair rather than ordinary correction, and
on that case the two accounts agree. What was left was one question: when the
data behind a printed label turns out to be wrong, is the replacement printed
under the same number or a new one?

*Answered 2026-10-21.* The same number. Arthur, on
[gh-17](https://github.com/melittologist/beeline/issues/17#issuecomment-6327562233):
when the data is wrong, the record is corrected and a new label for that
record is printed with the corrected data, and afterwards both should be
visible — the record's edit history, and the print history of the original
label and of the reprint. That is Andony's account and decision (2) below;
the renumbering Arthur had described is the duplicate repair of (4). He
also answered the companion question: nobody need confirm that the old
label came off the pin, since the case is too rare to be worth recording.

The data cannot break the tie
([field-number-history.md](../field-number-history.md)): 545 specimen
identities carry more than one number at the same coordinates, but 1,778
more with differing coordinates are same-day duplicate sample numbers
producing an identical signature, so 545 is an upper bound and not a count of
renumberings. Exactly one number is provably duplicated, `25051768`, and it
was made by the reference generator reissuing a held number, not by anyone's
policy.

### What rides on the answer, and why the first version overstated it

The first version of this ADR argued against renumbering on the ground that,
on Arthur's account, *"every catalog number in Ecdysis is one correction
away from being stale"* and *"every catalog number already published becomes
perishable"* — that a renumbering was a standing obligation to tell the
museum and GBIF about a retired identifier, which nobody had designed. Those
sentences are kept because they were the argument, and the research above
undercut them. They are true of the reference implementation, where the only
persistent identifier is a function of the field number and a renumbering
really does orphan the URI. With an `occurrenceID` of Beeline's own they are
largely false: a renumbering costs an `otherCatalogNumbers` entry, which is
what the field is for, and GBIF sees the same record with an updated
`catalogNumber` — no migration, no new `gbifID`, no broken link. The
staleness argument was an artefact of reasoning as though the field number
carried downstream identity, which is the reference implementation's
arrangement and not Darwin Core's.

What survives against renumbering is the **physical** argument, and it is
real but weaker. A specimen already pinned under a label saying `25051768`,
reprinted under `26000412`, is a pin that may wear two labels with two
numbers and nothing on it to say which is current; under reuse the two agree
and the stale one is redundant rather than ambiguous. Whether the old label
ever comes off is *Does anyone want the label swap confirmed?* in
[questions.md](../questions.md), and nobody
has said it does.

So the gh-17 question is real, and it is considerably less consequential
either way than this ADR first said: whichever way it falls, published
records stay findable. What each answer costs the model is stated under
Consequences.

## Decision

*The first sentence below was replaced on 2026-10-23 by the second
amendment: Beeline mints no `occurrenceID`, and a specimen's identity
downstream is the one the museum database assigns. The rest stands.*

**A specimen's identity downstream is an `occurrenceID` Beeline mints once
and never changes. The field number is a label identifier — published as
`dwc:fieldNumber`, never as the museum's `catalogNumber` — minted once,
reused on every reprint, and replaceable at a known cost.** For the field number Beeline
proceeds on Andony's account (Peter, 2026-09-09): it is the program's stated
policy, it is independently the rule the project had already reasoned its
way to (beeline-1kb.5), and it is the simpler of two survivable options —
nothing to renumber, nothing to explain to a collector holding a label whose
number the store no longer shows, and the print history in (10) already
answers which label is right.

### The two identifiers

1. *Replaced 2026-10-23 by the second amendment, below: Beeline mints no
   `occurrenceID`. Kept as it was decided, with the review note that
   followed.* **An `occurrenceID` is minted once per specimen, opaque, and independent
   of the field number.** It is issued at the same moment as the field number
   — print-run freeze, when the run creates the specimen records (*Specimen*,
   CONTEXT.md) — and is a function of nothing: not the field number, not the
   atlas, not the year. It never changes, and no operation exists to change
   it. It is the value Beeline publishes as `dwc:occurrenceID` and the one
   Ecdysis and GBIF are asked to cite. Its shape — a UUID, or a URI under a
   domain the program controls — is not decided here; what is decided is that
   nothing is ever read out of it and that it is never re-derived.

   *Reviewed 2026-09-25.* The first version said the field number could not
   be **in** it, and that was more than the argument supports. (2) makes the
   field number permanent, so a URI built from it at the freeze and never
   rebuilt — OSAC's `…/OBS/OBA_<number>` form, minted once — is a function of
   a value that no longer moves, and is as permanent as a UUID. What the
   reference implementation got wrong was not the shape but the derivation:
   the URI was computed from the *current* field number and written only
   where empty, which is how 592 came to name somebody else's specimen. What
   is still true is narrower. Such a URI collides in exactly the case (4)
   repairs, two specimens on one number, so it cannot be the identity of an
   imported specimen until beeline-1kb.14 is settled; Beeline-minted numbers
   cannot collide, since the registry's key forbids it. It names one atlas,
   so it can be Oregon's form and not the program's. And it visibly disagrees
   with the label after a repair, which invites the correction that
   fossilised the reference implementation's — a UUID says nothing, so nobody
   edits it. Beeline mints a UUID v7 today (PR #74) and would mint the URI
   form for Oregon on the same terms if OSAC asks for it.
2. **The field number is minted once and every reprint reuses it.** Lost,
   destroyed, never attached, or data found wrong after printing — the
   replacement carries the *same* field number. There is no correction
   reprint that renumbers. A reprint is a new print event, not a new
   identity, and downstream sees the same `occurrenceID` with the same
   `catalogNumber`.
3. **Nothing is voided.** A number whose specimen turns out not to exist
   stays issued and stays attached to its record. Beeline has no void, scrap
   or retire operation and no `voided` state; *Voided field number* in
   CONTEXT.md names a state the model does not need.
4. **A duplicate is repaired by minting forward, never by reassigning, and
   the old number is published as `otherCatalogNumbers`.** Where two
   specimens carry one number, the one whose label matches its record keeps
   it, and the one whose label does **not** match is minted a new number.
   This is the only circumstance in which the number a specimen carries
   changes, and it is a repair to a defect rather than a lifecycle step. It
   is recorded as an authored event
   ([ADR 0007](0007-authored-changes-are-events.md)) naming both numbers.
   Downstream this is a case the vocabulary provides for: `fieldNumber`
   takes the new value, the old one goes into `otherCatalogNumbers` — "other
   human-used identifiers for the same Occurrence" covers a number printed
   on a pin, not only a museum's — the `occurrenceID` does not move, and GBIF
   sees the same record with two fields updated — no migration, no new
   `gbifID`, no broken link.

### The registry

5. **A minted number is a row in `minted_field_number`, and the insert is
   the mint.** Uniqueness among the numbers Beeline mints is enforced by the
   engine: the registry's `field_number` PRIMARY KEY *is* the guarantee
   ([schema-sketch.md](../schema-sketch.md), phase 5). No code assigns a
   field number except by inserting that row, and a number absent from the
   registry was not minted by Beeline. This is requirement 2, field-number
   uniqueness, in
   [reference-implementation.md](../reference-implementation.md); it was
   worded as *catalog-number* uniqueness until 2026-09-09, a leftover from
   before the vocabulary was settled, and was always about `fieldNumber`.

   The two-table shape is not decoration. A `UNIQUE` on
   `specimen.field_number` cannot exist — `25051768` is on two imported rows
   — and the obvious repair, a partial unique index over minted rows only, is
   forbidden by [ADR 0001](0001-duckdb-first-with-portable-sql.md):
   PostgreSQL has them and DuckDB does not, and that ADR names
   `minted_field_number` as the dialect-neutral answer. So legacy numbers are
   **attributes** carried on the specimen and governed by nothing, while
   minted numbers are **rows in a registry** and governed absolutely; a
   number's provenance is a fact about which table it appears in rather than
   a flag anyone has to set. One consequence is a decision, not a detail: a
   print run cancelled after minting leaves its numbers **burned** — issued,
   attached to nothing, and never reissued. Gaps are harmless and reuse never
   is ([field-number-history.md](../field-number-history.md) counts ~86,000
   gaps already).
6. **One row per minted number, not per specimen, and the current number is
   derived.** This corrects the sketch, which keys the registry 1:1 to the
   specimen (`specimen_id NOT NULL UNIQUE`); that cannot survive (4), since
   minting the replacement number for a specimen that already holds a row
   either violates the UNIQUE or overwrites the row and loses the number that
   was burned. So `field_number` stays the PRIMARY KEY and the guarantee,
   `specimen_id` is a plain reference, and which number a specimen currently
   carries is *derived*, exactly as `determination_of_record` is derived from
   append-only determinations (`schema/040`). "The latest row" needs
   something to order by, and the number cannot supply it — (9) makes it
   opaque, and after a repair the replacement is not reliably the larger. So
   the registry carries what `determination_of_record` carries, a
   `minted_at` timestamp **and** a draw from `entity_id_seq`, ranked
   `ORDER BY minted_at DESC, entity_id DESC`
   ([`schema/110`](../../schema/110_view_determination_of_record.sql) does
   the same, for the same reason: two events can share a second). The
   sequence is the tie-breaker that makes the answer deterministic rather
   than whichever row the engine happened to return, and it is monotonic
   across the whole store by [ADR 0002](0002-entities.md). It also makes
   `otherCatalogNumbers` fall out for free — a specimen's superseded numbers
   are its non-current rows, which is the value Ecdysis and GBIF want
   published beside the current one.
7. **Against imported numbers the rule is stated, not enforced — and
   checked.** The PRIMARY KEY compares registry rows to each other, so it
   stops two *minted* numbers colliding and nothing else. It cannot see
   `specimen.field_number`, where 383,031 imported numbers live — so on its
   own it would happily mint `1900001` onto a second bee while the first
   wears that number on a pin in a drawer. No engine-level constraint closes
   that: a cross-table exclusion is not portable, and the partial index is
   forbidden above. So the rule is stated: **a mint never lands on a number
   the imported corpus already uses**, whose ceiling is `26072091`. And
   because a stated rule is a rule somebody breaks, it is checked the way
   this project checks everything the engine cannot hold: a view of minted
   numbers that collide with an imported one, asserted empty by test, the
   same shape as `sample_elevation_stale` and
   `sample_primary_collector_invalid`.

   This decides nothing about the *shape* of new numbers — that is a printing
   question, per (9). Continuing to seed each season from the year is safe
   and stays available: `27000001` clears the imported ceiling by 927,910,
   and the busiest year on record printed 76,409 labels, so a year's block
   has an order of magnitude of headroom. What the rule forbids is narrower,
   and in the blow-away era — the time before cutover, when the store is
   rebuilt from scratch at will — it is a live hazard rather than a
   hypothetical: the reference implementation falls back to the year *when
   the scan finds nothing to increment from*, and a rebuilt or reseeded store
   has an empty registry beside a full corpus. Seeding from the year alone
   would then have picked `26000001` during 2026, squarely inside the
   imported `26` block. So the seed reads the imported corpus as well as the
   registry, never the registry alone.
8. **Both identifiers are authored data and outlive a rebuild.** This is the
   rule *Data handling* in [CONTEXT.md](../../CONTEXT.md) already states,
   with field numbers as its first example: what Beeline mints exists nowhere
   else, and a rebuild must not recompute it. A registry living only inside
   the store would break the burn guarantee in (5) in a way nothing would
   notice — a number minted for a print run that was then cancelled sits in
   the registry and on no specimen, so after a `db:reseed` it is in neither
   the registry nor the corpus, and the next mint issues it again; the
   specimen it was burned for may by then be on somebody's bench. The
   ordering in (6) has to survive with it, since an ordering rebuilt from
   scratch would renumber the history it is meant to order. The
   `occurrenceID` is the same kind of fact and the more urgent case: a field
   number lost to a rebuild is on a pin and can be read back, but an
   `occurrenceID` lost to a rebuild exists in GBIF and nowhere else, and
   reminting it is precisely the changed-identifier event GBIF pauses
   ingestion over. So both survive the blow-away, by the route the store
   already has for facts promotion cannot recompute (`CARRIED_TABLES` in
   `src/reseed-store.ts`, where `inat_place` sits for the same reason) or by
   the route corrections and the change logs take, outside the store
   altogether ([ADR 0004](0004-correction-overlay.md),
   [ADR 0007](0007-authored-changes-are-events.md)). Which of the two is an
   implementation question for phase 5; that it is one of them is not.

   *Implemented otherwise (2026-09-17, beeline-1kb.2), and this note says
   how.* Neither route was taken: a reseed carries no print run and no minted
   number, and reports how many it left behind. Every one of those rows
   hangs off an `entity_id` a reseed redraws — the run off the person who
   prepared it, the minted specimen off a sample promotion re-mints — and
   remapping them is a job with no customer, because the sandbox is the only
   store that will ever reseed and its runs are rehearsals. What actually
   makes both identifiers outlive a rebuild is that after cutover there is no
   rebuild: a deployed store is migrated, never reseeded
   ([ADR 0006](0006-migrations-for-deployed-stores.md)), and backups are
   mandatory from the first real run. Before cutover a reseeded store mints
   again from the imported ceiling, which is what the seed rule in (7)
   guarantees is safe. From production's first run (3 November 2026,
   beeline-83b8.13) that is enforced rather than stated: `db:reseed` refuses
   a source holding any print run or minted number, where it used to count
   them as left behind, and `legacy:promote` refuses a target holding any.

### What reads them

9. **A field number is opaque, and so is an `occurrenceID`.** No code parses
   a season, a year, an atlas or a project out of either. The two-digit
   prefix is the year the printer ran and disagrees with the collecting
   season on 38,842 records; the `E` prefix is part of the identity and is
   never stripped, since 411 of those numbers collide with plain ones without
   it. Whether new numbers continue the eight-digit shape is a printing
   question and not decided here; whatever the shape, nothing reads it. The
   reference implementation's habit of reading the field number back *out
   of* a downstream identifier — `WSDA_` stripped from Ecdysis's
   `catalogNumber`, `OBA_` embedded in the OSAC URI — is the habit this rule
   ends: the join from a downstream record to a specimen is by
   `occurrenceID`.
10. **Print runs are events with durable history** — what was printed, when,
    on which sheet, from which data (requirements 5 and 6 in
    [reference-implementation.md](../reference-implementation.md)). This is
    what makes (2) safe. Once a wrong label and its corrected reprint carry
    the same number, the number cannot say which physical label is current
    or which sheet the wrong one went out on; only the print history can.
    That need begins with the first label Beeline prints and has nothing to
    do with the historical corpus, all of which is printed and finished —
    when a pre-2026 label was printed is not a question anyone needs answered
    (Peter, 2026-09-09).

### Amendment, 2026-10-22: `catalogNumber` is the museum's

Andony answered for the museums on
[gh-98](https://github.com/melittologist/beeline/issues/98#issuecomment-6327322699),
on Lincoln Best's advice: Beeline must not fill in `catalogNumber`; its own
number goes out as `fieldNumber`. Lincoln adds Oregon's catalog numbers by
hand, and Washington's and British Columbia's can be read from Ecdysis. That
is the reference implementation's arrangement too, whose occurrences file
kept the minted number in `fieldNumber` and the museum's in `catalogNumber`.

So in every file Beeline writes, `dwc:fieldNumber` on a specimen row is the
field number and `dwc:catalogNumber` is the museum's number where a museum
has reported one, and empty otherwise. Beeline records what Ecdysis says in
`specimen_catalog_number` and never derives `WSDA_` from the field number;
Oregon's stays empty until OSAC's numbers have a route in. Darwin Core
means `fieldNumber` for the collecting event, which is why the specimen
rows used it for the sample number until now. The samples download, one
event per row, keeps that meaning, and the specimens download carries the
sample number as `sampleNumber`, a column of Beeline's own. Nothing else
here moves: the field number is still minted once and reused on every
reprint, and a duplicate repair still publishes the old number in
`otherCatalogNumbers`, under (4).

### Second amendment, 2026-10-23: the `occurrenceID` is the museum's too

The first amendment was about catalog numbers, and Peter extended it to the
`occurrenceID` (2026-10-23, beeline-1kb.15). Beeline mints none. A specimen
gets its `occurrenceID` when its record reaches the museum database —
Symbiota assigns a UUID unless the collection supplies one — and every file
Beeline writes leaves the field blank until then. Reading the museum's back
and publishing it is a courtesy to whoever joins Beeline's exports to Ecdysis
or GBIF, not something Beeline needs, so an export that never carries one is
acceptable (beeline-9ut.8, built only if a program asks for it).

The reasons (1) gave for minting are not wrong; they stop being Beeline's to
act on. What GBIF polices is the identifier the *publisher* sends, and
Beeline is not the publisher: Washington's records reach GBIF through
Ecdysis, and Oregon's through OSAC's own IPT. An identifier Beeline minted
would have been one more for the museums to reconcile with their own —
Symbiota "advises that the value be kept with the canonical record", and for
a pinned specimen the museum holds the canonical record. So the join from a
museum record back to a specimen stays where `src/load-ecdysis.ts` already
has it: the catalog number, then Symbiota's record id once a match is made.

What changed in the code: the freeze (`src/print-run.ts`) mints only the
field number; `specimen.occurrence_id` and its unique index are gone from
`schema/030`, and migrations 0060 and 0061 drop the index and then empty the
column on a deployed store, which cannot drop the column until a reseed; the
specimens CSV and the Darwin Core archives write `occurrenceID` blank, and the
legacy-format export carries the legacy row's value where there is one and
nothing otherwise. The UUIDs minted from 2026-09-17 to now were all from
rehearsal runs on the sandbox and none was published.

That last point is a real difference from the reference implementation,
which filled `occurrenceID` and `resourceID` with
`https://osac.oregonstate.edu/OBS/OBA_<field number>` for every Oregon
specimen it numbered. So an Oregon specimen Beeline prints reaches the
legacy-format file with neither, where the old file had the URI. Whether
Beeline should write OSAC's form for Oregon — minted once at the freeze and
never re-derived, which the review note under (1) found admissible — is
beeline-1kb.22, and OSAC's to answer.

What still stands: (2), (3) and (5)–(7) are about the field number and are
untouched, and so is (10). (4) still repairs a duplicate by minting forward
and publishing the old number in `otherCatalogNumbers`, but its promise that
no published link breaks now rests on the museum's identifier being
independent of the field number: true of Ecdysis's UUIDs, and for Oregon
only if OSAC's identifier stops embedding the number (beeline-1kb.22). (8)
keeps its rule for the field number. (9) keeps its rule that nothing reads
meaning out of an identifier; its last sentence, that the join is by
`occurrenceID`, is replaced as above. Under the open questions, (1)
mostly falls away — what Oregon's export carries is beeline-1kb.22, about
OSAC's identifier rather than one of Beeline's — and so does (2), since
Ecdysis keeps the UUID it mints.

### Note, 2026-11-21: British Columbia's identifiers, and why Beeline still mints none

The second amendment stands: the museum database assigns the `occurrenceID`
and Beeline reads it back. This note records what was learned and decided
when British Columbia's first upload from Beeline was prepared
([the plan](../research/publishing-to-ecdysis-and-gbif.md),
[the upload](../architecture/the-upload-to-ecdysis.md)).

**What Ecdysis publishes depends on a setting each collection has**, its GUID
source ([test results](../research/symbiota-import-test-2026-11-20.md), B2 and
D4; Symbiota's `DwcArchiverCore.php` 1565-1573):

| The collection's GUID source | What Ecdysis publishes as `occurrenceID` | An `occurrenceID` in an upload |
|---|---|---|
| Symbiota's own UUID (Washington, in WSU's shared collection) | the stored `occurrenceID` if there is one, else the record's UUID | ignored |
| the catalog number (British Columbia today) | the stored `occurrenceID` if there is one, else the catalog number | ignored |
| the `occurrenceID` | the stored `occurrenceID`; a record with none is left out of the published archive | stored on a new record, and replaces a different one on an existing record |

So "Symbiota assigns a UUID unless the collection supplies one", as the second
amendment put it, is true of Washington and not of British Columbia. British
Columbia's records (9,452 in the copy of the collection Beeline read on
2026-11-20, of which Beeline matches 9,438 to its own specimens) are published
with the catalog number (`BCBA_` and the label number) as their `occurrenceID`,
which is the form the original decision set out to avoid: a corrected catalog
number would become a new record to GBIF. That copy carries each record's
Symbiota UUID, whether or not Beeline matched the record.

**Decided (Peter, 2026-11-21): proper permanent identifiers for British
Columbia, assigned by Ecdysis, for now.** British Columbia's collection should
publish Symbiota's own UUIDs, as Washington's does, so that old and new records
have one kind of identifier and Beeline builds nothing. The alternative,
Beeline minting an identifier at the print-run freeze and sending it, was
drafted and reviewed and not chosen: it needs a table, a repair and a delicate
change on Ecdysis's side, it leaves the old records on catalog numbers, and it
brings back the second authority the second amendment removed. What it would
buy is an identifier that exists before the record reaches Ecdysis and that
survives a move off Ecdysis; if either comes to matter, this is where to
start again.

**What the change needs, none of it Beeline's to do alone:**

1. Changing the collection's GUID source to Symbiota's UUID changes the
   published identifier of every record that has no stored `occurrenceID`, at
   once. GBIF treats a changed identifier as a new record unless it is given a
   list of old and new first.
2. Beeline writes that list (beeline-8dx9.14) from a fresh read of the whole
   collection, made after the 2026 upload so that the new records are in it:
   one row for every record in the collection, matched to a Beeline specimen or
   not, giving the catalog number published today and the record's UUID. A
   record that does have a stored `occurrenceID` keeps it under either setting,
   so it is left out of the list and counted.
3. The list goes to GBIF's helpdesk from the dataset's publisher, the Native
   Bee Society of British Columbia, before the setting changes.
4. The setting is changed by whoever administers collection 196, and no record
   is added to the collection between the read the list was written from and
   the change.

**The upload of 30 November 2026 does not wait for this.** It sends no
identifier, so the new records are published under their catalog numbers like
the old ones until the setting changes, and are then covered by the same list.
An independent review of the drafted amendment found, from GBIF's registry,
that GBIF reads British Columbia's Ecdysis archive about weekly, so the new
records reach GBIF within days of the upload; that reading has not been checked
again here.

**Still open:** who administers collection 196; whether it is managed as live
data, which every test assumed; and whether British Columbia wants the change
at all, which is its society's to say.

## Consequences

**Downstream identity is stable regardless of what happens to the number.**
Ecdysis's `catalogNumber` and Oregon's occurrence URI are no longer *derived*
from the field number in the sense of being recomputable from it: the
museum's number may still be shaped `WSDA_<field number>` because that is
what WSUC expects, but the record it belongs to is found by `occurrenceID`.
*If a number is retired after publication, how do Ecdysis and GBIF learn of
it?* in [questions.md](../questions.md) dissolves in the ordinary case, and
in the duplicate repair of (4) it is answered by the vocabulary itself rather
than by an
obligation this project has to design.

*Since the second amendment (2026-10-23), the record is found by its catalog
number and then by Symbiota's record id, and keeping the identifier stable
downstream is the museum's to do. The paragraph holds wherever the museum's
`occurrenceID` is independent of the field number, which Ecdysis's UUIDs are;
for Oregon it waits on beeline-1kb.22.*

**The Oregon URI form has to be decided with OSAC, not inherited.** Beeline
cannot keep emitting `https://osac.oregonstate.edu/OBS/OBA_<field number>` as
an `occurrenceID` and satisfy (1), because that form *is* the field number.
Either OSAC keeps that URI as a catalog-number-like alias and Beeline's own
identifier is the `occurrenceID`, or OSAC's URI takes an opaque stem, or the
program controls a domain of its own. Open question below.

*Since the second amendment this is OSAC's question alone (beeline-1kb.22):
Beeline emits no `occurrenceID`, for Oregon or anywhere else.*

**Which label is right is a question for the print history, not the number.**
The latest print event for a specimen carries the intended label. That is a
requirement on the print-run model rather than a side effect, which is why
(10) is in the decision and not in the roadmap.

**A stale label on a pin is benign.** Nothing says a superseded label comes
off, and whether the swap is ever confirmed is its own question in
[questions.md](../questions.md), which this ADR does not close. Under this
rule a stale label and its replacement say the same number, so the specimen
stays identifiable either way.

**Proofing has to answer with every specimen a number matches.** Historical
numbers are not unique and one pair was printed twice, so the field-number
lookup the operator proofs against must return all of them beside the print
run each label came from (requirement 6). A single-row answer proofs an
arbitrary one, which is how `25051768` passed twice.

**The corpus is inherited as it is, and now that includes its
`occurrenceID`s.** Five identifier eras, roughly 86,000 skipped numbers, 411
`E` numbers that collide when the letter is stripped, one live duplicate, one
ghost record — Arthur's term for a row still carrying a number with its other
fields emptied — and 598 records sharing an `occurrenceID` with another. None
of it is repaired by this decision and none of it is a worklist; historical
records keep what they have. The imported `occurrenceID`s in particular are
kept verbatim, because some may already be published and the one thing worse
than a duplicated identifier is a migrated one nobody told GBIF about. What
to do with the 598 is beeline-1kb.14, and the answer depends on the last open
question below.

*Reviewed 2026-10-01.* For Oregon, "verbatim" and "as published" are not the
same value, so keeping the first does not protect the second. Field number
`1900026` is on GBIF as `https://osac.oregonstate.edu/SP/OSAC_0001252110`,
OSAC's catalog URI for a specimen it holds, and in the legacy corpus as
`https://osac.oregonstate.edu/OBS/OBA_1900026`. 4,636 published records are
like it — matched to the corpus by field number, published under a different
identifier — all from the 2017–2024 seasons, so all settled; another 66 match
a corpus record with no `occurrenceID` at all. An export carrying the
corpus's value would hand GBIF those 4,636 specimens under new identities,
which it reads as new records beside the existing ones. The published
identifier is OSAC's to state, and which of the two an Oregon export carries
is beeline-1kb.22.

**Had Arthur's account been the practice, this ADR would have changed at (2)
and (4), and the cost was bounded.** Had gh-17 come back saying that a
bad-data reprint does renumber, the model would have needed a renumbering
event beyond the duplicate repair in (4), the reprint screen would have had
to offer it, `otherCatalogNumbers` would have become a routine export column
rather than an exceptional one, and beeline-1kb.5 would have reopened on
that narrower question. Nothing about (1), (3) or (5)–(10) would have moved:
a superseded number is a non-current registry row, as it already is after a
repair, not a voided one. That bounded cost is why the status stayed
proposed for six weeks while the rest of phase 5 was built, and why the
reprint path waited. It came back the other way on 2026-10-21 (*What staff
have said*, above), so (2) stands as written and the reprint path can be
built on it. What the answer adds is a requirement rather than a change: a
reprint's print history must be readable beside the original's, with the
edit that caused it — which `printed_label`, one row per label per run,
and the sample's change log already hold.

## Open questions

gh-17's numbering question is answered (above). The reframing opened three
more, none of which this project can answer alone:

1. **For Oregon specimens, does OSAC want its `https://osac.oregonstate.edu/OBS/OBA_`
   URI form to be the `occurrenceID`, or an alias beside a UUID?** Either
   works (see the review note under (1)): as the `occurrenceID` it is minted
   once at the freeze from the field number and never re-derived; as an
   alias it is a catalog number beside a UUID. What does not work is
   deriving it live from the current field number, or backfilling it over
   legacy numbers before beeline-1kb.14 is repaired. This is a question for
   OSAC through Andony, and it decides what Beeline's Oregon export carries in
   which column. Two facts bear on it (2026-10-01): the URI names no page of
   its own — `…/OBS/OBA_<anything>`, a real number or not, serves the same
   static page pointing at the Melittology Lab — and OSAC already publishes a
   second form, `…/SP/OSAC_<catalog number>`, for the specimens it has
   catalogued (beeline-1kb.22).
2. **What do Ecdysis and WSUC expect for Washington?** The museum's
   `catalogNumber` is `WSDA_`-prefixed and the reference implementation reads
   the field number back by stripping the prefix. Under this ADR the join is
   by `occurrenceID`, which means Ecdysis has to carry Beeline's rather than
   mint its own — Symbiota will generate a UUID where none is supplied and
   advises keeping it with the canonical record, which is the wrong way round
   for a record whose canonical home is Beeline. Whether the Washington
   import accepts a supplied `occurrenceID`, and whether anyone at WSUC minds
   the catalog number continuing to be shaped from the field number, is a
   question for whoever runs the Ecdysis side (*Will Ecdysis accept an
   `occurrenceID` we supply?* in [questions.md](../questions.md)).
3. **Have any of the 598 records already been published?** Oregon publishes
   to GBIF by hand and after the embargo, so probably not — but it is a
   probability rather than a fact, and the repair for a duplicate that has
   gone out (a supplied old→new list, per GBIF's migration route) is
   different from the repair for one that has not (fix it before it does).
   Andony can answer this from the publication history.

   *Answered 2026-10-01: no duplicated identifier has; one of the specimens
   has, under an identifier of its own.* In the corpus fetched 2026-09-28 the
   population is 204 identifiers on 574 records, against the 598 counted on
   2026-09-09: 438 Oregon records from 2025 sharing 198 OSAC URIs, and 136
   from 2024 in Oregon, Idaho and Washington sharing six bare numbers. OSAC's
   published archive (the 2026-07-28 release) holds nothing later than the
   2024 season and no identifier twice, and none of the 204, nor any of the
   592 misembedded URIs, appear in it. Matched by field number instead, so
   that a specimen published under some other identifier is not missed, one
   of the 574 records is there: `2463556`, an Idaho specimen from 2024 whose
   corpus identifier is the bare `6556262` it shares with 34 others, published
   by OSAC as `…/OBS/OBA_2463556` — its own number, and not the duplicate. None
   of the 592 misembedded records is there by field number either. The six bare numbers are on GBIF only
   as other publishers' records — `7842549` is a woodcock in the Estonian
   Ornithological Society's dataset — which is what a bare number as an
   `occurrenceID` invites. The 2025 season goes out at OSAC's next annual
   update, so the repair is still the cheap one, but only until then.

## Alternatives considered

**Derive the `occurrenceID` from the field number**, as the reference
implementation does. Rejected: it is the conflation this ADR exists to undo.
Every cost the first version attributed to renumbering — a perishable
published identifier, a standing notification obligation — is a cost of this
derivation, not of renumbering, and the 592 fossilised URIs are what it does
in practice.

**Renumber on correction.** No longer rejected on the ground that every
published catalog number becomes perishable — the Context says why that
argument fell. Not chosen because reuse is simpler and is the program's
stated policy, and because a pin wearing two labels with two numbers is an
ambiguity where two labels with one number are a redundancy. Kept for the one
case where there is no alternative, duplicate repair.

**Compound identity `(atlas, field number)` forever.** Considered because
history is not globally unique. Rejected for new numbers: there is one
production deployment and one sequence, so a constraint is enough, and a
compound key would propagate into every downstream identifier to solve a
problem only the archive has — and under (1) it would be solving it in the
wrong identifier anyway. Historical data is handled as historical data.

**Split on case — reuse for ordinary corrections, renumber where Arthur's
account applies.** Tempting, since his wording may be about duplicates all
along, and (4) already carves that case out. Rejected as a reconciliation
made *for* staff rather than *with* them: it would encode an agreement
nobody has confirmed, and the failure mode is Beeline quietly doing something
neither of them described.
