-- Staff and program leads deciding who may enter trap samples (beeline-3vs.1; Peter, 2026-12-29).
--
-- One row for each decision, as person_mailing_event (schema/014) has, and named a change because an event is now a
-- calendar event (ADR 0007, addendum of 2026-11-19). A later decision replaces an earlier one without erasing it, and
-- the latest row for each person is the answer. A person with no row has had nothing decided about them, and may enter
-- trap samples if they have collected one. Who may, with all of that worked out, is trap_sampling_standing
-- (schema/186).
CREATE TABLE person_trap_sampling_change (
  entity_id  INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  granted    BOOLEAN NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT current_timestamp
);
COMMENT ON TABLE person_trap_sampling_change IS 'Each time staff or a program lead let a person enter trap samples (granted true) or stopped them (false). Append-only: nothing is updated or deleted, and the latest row for each person decides. Staff and leads have the same power over each other''s decisions, so a row does not say which of the two made it.';
COMMENT ON COLUMN person_trap_sampling_change.entity_id IS 'Drawn from the one sequence, so a later decision has a higher id: the order decisions are read in, since two made in one transaction share a decided_at.';
COMMENT ON COLUMN person_trap_sampling_change.person_id IS 'The person the decision is about.';
COMMENT ON COLUMN person_trap_sampling_change.granted IS 'true: they may enter trap samples. false: they may not, even if they have collected trap samples before.';
COMMENT ON COLUMN person_trap_sampling_change.decided_by IS 'The iNaturalist login of the member of staff or the program lead who decided.';
COMMENT ON COLUMN person_trap_sampling_change.decided_at IS 'When, in UTC.';
