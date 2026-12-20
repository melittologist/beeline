-- Old Beeline's printed labels (beeline-pmze.3). Old Beeline saved each labels
-- task's output as a PDF; `pnpm old-labels:extract` reads the text off those
-- sheets (src/old-label-sheets.ts) and `pnpm old-labels:load` stores it here,
-- so that the specimen page can show every label an imported specimen got.
--
-- Three tables and a view. The sheets and their labels are facts, written once
-- and never changed. The link says which old record a label was printed for:
-- it is a judgement, so it is appended to and never edited, and a person's
-- answer outranks any rule's (old_label_link_current).
--
-- KEPT APART from printed_label, specimen_label and everything built on them:
-- those drive printed_sample (which locks a sample against iNaturalist),
-- pending_reprint and the legacy-format export's dateLabelPrint. A label old
-- Beeline printed must change none of that, so nothing here is read by them.
--
-- A sheet is keyed by the SHA-256 of its file, not by an entity id: the same
-- file found in the drive and on old Beeline's server loads once, and the hash
-- is what names it. A label is keyed by its sheet, page and cell.

CREATE TABLE old_label_sheet (
  sha256        TEXT PRIMARY KEY,
  file_name     TEXT NOT NULL,
  drive_file_id TEXT,
  made_at       TIMESTAMP NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('labels', 'regenerated', 'warnings', 'uploaded', 'pulled', 'unknown')),
  layout        TEXT NOT NULL CHECK (layout IN ('location_with_coordinates', 'six_fields')),
  source_file_id TEXT NOT NULL,
  loaded_at     TIMESTAMP NOT NULL DEFAULT current_timestamp,
  reference     TEXT
);
COMMENT ON TABLE old_label_sheet IS 'One sheet of labels old Beeline saved as a PDF when someone printed labels (beeline-pmze.3): one row for each distinct file, whichever of the drive or old Beeline''s server it was found in. Never changed after it is loaded. A sheet is a sheet made, not a print: a warnings sheet repeats part of the same run''s labels, and a regenerated sheet redraws labels already printed. Its labels are in old_printed_label.';
COMMENT ON COLUMN old_label_sheet.sha256 IS 'SHA-256 of the PDF file, as lower-case hex. A second copy of the same file is not loaded again.';
COMMENT ON COLUMN old_label_sheet.file_name IS 'The file''s name where it was found, such as labels_2026-3-30T12.42.44.pdf. Where a copy under another name was found too, this is the first one found.';
COMMENT ON COLUMN old_label_sheet.drive_file_id IS 'Where the PDF is stored in Google Drive (the Bee Line drive), or empty for a sheet found only on old Beeline''s server.';
COMMENT ON COLUMN old_label_sheet.made_at IS 'When old Beeline made the sheet, in UTC: the time in the label task''s tag (the tag is in the file name; the server''s clock was UTC even before the tag was written as UTC, as the Drive upload times of the sheets show), a sheet with no tag in any of its names is not loaded. Orders the sheet against labels Beeline printed itself.';
COMMENT ON COLUMN old_label_sheet.kind IS 'labels: a first print of records. regenerated: the task had ignoreDateLabelPrint, so it redrew records already printed. warnings: a sheet that repeats the labels of the same run that carry a warning; its labels are not loaded. uploaded: made from a file someone uploaded, whose records never entered old Beeline''s database; its labels are not loaded. pulled: made by a task that pulled observations from iNaturalist before printing; its numbers were often never kept, so its labels are stored and not linked until staff say whether they were pinned (GitHub #593). unknown: a copy in the drive that no task names, or a name old Beeline did not give (a renamed file); its labels are loaded but not linked, because it is not known what was printed.';
COMMENT ON COLUMN old_label_sheet.layout IS 'How the sheet drew a label. location_with_coordinates: sheets made before 2025-06-30, where the coordinates are part of the location text and coordinates_text is empty. six_fields: after that day, with the coordinates in a box of their own.';
COMMENT ON COLUMN old_label_sheet.source_file_id IS 'The Google Drive id of the stored CSV this sheet was loaded from (the extraction''s output, kept with pnpm received:store), so a row traces back to the file it came from.';
COMMENT ON COLUMN old_label_sheet.loaded_at IS 'When this row was loaded, in UTC.';
COMMENT ON COLUMN old_label_sheet.reference IS 'Who asked for the load, as other loads record it: an email message id or a link to an issue. Never a person''s name or address.';

