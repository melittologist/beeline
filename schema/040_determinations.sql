CREATE TABLE determination (
  entity_id       INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  specimen_id     INTEGER NOT NULL REFERENCES specimen(entity_id),
  animal_id       INTEGER NOT NULL REFERENCES animal(entity_id),
  qualifier       TEXT CHECK (qualifier IN ('cf.', 'aff.', 'nr.')),
  verbatim_identification TEXT,
  sex             TEXT CHECK (sex IN ('female', 'male', 'gynandromorph')),
  caste           TEXT CHECK (caste IN ('gyne', 'worker', 'drone')),
  determiner_id   INTEGER REFERENCES person(entity_id),
  determiner_name TEXT,
  is_expert       BOOLEAN NOT NULL,
  channel         TEXT NOT NULL CHECK (channel IN ('in_app', 'ecdysis_import', 'legacy_import', 'worksheet_import')),
  determined_on   DATE,
  determined_on_precision TEXT CHECK (determined_on_precision IN ('month', 'year')),
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes           TEXT,
  CHECK (nullif(trim(verbatim_identification), '') IS NOT NULL
         OR (channel = 'legacy_import' AND verbatim_identification IS NULL)),
  -- A drone is a male and a gyne or worker is a female; the draft table
  -- holds the same rule (schema/045). NULL on either side passes, since a
  -- source may state one and not the other.
  CHECK (caste IS NULL OR (caste = 'drone') = (sex = 'male'))
);
COMMENT ON TABLE determination IS 'A person asserting a taxon (and sex/caste) for a specimen. Append-only events: a correction is a newer event, never an edit. There are two exceptions. 463 determinations were deleted on 2026-12-01 because each was the same Ecdysis identification recorded twice; determination_merged keeps the rows deleted (beeline-f4qy). And migration 0137 set determiner_name to NULL on the Ecdysis events whose determiner was ''Nomenclatural Adjustment'' (Symbiota''s taxonomy update renaming the record, which no person identified), the events ecdysis_identification.nomenclatural_adjustment marks; a worksheet''s or the legacy import''s determiner of that name was left alone (beeline-uhx1). The volunteer draft/commit boundary lives in the app — only deliberate assertions become rows.';
COMMENT ON COLUMN determination.is_expert IS 'What the source or channel said: true for an Ecdysis identification, an expert''s own sheet, the old Beeline''s expert field and a staff upload by a determiner staff had marked, false for a volunteer''s own entry. It is not whether the determiner is competent in the name: that is determination_judged.counts_as_expert, judged from staff''s marks (schema/109, beeline-jwjf). Only the loaders'' own checks and the comparison with the old Beeline''s export read this column; every other reader reads the view.';
COMMENT ON COLUMN determination.sex IS 'female or male (Darwin Core sex), or gynandromorph for the specimen that is both, which three expert determinations in the old system record (Peter, 2026-10-31); lower case, or NULL where the source said none. One vocabulary for every channel since 2026-10-31 (beeline-ni5m.5): the loaders map what a source wrote onto it and drop what does not fit, and legacy promotion''s survey (legacy_sex_caste_survey, ingest/) says what was dropped.';
COMMENT ON COLUMN determination.caste IS 'gyne, worker or drone, or NULL: the caste of a social bee, in the vocabulary the museum databases use — Ecdysis holds it in dwc:reproductiveCondition, which Caleb Lankford calls reproductive condition, with these words (beeline-ni5m.5, Peter 2026-10-31: screens say Caste and gyne). Darwin Core has had dwc:caste since 2023. A gyne or worker is female and a drone male (CHECK). Only taxa animal_castes says have castes carry one from in-app entry; an import keeps what the source said.';
COMMENT ON COLUMN determination.qualifier IS 'Open nomenclature: how sure the determiner was. cf. — resembles this species, needs confirming; aff. — close to it but probably something else; nr. — near it. All three modify a species-rank assertion and none of them is expressible as a coarser one: dropping to genus throws away the resemblance the determiner actually observed. sp./spp. are deliberately absent, being what a genus-rank determination already means (beeline-tgu).';
COMMENT ON COLUMN determination.verbatim_identification IS 'The name as the determiner wrote it, kept beside the node it resolved to — and required — never blank — on every channel but legacy_import, because not every name will resolve to a name in Ecdysis''s thesaurus, which the tree is matched against, and this is then the only record of what was said (beeline-45v). Legacy import may omit it, never blank it: most of its determinations arrive as parted columns with no whole name to keep, and promotion invents none — with one exception, where a curated decision (a spelling alias, an adopted Ecdysis name) moves a determination to a node other than the one its own columns spell. The spelling the source used is recorded here then, because nothing else would say what was written (beeline-bph). Ecdysis import (phase 7) brings names from a system that records both.';
COMMENT ON COLUMN determination.determiner_name IS 'Imports name people we may not resolve to a person row.';
COMMENT ON COLUMN determination.determined_on IS 'When the determination was made, if known. Read with determined_on_precision: a source that knows only the year says so there rather than by leaving this empty.';
COMMENT ON COLUMN determination.determined_on_precision IS 'How much of determined_on the source actually stated. NULL ⇒ the day; ''month'' ⇒ the month, the day being its first; ''year'' ⇒ the year, the date being January 1st. Ecdysis holds a bare year on a third of its determinations and "s.d." on the rest (beeline-9ut), and a year written as a date without this beside it would read as a confident January (CONTEXT.md, a value that is not there).';
COMMENT ON COLUMN determination.recorded_at IS 'When it crossed into Beeline — with one exception: an identification Ecdysis had already superseded is recorded at the moment Ecdysis entered it (beeline-9ut), so imported history lands in the past where it belongs and can never be the record. Drives determination-of-record ordering and, later, notifications; ecdysis_identification.loaded_at says when any import crossed.';

