-- Print runs (beeline-1kb.2, ADR 0008). A run is the batch act of printing:
-- the printer says "I'm ready to print now", and that moment FREEZES the set
-- of printable samples — the run creates their specimen rows, mints their
-- field numbers, and snapshots what each label will say. It mints no
-- occurrenceID: the museum database assigns that (ADR 0008, second amendment).
-- From then on the run moves prepared → approved → printed → mailed, or is
-- canceled before it prints. Nothing here is recomputable: a rebuild must
-- not remint (CONTEXT.md, Data handling), and a deployed store is migrated,
-- never reseeded (ADR 0006).
--
-- State is derived from the timestamps rather than kept in a column: the
-- CHECKs order them, and print_run_state (schema/155) names the state, so
-- there is no copy to police. Every "who" after prepared_by is a plain
-- INTEGER rather than a foreign key, deliberately: a foreign key makes the
-- column indexed, and DuckDB refuses to UPDATE an indexed column on a row an
-- incoming foreign key references (duckdb/duckdb#20246, pinned in
-- test/schema.test.ts) — and every run is referenced by its labels from the
-- moment it exists, so approving it would have been impossible. prepared_by
-- is written at INSERT and can stay a reference.
CREATE TABLE print_run (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  atlas_id     INTEGER REFERENCES program(entity_id),
  prepared_by  INTEGER NOT NULL REFERENCES person(entity_id),
  prepared_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by  INTEGER,
  approved_at  TIMESTAMPTZ,
  printed_by   INTEGER,
  printed_at   TIMESTAMPTZ,
  mailed_by    INTEGER,
  mailed_at    TIMESTAMPTZ,
  canceled_by  INTEGER,
  canceled_at  TIMESTAMPTZ,
  pdf_sha256   TEXT,
  note         TEXT,
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK ((printed_by IS NULL) = (printed_at IS NULL)),
  CHECK ((mailed_by IS NULL) = (mailed_at IS NULL)),
  CHECK ((canceled_by IS NULL) = (canceled_at IS NULL)),
  CHECK (printed_at IS NULL OR approved_at IS NOT NULL),
  CHECK (mailed_at IS NULL OR printed_at IS NOT NULL),
  CHECK (canceled_at IS NULL OR printed_at IS NULL),
  CHECK (approved_at IS NULL OR approved_at >= prepared_at),
  CHECK (printed_at IS NULL OR printed_at >= approved_at),
  CHECK (mailed_at IS NULL OR mailed_at >= printed_at)
);
COMMENT ON TABLE print_run IS 'One batch act of printing labels (CONTEXT.md, Print run). Preparing it is the freeze: the run creates specimen rows for every pending printable sample in its scope, mints their field numbers (no occurrenceID: the museum database assigns that, ADR 0008), and snapshots each label in printed_label. State is derived from which timestamps are set (print_run_state): prepared → approved → printed → mailed, or canceled while unprinted. Once printed, the samples it covers stop following iNaturalist for date, locality and coordinates (printed_sample).';
COMMENT ON COLUMN print_run.atlas_id IS 'The run''s scope. NULL is the ordinary run today: every atlas that does not print its own labels (absent from atlas_printing), plus samples collected outside any atlas (print_scope_sample) — unless print_run_person has a row for the run, which makes it one person''s print queue instead. Set, the run covers that atlas only, whether or not it prints its own — which is how an atlas that does runs one. Never set together with a print_run_person row.';
COMMENT ON COLUMN print_run.prepared_by IS 'Who froze it. The one author column that is a foreign key, because it is written at INSERT, before any label references the run.';
COMMENT ON COLUMN print_run.approved_by IS 'Who proofed it and said print. A person entity_id, not a foreign key — see the note above the table.';
COMMENT ON COLUMN print_run.printed_by IS 'Who marked the labels as on paper. The moment that matters: from printed_at the samples in this run are locked against upstream edits to date, locality and coordinates.';
COMMENT ON COLUMN print_run.mailed_by IS 'Who marked the envelopes as sent. Per run for now; per collector when mailing addresses exist (beeline-1kb.6, beeline-1kb.16). For a run its printer kept (every label goes to the person whose print queue it printed, print_run_kept_by_printer) nothing is posted, so it is set with printed_by, in the same UPDATE and with the same time.';
COMMENT ON COLUMN print_run.canceled_by IS 'Who canceled it. Only an unprinted run can be canceled, and cancelling destroys nothing: its labels stay as history, its specimens keep their rows with field_number cleared (individuated_specimen, schema/117, takes them out of the count), and its numbers stay burned in minted_field_number.';
COMMENT ON COLUMN print_run.pdf_sha256 IS 'Hash of the sheets as first rendered, recorded so that a later re-render from printed_label can be checked byte-identical rather than assumed.';
COMMENT ON COLUMN print_run.note IS 'Free text from the printer: what was odd about this run, why it was canceled.';