CREATE TABLE old_printed_label (
  sheet_sha256     TEXT NOT NULL REFERENCES old_label_sheet(sha256),
  page             INTEGER NOT NULL CHECK (page >= 1),
  cell             INTEGER NOT NULL CHECK (cell >= 0 AND cell < 250),
  location_text    TEXT NOT NULL,
  coordinates_text TEXT NOT NULL,
  date_text        TEXT NOT NULL,
  collector_text   TEXT NOT NULL,
  method_text      TEXT NOT NULL,
  number_text      TEXT NOT NULL,
  PRIMARY KEY (sheet_sha256, page, cell)
);
COMMENT ON TABLE old_printed_label IS 'One label on a sheet old Beeline saved, as printed (beeline-pmze.3): the six texts read off the PDF, kept whether or not they match a record. Never changed after it is loaded. Only labels on labels, regenerated and unknown sheets are loaded; warnings and uploaded sheets keep their sheet row and no labels. It is not printed_label, which Beeline''s own print runs write, and nothing built on printed_label reads it.';
COMMENT ON COLUMN old_printed_label.sheet_sha256 IS 'The sheet the label is on (old_label_sheet.sha256).';
COMMENT ON COLUMN old_printed_label.page IS 'The sheet''s page, counted from 1.';
COMMENT ON COLUMN old_printed_label.cell IS 'Position on the page, row by row from the top left, 25 rows of 10: 0 to 249. A blank cell old Beeline left between two collectors holds a position and has no row, as in printed_label.cell.';
COMMENT ON COLUMN old_printed_label.location_text IS 'The location box as printed. On a sheet of the location_with_coordinates layout it holds the coordinates too.';
COMMENT ON COLUMN old_printed_label.coordinates_text IS 'The coordinates box as printed (latitude, longitude and elevation), empty on a sheet of the location_with_coordinates layout.';
COMMENT ON COLUMN old_printed_label.date_text IS 'The date line as printed: the day and month in Roman numerals and the year, then the sample and specimen ids, such as 25.III2025-1.2.';
COMMENT ON COLUMN old_printed_label.collector_text IS 'The collector line as printed: the first name''s initial and the last name.';
COMMENT ON COLUMN old_printed_label.method_text IS 'The collecting method as printed: net, trap or nest.';
COMMENT ON COLUMN old_printed_label.number_text IS 'The field number as printed. Old Beeline later gave some of these numbers to other bees, so the number alone does not say which record the label was printed for (old_printed_label_link).';

-- Append-only: a row is never updated or deleted. The row a label is read by is
-- the person's, if one was written, and otherwise the latest. The key includes
-- the time, so a second row for a label needs a later transaction; the rules
-- write at most one row for a label in a run.
CREATE TABLE old_printed_label_link (
  sheet_sha256  TEXT NOT NULL,
  page          INTEGER NOT NULL,
  cell          INTEGER NOT NULL,
  linked_at     TIMESTAMP NOT NULL DEFAULT current_timestamp,
  legacy_id     TEXT,
  matched_by    TEXT NOT NULL CHECK (matched_by = 'person' OR matched_by LIKE 'rule:%' OR matched_by LIKE 'printed-file:%'),
  inat_user_id  BIGINT,
  matched_value TEXT CHECK (matched_value IN ('raw', 'correction_base', 'correction_new', 'printed_file')),
  PRIMARY KEY (sheet_sha256, page, cell, linked_at),
  FOREIGN KEY (sheet_sha256, page, cell) REFERENCES old_printed_label (sheet_sha256, page, cell),
  CHECK ((matched_by = 'person') = (inat_user_id IS NOT NULL))
);
COMMENT ON TABLE old_printed_label_link IS 'Which old record a label was printed for (beeline-pmze.3). Append-only: a row is never updated or deleted, and old_label_link_current reads the winner, which is a person''s row whatever the order and otherwise the latest. A label with no row, or whose winning row has no legacy_id, is linked to no record. The link is to the old record, not the specimen, because the specimen ids are redrawn when a store is rebuilt and the old record''s _id is not; old_label_specimen reaches the specimen.';
COMMENT ON COLUMN old_printed_label_link.sheet_sha256 IS 'The label''s sheet, as in old_printed_label.';
COMMENT ON COLUMN old_printed_label_link.page IS 'The label''s page, as in old_printed_label.';
COMMENT ON COLUMN old_printed_label_link.cell IS 'The label''s cell, as in old_printed_label.';
COMMENT ON COLUMN old_printed_label_link.linked_at IS 'When the row was written, in UTC. Orders the rows of one label.';
COMMENT ON COLUMN old_printed_label_link.legacy_id IS 'The old record''s _id, as staged in legacy_occurrence. Empty on a person''s row, which then says this label belongs to no record, and on a rule''s row that withdraws the rule''s earlier link because the rule no longer finds one.';
COMMENT ON COLUMN old_printed_label_link.matched_by IS 'What decided it: rule:<name>:<version> for the linker (rule:date-collector:1 compares the date line and the collector line with the record), printed-file:<version> for a match through the occurrences_printed file saved with the sheet, or person.';
COMMENT ON COLUMN old_printed_label_link.inat_user_id IS 'For a person''s row, who wrote it: their iNaturalist user id, which a rebuilt store does not redraw as it does a person''s entity_id (the reseed carries a person''s rows). Not a foreign key, as the author columns of print_run are not, so nothing can make a row unwritable. Empty on a rule''s row.';
COMMENT ON COLUMN old_printed_label_link.matched_value IS 'Which value of the old record the label''s text matched: raw (the record as staged), correction_base or correction_new (the value a staff correction replaced, or the one it set), or printed_file. Empty on a person''s row.';