-- Which Ecdysis identification each imported determination came from
-- (beeline-9ut). Symbiota gives every identification in its history a
-- recordID (a UUID), and its Darwin Core archive carries the whole history:
-- one row per identification with the moment it was entered, and one of
-- them flagged current. The loader (src/load-ecdysis.ts) keys on that id,
-- so loading an export twice, or a later export of the same collection,
-- records only what is new. A flat occurrence export carries only the
-- current identification and no id for it, so the loader derives one from
-- the occurrence's recordID and the identification's own fields.
CREATE TABLE ecdysis_identification (
  record_id        TEXT PRIMARY KEY,
  determination_id INTEGER NOT NULL REFERENCES determination(entity_id),
  occurrence_id    TEXT,
  entered_at       TIMESTAMP,
  loaded_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A deployed store has no CHECK on source: DuckDB cannot add one to an
  -- existing table (migrations/0137), so the loader is what keeps it.
  source           TEXT CHECK (source IN ('history', 'occurrence')),
  nomenclatural_adjustment BOOLEAN DEFAULT false,
  occurrence_modified TIMESTAMP,
  date_identified  TEXT,
  -- No REFERENCES: DuckDB cannot add a foreign key to an existing table, so a deployed store has none (migration 0151).
  renames_determination_id INTEGER
);
COMMENT ON TABLE ecdysis_identification IS 'Provenance and idempotence for determinations imported from Ecdysis: the Symbiota identification recordID each one came from. A row here means that identification is already recorded, whatever export it next arrives in. A determination may have several rows: a determination that absorbed a duplicate carries the duplicate''s recordID too, as determination_merged records (beeline-f4qy).';
COMMENT ON COLUMN ecdysis_identification.occurrence_id IS 'The Symbiota occurrence recordID the identification hangs off — dwc:occurrenceID as Ecdysis publishes it.';
COMMENT ON COLUMN ecdysis_identification.entered_at IS 'When the identification was entered in Ecdysis (its initialTimeStamp, exported as modified). What orders the history within one load; recorded_at on the determination stays the moment it crossed into Beeline.';
COMMENT ON COLUMN ecdysis_identification.source IS 'Which rule recorded the event. history: a row of the identification history, recorded as a past identification at the moment Ecdysis entered it. occurrence: the name Ecdysis shows on the record, recorded at load time because it differed from the newest event Beeline held for the specimen (beeline-uhx1); when a history row states the same name, determiner, date and qualifier as the record, the event carries that row''s recordID and entry time. The migration filled earlier rows from their keys: occ: keys are occurrence, the rest history.';
COMMENT ON COLUMN ecdysis_identification.occurrence_modified IS 'For an event recorded from the record (source occurrence): the occurrence''s modified stamp in the export that carried it, converted from the Pacific wall time Ecdysis writes to a UTC instant, which is when the record was last changed in Ecdysis, not when the identification was entered. It is what stops an export older than one already loaded from putting back names a newer one revised; entered_at stays empty unless a history row states the same identification (beeline-uhx1).';
COMMENT ON COLUMN ecdysis_identification.date_identified IS 'The identification''s dateIdentified as Ecdysis wrote it, trimmed, empty where Ecdysis wrote none; NULL on rows loaded before it was kept. determined_on keeps only what parses (a year, a month, a day), so ''s.d.'' and ''May 2025'' both leave it empty: the loader compares the record with the newest event by this text where the event has it, so such a change is seen (beeline-uhx1).';
COMMENT ON COLUMN ecdysis_identification.renames_determination_id IS 'For a nomenclatural adjustment with an occurrence_id: the determination whose name Symbiota renamed, the nearest earlier determination of the same specimen that came from an identification of the same occurrence and is not itself an adjustment (beeline-jwjf). Written by the Ecdysis loader once an adjustment is recorded, and by migration 0151 for those recorded before. NULL where there is none, or where the occurrence_id is missing: a missing id never matches another missing id. determination_judged counts an adjustment as an expert''s exactly when this determination counts.';
COMMENT ON COLUMN ecdysis_identification.nomenclatural_adjustment IS 'True where Ecdysis''s identifiedBy is ''Nomenclatural Adjustment'': Symbiota''s taxonomy update renamed the record, and no person identified it. The event names no determiner (determiner_id and determiner_name are NULL), so this column is what tells it from an identification whose determiner is blank or ''unknown''. expert_identification keeps the event and marks it; Your bees and the front page leave it out (beeline-uhx1).';

