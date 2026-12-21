-- The entries of sample_change that disagree with their act in change (ADR 0009, step 3, beeline-bwhx).
--
-- Each entry still carries its act's instant, author, person, source, reason and job run, because the readers and the
-- journal expect them there, so the same fact is held twice until the entries are folded into entity_change. This view
-- holds the two in agreement: it lists an entry whose act has no row in change, and an entry that states a value that
-- differs from its act's. An entry is compared only where it states a value: a marker row in an authored act has no
-- author and is no fault. A change row with no entry is not listed, since a later kind of act has none.
--
-- Tests keep it empty after ordinary passes, and the app counts its rows when it starts and reports any.

CREATE VIEW change_fault AS
SELECT e.change_id, e.seq, 'no_change_row' AS fault, CAST(NULL AS TEXT) AS differs
FROM sample_change e
WHERE NOT EXISTS (SELECT 1 FROM change c WHERE c.entity_id = e.change_id)
UNION ALL
SELECT e.change_id, e.seq, 'entry_differs' AS fault,
       concat_ws(', ',
         CASE WHEN e.changed_at IS DISTINCT FROM c.changed_at THEN 'changed_at' END,
         CASE WHEN nullif(e.source, '') IS NOT NULL AND e.source IS DISTINCT FROM c.source THEN 'source' END,
         CASE WHEN nullif(e.author, '') IS NOT NULL AND e.author IS DISTINCT FROM c.author THEN 'author' END,
         CASE WHEN e.author_person_id IS NOT NULL AND e.author_person_id IS DISTINCT FROM c.author_person_id THEN 'author_person_id' END,
         CASE WHEN nullif(e.reason, '') IS NOT NULL AND e.reason IS DISTINCT FROM c.reason THEN 'reason' END,
         CASE WHEN e.job_run_id IS NOT NULL AND e.job_run_id IS DISTINCT FROM c.job_run_id THEN 'job_run_id' END) AS differs
FROM sample_change e
JOIN change c ON c.entity_id = e.change_id
WHERE e.changed_at IS DISTINCT FROM c.changed_at
   OR (nullif(e.source, '') IS NOT NULL AND e.source IS DISTINCT FROM c.source)
   OR (nullif(e.author, '') IS NOT NULL AND e.author IS DISTINCT FROM c.author)
   OR (e.author_person_id IS NOT NULL AND e.author_person_id IS DISTINCT FROM c.author_person_id)
   OR (nullif(e.reason, '') IS NOT NULL AND e.reason IS DISTINCT FROM c.reason)
   OR (e.job_run_id IS NOT NULL AND e.job_run_id IS DISTINCT FROM c.job_run_id);
COMMENT ON VIEW change_fault IS 'The entries of sample_change that disagree with their act: fault no_change_row, an entry whose change_id has no row in change; or fault entry_differs, an entry that states an instant, source, author, person, reason or job run that differs from its act''s, with the names of the columns that differ in differs. An entry is compared only where it states a value (null or empty is no fault). A change row with no entry is not listed. Should be empty: the app reports a row of it when it starts, and the job record-missing-changes writes the rows of no_change_row faults.';