-- A run for one person (beeline-h35m): their print queue, printed as an
-- ordinary run. A satellite table, as atlas_printing is for an atlas, because
-- print_run is referenced by its labels and a NOT NULL column cannot be added
-- to it on a deployed store. The row is written in the transaction that
-- prepares the run, and never changed. A run has either an atlas_id or a row
-- here, never both (src/print-run.ts refuses the pair).
CREATE TABLE print_run_person (
  print_run_id INTEGER PRIMARY KEY REFERENCES print_run(entity_id),
  person_id    INTEGER NOT NULL
);
COMMENT ON TABLE print_run_person IS 'The runs that print one person''s print queue (print_queue_event) and nobody else''s: a run has a row here when the person who prepared it took only what is queued for them: the first labels and additional specimens of the samples in their queue, which it freezes and numbers as the program''s run does, and the reprints in their queue. A run with no row is the program''s run or one atlas''s. Never changed after the run is prepared.';
COMMENT ON COLUMN print_run_person.print_run_id IS 'The run, which holds only labels from this person''s queue.';
COMMENT ON COLUMN print_run_person.person_id IS 'The person whose queue the run printed, and who prints it. A person entity_id, not a foreign key, as the author columns of print_run are not. When every label in the run goes to this person, marking it printed also marks it mailed, since nothing is posted.';