-- Determinations Beeline deleted because they were the same Ecdysis
-- identification recorded twice (beeline-f4qy). Before the loader linked an
-- archive's history row to the occurrence's own copy of the same identification
-- (PR #476), a load could record both, as two determinations on one specimen.
-- (Counted on the nightly copy of 2026-12-01, production held 520 such pairs.)
-- The loader (src/load-ecdysis.ts) finds a pair by the bug's signature, keeps the
-- occurrence's copy, moves the history row's recordID onto it, and deletes the
-- other determination after the load's transaction committed, because DuckDB will not delete a row in the transaction
-- that removed the rows referencing it. This table holds every column of the
-- deleted row, so nothing it said is lost. It has no foreign keys: the row it
-- describes is gone.
CREATE TABLE determination_merged (
  removed_id              INTEGER PRIMARY KEY,
  kept_id                 INTEGER NOT NULL,
  record_id               TEXT NOT NULL,
  specimen_id             INTEGER NOT NULL,
  animal_id               INTEGER NOT NULL,
  qualifier               TEXT CHECK (qualifier IN ('cf.', 'aff.', 'nr.')),
  verbatim_identification TEXT,
  sex                     TEXT CHECK (sex IN ('female', 'male', 'gynandromorph')),
  caste                   TEXT CHECK (caste IN ('gyne', 'worker', 'drone')),
  determiner_id           INTEGER,
  determiner_name         TEXT,
  is_expert               BOOLEAN NOT NULL,
  channel                 TEXT NOT NULL CHECK (channel IN ('in_app', 'ecdysis_import', 'legacy_import', 'worksheet_import')),
  determined_on           DATE,
  determined_on_precision TEXT CHECK (determined_on_precision IN ('month', 'year')),
  recorded_at             TIMESTAMPTZ NOT NULL,
  notes                   TEXT,
  merged_at               TIMESTAMPTZ NOT NULL
);
COMMENT ON TABLE determination_merged IS 'A determination Beeline deleted because it was the same Ecdysis identification as another determination on the specimen, recorded twice (beeline-f4qy). The row of the deleted determination is kept here in full, beside the determination that stays and the Ecdysis recordID that moved onto it. The Ecdysis loader''s one-off repair of 2026-12-01 (beeline-f4qy, PR #477) wrote this table and nothing writes it now; the repair was removed once later nightly loads found nothing left to merge. The columns from specimen_id to notes are the deleted row''s, with the meaning they have in determination.';
COMMENT ON COLUMN determination_merged.removed_id IS 'The entity id the deleted determination had. Not a foreign key, since the row is gone or about to be.';
COMMENT ON COLUMN determination_merged.kept_id IS 'The determination that stays, which the removed one''s Ecdysis recordID now points at.';
COMMENT ON COLUMN determination_merged.record_id IS 'The Ecdysis identification recordID (ecdysis_identification.record_id) that pointed at the removed determination and now points at the kept one.';
COMMENT ON COLUMN determination_merged.merged_at IS 'When the one-off repair of 2026-12-01 found the pair and moved the recordID.';

-- The museum's catalog number for a specimen, as the museum's own system
-- reports it. A catalog number is the collection's, never Beeline's: Lincoln
-- Best assigns Oregon's by hand, and Washington's and British Columbia's are
-- read from Ecdysis (Andony, gh-98, 2026-10-21). So Beeline records what
-- Ecdysis says rather than deriving WSDA_ from the field number, and the
-- exports leave dwc:catalogNumber empty where nothing has said. The Ecdysis
-- loader (src/load-ecdysis.ts) writes a row for every occurrence it matches
-- to exactly one specimen, and a later load overwrites it, recognising the
-- occurrence by occurrence_id so that a number the museum changes is
-- followed; an occurrence missing from a later export leaves the row as it
-- was, since a flat export need not be the whole collection.
CREATE TABLE specimen_catalog_number (
  specimen_id    INTEGER PRIMARY KEY REFERENCES specimen(entity_id),
  catalog_number TEXT NOT NULL,
  occurrence_id  TEXT,
  loaded_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE specimen_catalog_number IS 'The museum''s catalog number for a specimen (dwc:catalogNumber), as read from Ecdysis: WSDA_2303966 for Washington. Never derived from the field number, which is Beeline''s own number and goes out as dwc:fieldNumber (gh-98).';
COMMENT ON COLUMN specimen_catalog_number.occurrence_id IS 'The Symbiota occurrence recordID the number was read from.';
COMMENT ON COLUMN specimen_catalog_number.loaded_at IS 'When a load last wrote it.';

-- Which worksheet row each imported volunteer determination came from
-- (beeline-pbk). Until Beeline, a volunteer determined their specimens in a
-- copy of a Google Sheet (OBA Number, Sex/Caste, Family, Genus, Species) kept
-- in a shared Drive folder, and the loader (src/load-worksheets.ts) reads an
-- export of that folder. A sheet is a working document, edited and copied
-- under new names, so only a determiner's newest file says what they think
-- of a specimen: the file's modification time is what a later load compares,
-- and the row is kept so a held or doubted entry can be found again.
CREATE TABLE worksheet_determination (
  determination_id INTEGER PRIMARY KEY REFERENCES determination(entity_id),
  file_id          TEXT NOT NULL,
  file_name        TEXT NOT NULL,
  file_modified_at TIMESTAMPTZ NOT NULL,
  sheet            TEXT NOT NULL,
  row_number       INTEGER NOT NULL,
  loaded_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE worksheet_determination IS 'Provenance for determinations imported from a sheet: the Drive file, tab and row each one came from, and when that file was last changed. Two loaders write it: the volunteer worksheets (src/load-worksheets.ts), where a later load records a determiner''s entry for a specimen only from a file changed after the one already recorded, and an expert''s own sheet of determinations (src/load-determination-sheet.ts, is_expert true), where the file is one somebody sent and file_modified_at is when they sent it.';
COMMENT ON COLUMN worksheet_determination.file_id IS 'The Google Drive file id — stable across renames, unlike file_name.';
COMMENT ON COLUMN worksheet_determination.file_name IS 'The file''s title when it was loaded, for a person looking for it in Drive.';
COMMENT ON COLUMN worksheet_determination.file_modified_at IS 'Drive''s modifiedTime for the version loaded: an upper bound on when the entry was made, and what orders one determiner''s copies.';
COMMENT ON COLUMN worksheet_determination.row_number IS 'The spreadsheet row, 1-based as the sheet numbers it.';

-- Old-Beeline records that legacy promotion set aside as a second print of a
-- specimen it holds (the duplicate_specimen finding, ingest/promote-legacy.sql),
-- tied back to that specimen by a one-time repair (beeline-iuva). Promotion
-- kept one record of each pair, often the one nobody had identified, so the
-- repair carried the set-aside record's determinations to the specimen and
-- recorded the record here, so that the nightly import of volunteers'
-- determinations from the old Beeline (src/legacy-volunteer-import.ts)
-- follows it too. legacy_specimen_number cannot hold it: that table is one
-- record per specimen, and the legacy-format export makes a row of each.
CREATE TABLE legacy_duplicate_record (
  _id         TEXT PRIMARY KEY,
  specimen_id INTEGER NOT NULL REFERENCES specimen(entity_id),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE legacy_duplicate_record IS 'An old-Beeline record of a specimen Beeline holds that promotion did not take, tied to that specimen (beeline-iuva): a second print promotion set aside, or a record it refused for a missing detail that is a second entry of the specimen. Its determinations were carried to the specimen, and the nightly import of volunteers'' determinations from the old Beeline reads it as one of the specimen''s records.';
COMMENT ON COLUMN legacy_duplicate_record._id IS 'The old record''s id, as in legacy_occurrence.';
COMMENT ON COLUMN legacy_duplicate_record.recorded_at IS 'When the repair tied it to the specimen.';
