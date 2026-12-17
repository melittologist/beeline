-- Filling the announcements group (beeline-w8ab.9). The weekly communique goes
-- to a Google Group, announcements@melittologist.org. Staff moved the people
-- on the old Mailman list into it once; from then on the nightly
-- ideal-logic-registrants job adds each NEW registration that belongs
-- (src/announcements.ts). "New" is decided against a baseline taken once, and
-- nobody is ever added twice. Neither table holds an email address: each holds
-- a keyed fingerprint of one (src/email-fingerprint.ts), like
-- ideal_logic_email_fingerprint (schema/014).

CREATE TABLE announcement_baseline (
  ideal_logic_id TEXT PRIMARY KEY,
  fingerprint    TEXT NOT NULL
);
CREATE INDEX announcement_baseline_fp ON announcement_baseline (fingerprint);
COMMENT ON TABLE announcement_baseline IS 'Every registration Ideal Logic returned on the night the announcements step first ran, with a keyed fingerprint of its email address: the registrations that existed at cutover, whose people come from the old Mailman list and are never added by Beeline. Filled once, from the whole fetch and not only the registrations ideal_logic_registrant keeps, by the first night the step runs in any mode but off; never changed after. A registration is new when neither its id nor its fingerprint is here. Holds no name and no email address. Misses a registration the fetch dropped for lacking a name or an email address (parseRegistrant), so one that later gains them is not in the baseline and counts as new.';
COMMENT ON COLUMN announcement_baseline.ideal_logic_id IS 'Ideal Logic''s id for the registration, as in ideal_logic_registrant. Not a foreign key: a registration with no row there is still recorded.';
COMMENT ON COLUMN announcement_baseline.fingerprint IS 'HMAC-SHA256, as hex, of the registration''s email address trimmed and lower-cased, under the secret REGISTRATION_EMAIL_KEY, as in ideal_logic_email_fingerprint. Not unique: two registrations may share an address. A new registration at an address that is here is skipped, since that person was already on the old list.';

CREATE TABLE announcement_addition (
  ideal_logic_id TEXT PRIMARY KEY,
  fingerprint    TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('added', 'refused')),
  decided_at     TIMESTAMP NOT NULL DEFAULT current_timestamp
);
CREATE INDEX announcement_addition_fp ON announcement_addition (fingerprint);
COMMENT ON TABLE announcement_addition IS 'Every registration the announcements step has acted on, so that nobody is sent to Google twice, even if they later leave the group. Keyed by registration id, so changing REGISTRATION_EMAIL_KEY re-adds nobody; it only loses the skip for a second registration at the same address until rows made under the new key exist. Rows are kept for registrations that have since left Ideal Logic, on purpose: a person who left the group by choice must not be added again. The row is written before the request to Google and deleted again only where Google definitely did not add the person (a refusal, a rate limit, a failure before the request was sent); where the outcome is unknown (a 5xx, a network error or a timeout on the request) the row stays. So a crash between Google accepting and the end of the run leaves a person recorded who may not have been added: missed, never added twice, and staff add by hand a person who is recorded but not in the group. Holds no name and no email address.';
COMMENT ON COLUMN announcement_addition.ideal_logic_id IS 'Ideal Logic''s id for the registration, as in ideal_logic_registrant. Not a foreign key: the registration may since have left Ideal Logic.';
COMMENT ON COLUMN announcement_addition.fingerprint IS 'The keyed fingerprint of the registration''s email address, as in announcement_baseline. A new registration whose fingerprint is here belongs to a person already dealt with, and is skipped.';
COMMENT ON COLUMN announcement_addition.outcome IS 'added: Google made the address a member, or reported it already was one (for instance staff had added it by hand). refused: Google rejected the address as not valid for a group member; it is not tried again.';
COMMENT ON COLUMN announcement_addition.decided_at IS 'When the outcome was recorded, in UTC.';