-- The registry: the INSERT is the mint (ADR 0008 §5–6). Uniqueness among the
-- numbers Beeline mints is this PRIMARY KEY and nothing else — no code
-- assigns a field number except by inserting a row here, and a number absent
-- from this table was not minted by Beeline. It cannot see the 383,031
-- imported numbers on specimen.field_number, so not colliding with those is
-- a stated rule (the seed reads the imported ceiling too, src/print-run.ts)
-- checked by minted_field_number_collision (schema/155). One row per NUMBER,
-- not per specimen: a duplicate repair mints a specimen a second number and
-- the first row stays, so specimen_id is a plain reference and the current
-- number is the latest row — ordered by minted_at, then entity_id, exactly as
-- determination_of_record orders determinations (schema/110).
CREATE TABLE minted_field_number (
  field_number TEXT PRIMARY KEY,
  entity_id    INTEGER NOT NULL UNIQUE DEFAULT nextval('entity_id_seq'),
  print_run_id INTEGER NOT NULL REFERENCES print_run(entity_id),
  specimen_id  INTEGER REFERENCES specimen(entity_id),
  minted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE minted_field_number IS 'Every field number Beeline has ever issued, one row per number, and the PRIMARY KEY is the uniqueness guarantee (ADR 0008 §5). Legacy numbers are not here: they are attributes on specimen, governed by nothing. A row whose specimen_id is NULL is a BURNED number — minted in a run that was then canceled — and is never reissued; gaps are harmless and reuse never is.';
COMMENT ON COLUMN minted_field_number.entity_id IS 'A draw from entity_id_seq, not the key: the tie-break that makes "a specimen''s latest number" deterministic when two mints share a second (ADR 0008 §6), as determination_of_record uses it.';
COMMENT ON COLUMN minted_field_number.specimen_id IS 'The specimen this number was minted for; NULL once the run that minted it was canceled, which burns the number (the specimen row stays, with its field_number cleared, for the next run to re-adopt). Not unique: a duplicate repair gives one specimen two rows, of which the latest is current.';

-- What went on paper. Six strings exactly as the label renders them, the
-- values they were rendered from, and where on which sheet — so the sheets
-- can be re-rendered from this table alone, byte-identical, with nothing
-- live read; so a later comparison against iNaturalist (beeline-1kb.17) has
-- the printed VALUES and not just their 3-decimal text; and so a wrong label
-- can be named by run and sheet (reference-implementation.md, requirement
-- 5). Keyed by (run, specimen) rather than by specimen, because a reprint is
-- a later run holding the same specimen under the same number, and the rows
-- across runs are that specimen's label history (ADR 0008 §10).
CREATE TABLE printed_label (
  print_run_id     INTEGER NOT NULL REFERENCES print_run(entity_id),
  specimen_id      INTEGER NOT NULL REFERENCES specimen(entity_id),
  sheet            INTEGER NOT NULL CHECK (sheet >= 1),
  cell             INTEGER NOT NULL CHECK (cell >= 0 AND cell < 250),
  location_text    TEXT NOT NULL,
  coordinates_text TEXT NOT NULL,
  date_text        TEXT NOT NULL,
  collector_text   TEXT NOT NULL,
  method_text      TEXT NOT NULL,
  number_text      TEXT NOT NULL,
  latitude         DOUBLE NOT NULL,
  longitude        DOUBLE NOT NULL,
  elevation_m      INTEGER,
  date_start       DATE NOT NULL,
  date_end         DATE NOT NULL,
  locality         TEXT,
  county           TEXT,
  state_province   TEXT,
  country          TEXT,
  warnings         TEXT,
  -- The reprint request this label answered, or NULL for a first print and for
  -- every label printed before requests named a recipient. A plain INTEGER,
  -- not a foreign key, for the reason author columns are plain here: nothing
  -- may ever make a request's row unwritable because a label points at it.
  reprint_request_id INTEGER,
  PRIMARY KEY (print_run_id, specimen_id),
  UNIQUE (print_run_id, sheet, cell)
);
COMMENT ON TABLE printed_label IS 'One label in one print run: the snapshot of what went on paper (CONTEXT.md, Label). The *_text columns are the six fields exactly as rendered; the columns after them are the sample values they were rendered from at freeze time, kept because a printed label is immutable fact and the sample is not. A specimen printed twice has two rows; the latest in an uncanceled run is the current intended label. A canceled run''s rows stay: they say what was prepared and never printed.';
COMMENT ON COLUMN printed_label.sheet IS '1-based page of the run''s PDF.';
COMMENT ON COLUMN printed_label.cell IS 'Position on the sheet, 0..249 row-major over 25 rows of 10. Cells are skipped between collectors (a blank label, so the sheet can be cut apart by collector), which is why a sheet can hold fewer than 250 labels.';
COMMENT ON COLUMN printed_label.location_text IS 'e.g. USA:OR:BentonCo Corvallis — country:state[:county] locality, the county abbreviated for BC regional districts (src/label-text.ts).';
COMMENT ON COLUMN printed_label.coordinates_text IS 'e.g. 44.565 -123.262 72m — three decimals, elevation when known.';
COMMENT ON COLUMN printed_label.date_text IS 'e.g. 14.VII2025-3.2 — day.RomanMonth[-day.RomanMonth]year-sample.specimen; a trap range prints both ends.';
COMMENT ON COLUMN printed_label.collector_text IS 'The collector line: labelName() for one collector, both joined with & for a pair (Andony, gh-17: paired trap collectors always both print).';
COMMENT ON COLUMN printed_label.method_text IS 'The word the method box prints (methodText, src/label-text.ts): the label word of the sample''s method (net, trap, nest or vacuum), or the kind of the sample where it has no method.';
COMMENT ON COLUMN printed_label.number_text IS 'The field number as printed, which is also what the DataMatrix encodes.';
COMMENT ON COLUMN printed_label.reprint_request_id IS 'The reprint_request this label answered, which says who it was meant for (printed_label_recipient, schema/155); NULL for a first print and for a reprint made before requests named a recipient, both of which go to the sample''s collector. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN printed_label.warnings IS 'What the proofer should look at, semicolon-separated: a missing county, a line the label had to shrink to fit (location over 38 characters, collector over 22, method over 5). Never a block — the run prints regardless — and NULL when there is nothing to say.';

-- A label to print again (beeline-1kb.5, gh-218): a staff member names a
-- specimen whose label was lost, damaged or printed with data since
-- corrected, and the next print run in its scope takes it alongside the new
-- labels — under the number it already carries, since a reprint never
-- renumbers (ADR 0008, decision 2, settled on gh-17 2026-10-21). Whether a
-- request has been answered is derived, never written: it is answered by a
-- label for the specimen in an uncanceled run prepared at or after it
-- (pending_reprint, schema/155), so cancelling that run puts the request
-- back without anything here changing. Withdrawal is the one UPDATE, and
-- both of its columns are plain, as on print_run, so it can never touch an
-- index. Nothing references this table.
CREATE TABLE reprint_request (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  specimen_id  INTEGER NOT NULL REFERENCES specimen(entity_id),
  requested_by INTEGER NOT NULL REFERENCES person(entity_id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason       TEXT CHECK (reason IN ('never_received', 'damaged', 'data_corrected')),
  note         TEXT,
  -- The person the reprinted label goes to, or NULL for the sample's primary
  -- collector. A plain INTEGER, not a foreign key, like withdrawn_by.
  send_to_person_id INTEGER,
  withdrawn_by INTEGER,
  withdrawn_at TIMESTAMPTZ,
  CHECK ((withdrawn_by IS NULL) = (withdrawn_at IS NULL)),
  CHECK (withdrawn_at IS NULL OR withdrawn_at >= requested_at)
);
COMMENT ON TABLE reprint_request IS 'A request to print a specimen''s label again under its existing field number (gh-218). Answered by the first uncanceled print run prepared at or after it that holds a label for the specimen; pending_reprint is the ones not yet answered. A reason is optional (Peter, 2026-10-30).';
COMMENT ON COLUMN reprint_request.reason IS 'Why, as one of the quick choices, or NULL: never_received (the label did not arrive), damaged (cut, marred or lost), data_corrected (the record was fixed after the label printed). The note can say more, or say it instead.';
COMMENT ON COLUMN reprint_request.send_to_person_id IS 'The person entity_id the reprinted label goes to, or NULL for the sample''s primary collector. The admin who marks the reprint chooses: the collector, themselves, or another person (a lead who asked a colleague to mark it). A person who is the sample''s primary collector is the collector all the same (printed_label_recipient). Not a foreign key.';
COMMENT ON COLUMN reprint_request.withdrawn_by IS 'Who took the request back before a run took it. A person entity_id, not a foreign key, so the withdrawing UPDATE touches no index.';

-- Print queues (beeline-h35m). Each person can have labels queued for them to
-- print themselves, in a run of their own, instead of waiting for the
-- program's run. A queueing is a row of its own that is never changed, as
-- sample_print_release_event is: a request's queue is its latest event, the
-- one with the highest entity_id (view reprint_queue_person, schema/155), and
-- a request with no event is in the program's run. Moving a request back is
-- a new event with no person; the request itself is untouched, so its
-- reason, note, who asked and when stay as they were. The ids are plain
-- INTEGERs, not foreign keys, so nothing here can block a later change to
-- the rows they name.
CREATE TABLE print_queue_event (
  entity_id          INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id          INTEGER,
  reprint_request_id INTEGER,
  sample_id          INTEGER,
  decided_by         INTEGER NOT NULL,
  decided_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  note               TEXT,
  CHECK ((reprint_request_id IS NULL) <> (sample_id IS NULL))
);
COMMENT ON TABLE print_queue_event IS 'One decision about whose print run prints a label: a reprint request, or a sample''s own labels, put in a person''s print queue or put back in the program''s run. Rows are only ever added, never changed (beeline-h35m). A request''s or a sample''s queue is its latest event, the one with the highest entity_id; one with no event is in the program''s run, so nothing needs backfilling. A sample stays in the queue only until a run makes its first labels (sample_queue_person). The request or sample itself is not changed by a move.';
COMMENT ON COLUMN print_queue_event.entity_id IS 'A draw from entity_id_seq, not an identity anyone refers to: the order the rows were written in, which makes a request''s latest event the one with the highest. decided_at is for people and is not compared.';
COMMENT ON COLUMN print_queue_event.person_id IS 'Whose print queue the label is now in, or NULL for back in the program''s run. A person entity_id, not a foreign key.';
COMMENT ON COLUMN print_queue_event.reprint_request_id IS 'The reprint request the decision is about. Exactly one of this and sample_id is set. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN print_queue_event.sample_id IS 'The sample whose own labels the decision is about: its first labels and its open additional-specimens requests, which the freeze takes per sample. Exactly one of this and reprint_request_id is set. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN print_queue_event.decided_by IS 'The person who made the move, who may be someone other than the queue''s person (an admin handing an abandoned queue back to the program). A person entity_id, not a foreign key.';
COMMENT ON COLUMN print_queue_event.decided_at IS 'When the decision was written, UTC.';
COMMENT ON COLUMN print_queue_event.note IS 'What the person said, or NULL when they said nothing.';

-- Additional specimens (beeline-3vs.10): someone who may enter trap samples
-- asks for labels for more specimens of a trap sample whose declared
-- specimens (1..specimen_count) all have labels, for bees found in the
-- bottle after it was counted. A request covers places count_seen + 1
-- through count_seen + quantity: the next print run labels the ones nothing
-- has numbered as the request's, whatever the declared count does after it
-- was asked, so a count that rises before the labels print takes the request
-- in only in that nothing is numbered past its last place (Peter,
-- 2026-12-03; the Fable review). The request never writes specimen_count,
-- which stays the count somebody declared. One row per request, at most one
-- open or printing per sample (src/additional-specimens.ts refuses another). Whether it has been answered is derived, as for
-- reprint_request: additional_specimen_label below records which specimens a
-- run made for it, and a canceled run puts it back with nothing written here.
-- Withdrawal is the one UPDATE, its columns plain INTEGER and TIMESTAMPTZ as
-- on print_run, so it touches no index on a row the labels below reference.
-- A change is a withdrawal and a new row in one transaction; replaces_id is a
-- plain INTEGER, not a foreign key, for the same reason.
CREATE TABLE additional_specimen_request (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  sample_id    INTEGER NOT NULL REFERENCES sample(entity_id),
  quantity     INTEGER NOT NULL CHECK (quantity >= 1),
  count_seen   INTEGER NOT NULL CHECK (count_seen >= 1),
  requested_by INTEGER NOT NULL REFERENCES person(entity_id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  note         TEXT,
  replaces_id  INTEGER,
  withdrawn_by INTEGER,
  withdrawn_at TIMESTAMPTZ,
  CHECK (count_seen + quantity <= 999999),
  CHECK ((withdrawn_by IS NULL) = (withdrawn_at IS NULL)),
  CHECK (withdrawn_at IS NULL OR withdrawn_at >= requested_at)
);
COMMENT ON TABLE additional_specimen_request IS 'A request for labels for additional specimens of a trap sample (CONTEXT.md, Additional specimens; beeline-3vs.10): bees found after the sample was counted, labelled in places count_seen + 1 through count_seen + quantity, whatever the declared count does after it was asked. Never changes sample.specimen_count. Its state (open, covered, printing, printed, withdrawn) is derived in additional_specimen_request_state.';
COMMENT ON COLUMN additional_specimen_request.quantity IS 'How many additional specimens need labels: 1 or more, with count_seen + quantity at most 999999, the most a specimen number can be.';
COMMENT ON COLUMN additional_specimen_request.count_seen IS 'The sample''s number of specimens when the request was made, as the page showed it: the larger of its declared specimen_count and the highest place a specimen made for an earlier request holds (sample_specimen_total). The request covers places count_seen + 1 through count_seen + quantity.';
COMMENT ON COLUMN additional_specimen_request.note IS 'Free text from whoever asked, shown with the request on the sample''s page and in the API''s sample; withheld, like a hold''s note, from a reader the sample''s location is withheld from. No print page reads it.';
COMMENT ON COLUMN additional_specimen_request.replaces_id IS 'The request this one changed, withdrawn in the same transaction, so the page can say "changed from 4 to 6". A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN additional_specimen_request.withdrawn_by IS 'Who took the request back before a run took it. A person entity_id, not a foreign key, so the withdrawing UPDATE touches no index.';

-- Which specimens a print run made for a request (beeline-3vs.10), written by
-- the freeze beside printed_label. A satellite table rather than a column on
-- printed_label, because the question is about the specimen, not one label:
-- a reprint of a label a request made is a later label in another run, and
-- the specimen is still one the request made (specimen_from_request,
-- schema/117). Rows of a canceled run stay, as its labels do.
CREATE TABLE additional_specimen_label (
  request_id   INTEGER NOT NULL REFERENCES additional_specimen_request(entity_id),
  print_run_id INTEGER NOT NULL REFERENCES print_run(entity_id),
  specimen_id  INTEGER NOT NULL REFERENCES specimen(entity_id),
  PRIMARY KEY (print_run_id, specimen_id)
);
COMMENT ON TABLE additional_specimen_label IS 'One label a print run made for an additional-specimens request: the run, the specimen and the request it answered. A request is answered while an uncanceled run holds such a row; a canceled run''s rows stay as history and answer nothing.';

-- What Beeline last copied into the old Beeline for each specimen it printed
-- (beeline-83b8.18, src/legacy-copy.ts). The old Beeline stays open at
-- old.melittologist.org for volunteer determinations through December 2026,
-- and its screens show only its own master list, so every specimen printed
-- here is copied there nightly. A specimen imported from the old system is
-- never copied: it is there already.
CREATE TABLE legacy_copy (
  specimen_id     INTEGER PRIMARY KEY REFERENCES specimen(entity_id),
  field_number    TEXT NOT NULL CHECK (field_number <> ''),
  content_sha256  TEXT NOT NULL CHECK (length(content_sha256) = 64),
  first_copied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_copied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (last_copied_at >= first_copied_at)
);
COMMENT ON TABLE legacy_copy IS 'A specimen printed by Beeline as last copied into the old Beeline''s master list, so volunteers can enter determinations for it there until the end of December 2026 (beeline-83b8.18, src/legacy-copy.ts). One row per specimen, written only once the old system has been read back and holds what was sent. The old record''s id is not a column because it is derived: beeline-specimen- followed by specimen_id, which is how beeline-c43w tells a record that started here from one the old system made.';
COMMENT ON COLUMN legacy_copy.field_number IS 'The field number the copy carried. Kept because a duplicate repair can give a printed specimen a second number, and the old record is then found by the number it still holds.';
COMMENT ON COLUMN legacy_copy.content_sha256 IS 'The SHA-256 of the row as sent, in the legacy column order; a night whose row hashes the same sends nothing.';
COMMENT ON COLUMN legacy_copy.first_copied_at IS 'When the old system first held this specimen.';
COMMENT ON COLUMN legacy_copy.last_copied_at IS 'When the copy was last brought up to date.';