-- The pairs of files loaded, so that a pair whose sheets were all held already is not fetched and read again each time.
CREATE TABLE old_label_batch (
  labels_file_id TEXT PRIMARY KEY,
  sheets_file_id TEXT,
  extraction_id  TEXT NOT NULL,
  sheets_in_file INTEGER NOT NULL,
  sheets_loaded  INTEGER NOT NULL,
  loaded_at      TIMESTAMP NOT NULL DEFAULT current_timestamp,
  reference      TEXT
);
COMMENT ON TABLE old_label_batch IS 'One row for each extraction loaded (beeline-pmze.3): the pair of files the old-label-sheets job or old-labels:load read. A pair with a row here is not fetched or read again, even if every sheet in it was already held and nothing was added. Never changed after it is written.';
COMMENT ON COLUMN old_label_batch.labels_file_id IS 'The Drive id of the stored labels CSV, as old_label_sheet.source_file_id holds it; of the sheets CSV for a batch with no labels at all, since a labels file with no rows has nothing to tell it from another''s.';
COMMENT ON COLUMN old_label_batch.sheets_file_id IS 'The Drive id of the stored sheets CSV, empty where the load was given files by path.';
COMMENT ON COLUMN old_label_batch.extraction_id IS 'The id the extractor wrote into both files; a load refuses two files whose ids differ.';
COMMENT ON COLUMN old_label_batch.sheets_in_file IS 'How many sheets the extraction held.';
COMMENT ON COLUMN old_label_batch.sheets_loaded IS 'How many of them were new to the store and loaded.';
COMMENT ON COLUMN old_label_batch.loaded_at IS 'When the pair was loaded, in UTC.';
COMMENT ON COLUMN old_label_batch.reference IS 'Who asked for the load, as old_label_sheet.reference.';

-- The row each label is read by: a person's if there is one, and otherwise the latest.
CREATE VIEW old_label_link_current AS
SELECT sheet_sha256, page, cell, legacy_id, matched_by, inat_user_id, matched_value, linked_at
FROM (
  SELECT l.*, row_number() OVER (
    PARTITION BY sheet_sha256, page, cell
    ORDER BY CASE WHEN matched_by = 'person' THEN 0 ELSE 1 END, linked_at DESC
  ) AS rank_in_label
  FROM old_printed_label_link l
) ranked
WHERE rank_in_label = 1;
COMMENT ON VIEW old_label_link_current IS 'One row for each label that has a link row: the row it is read by. A person''s row wins over any rule''s whatever the order they were written in (the latest of the person''s rows, if several), and among a rule''s rows the latest wins. A row with no legacy_id is a person''s answer that the label belongs to no record, or a rule''s withdrawal of its earlier link. old_label_specimen reaches the specimen from it.';
