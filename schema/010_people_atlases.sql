-- Scope: this schema covers what MongoDB ingestion (roadmap phase 2) needs.
-- Entities sketched but not yet needed — email/mailing addresses, iNat sync
-- history, corrections, waivers, print runs, minted catalog numbers — stay in
-- docs/schema-sketch.md and get (re)reviewed when their phase arrives.

-- One global id sequence shared by every table: an id names exactly one entity
-- across the whole model (Datomic-style), so polymorphic references are never
-- ambiguous. See ADR 0001.
CREATE SEQUENCE entity_id_seq;

CREATE TABLE person (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  display_name TEXT NOT NULL,
  given_name   TEXT,
  family_name  TEXT,
  label_name   TEXT
);
COMMENT ON TABLE person IS 'An identity to hang facts on — deliberately anemic. Every concern lives in its own satellite table with its own privacy and lifecycle; joining one in is a deliberate act. Name parts sit here because they answer "how to refer to this person"; a pronouns column sat here too until 2026-08-27, when it was removed as sensitive and unnecessary — anyone who wants to state theirs can say so in prose (beeline-6bw).';
COMMENT ON COLUMN person.display_name IS 'The full form, as this person is named on screen and in exports (Darwin Core recordedBy).';
COMMENT ON COLUMN person.given_name IS 'Given name(s), kept apart from the family name because a label prints the initial: P. Abrahamsen. Null where a name could not be parted (mononym, unparsed import) — the label form then falls back to display_name.';
COMMENT ON COLUMN person.family_name IS 'The whole family name, particles included (Van Otterloo, Vanden Heuvel, Benitez Alvarez): it is what survives abbreviation, so it is never re-split at print time.';
COMMENT ON COLUMN person.label_name IS 'What a label prints when derivation is wrong or unwanted — an override, so the derived form stays the default (see src/person-name.ts). Null ⇒ derived.';

CREATE TABLE inat_account (
  person_id    INTEGER PRIMARY KEY REFERENCES person(entity_id),
  inat_user_id BIGINT NOT NULL UNIQUE,
  login        TEXT NOT NULL
);
COMMENT ON TABLE inat_account IS 'A person exists before (or without) an iNaturalist account.';
COMMENT ON COLUMN inat_account.inat_user_id IS 'The stable key; logins change.';
COMMENT ON COLUMN inat_account.login IS 'Cached for display and matching, refreshed on sync.';

CREATE TABLE person_orcid (
  person_id INTEGER PRIMARY KEY REFERENCES person(entity_id),
  orcid     TEXT NOT NULL UNIQUE
);
COMMENT ON TABLE person_orcid IS 'An ORCID iD staff recorded for this person, from one the person gave or confirmed: set on /people/:id through the person overlay (field orcid) and replayed onto every rebuild. Never guessed. The one an archive writes is person_orcid_of_record, where the person''s own iNaturalist profile wins (inat_user_orcid).';
COMMENT ON COLUMN person_orcid.orcid IS 'The bare iD, 0000-0002-1825-0097, checksum verified; an export writes it as https://orcid.org/<iD>.';

-- What iNaturalist says about an account's ORCID (beeline-yaaj). iNaturalist
-- holds one only as a connected account: the person signs in to ORCID from
-- iNaturalist's settings, so the iD is their own statement, proved, and
-- "recorded as confirmed" in exactly the sense person_orcid asks. Keyed by
-- the iNat user id rather than by person, like everything else iNaturalist
-- owns: the fetch knows accounts, a rebind moves the account and its iD
-- with it, and a rebuild that redraws every entity_id leaves this alone.
CREATE TABLE inat_user_orcid (
  inat_user_id BIGINT PRIMARY KEY,
  orcid        TEXT NOT NULL,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE inat_user_orcid IS 'The ORCID iD an iNaturalist account has connected, as iNaturalist''s API reports it (user.orcid). Written when the account signs in to Beeline (src/app/auth.tsx), and for every bound account by pnpm inat:fetch-orcids; an account that has none has no row. Fetched, not derived, so db:reseed carries it.';
COMMENT ON COLUMN inat_user_orcid.inat_user_id IS 'The account. Not a foreign key: an account keeps its iD while it is bound to nobody.';
COMMENT ON COLUMN inat_user_orcid.orcid IS 'The bare iD, as person_orcid.orcid; iNaturalist reports it as a URL.';
COMMENT ON COLUMN inat_user_orcid.fetched_at IS 'When iNaturalist last reported it.';

-- Programs (beeline-7c1; atlas folded in 2026-10-31, beeline-ni5m.2). A
-- program is a body people take part in that governs what they collect
-- through it (CONTEXT.md): each atlas, Master Melittology itself, and the
-- BLM surveys. An atlas is a program that atlas_region assigns states or
-- provinces to, which is how a sample is filed under it by where it fell.
-- That is a fact about atlas_region and not a kind of program: nothing in
-- the store names "the atlases" (Peter, 2026-10-31), because a program can
-- own places without being one — the refuge program (beeline-8zlh) will own
-- its refuges, which are areas (schema/038) inside the atlases. So every
-- atlas-shaped fact — the region, who prints, a
-- sample's atlas, a person's membership, a print run's scope — references
-- program; the columns keep the name atlas_id because the word is the
-- domain's for the program a sample is filed under, and a reader that needs
-- "the programs with states assigned" asks atlas_region.
--
-- Until 2026-10-31 atlas was a table of its own and program sat beside it
-- pointing at the atlas it was, "the generalisation arriving one fact at a
-- time". The fold was done while the production store could still be built
-- fresh: DuckDB cannot restructure a referenced table by migration (ADR
-- 0006), and the two-table shape would otherwise have been permanent.
CREATE TABLE program (
  entity_id INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  code      TEXT UNIQUE NOT NULL,
  name      TEXT NOT NULL
);
COMMENT ON TABLE program IS 'A program people take part in: each atlas, Master Melittology itself, and the BLM surveys. An atlas is a program atlas_region assigns states or provinces to; samples are filed under it by geography, never by pipeline or iNat project. A program that owns places is not thereby an atlas. The overlay names a program by its code.';
COMMENT ON COLUMN program.code IS 'How the person overlay names the program (fields home_atlas and leads), the listings scope an atlas''s records fall under, and the key of the atlas identity in src/app/theme/atlas.ts, and so stable: an atlas''s is its atlas code, then MM and BLM. Letters and digits only, which is what lets a set of them be written joined with semicolons.';
COMMENT ON COLUMN program.name IS 'The name staff see.';

-- The five atlases first, then the programs that are not one: Master
-- Melittology, known until 2026-10-09 only by its iNaturalist project's name
-- "Master Melittologist (outside of Oregon)", the BLM surveys, and the
-- National Wildlife Refuges program (beeline-8zlh; code and name Peter,
-- 2026-10-31), the five-year USFWS cooperative agreement from 2024 that
-- inventories bees on the refuges of Pacific Region 1. Its samples reach
-- Beeline through the atlases' iNaturalist projects and print with their
-- atlases; it owns its refuges, which are areas (schema/038), and is not an
-- atlas. Its lead is set on /people like every other program's.
INSERT INTO program (code, name) VALUES
  ('OBA',  'Oregon Bee Atlas'),
  ('WaBA', 'Washington Bee Atlas'),
  ('BC',   'British Columbia Bee Atlas'),
  ('ID',   'Idaho Bee Atlas'),
  ('NM',   'New Mexico Bee Atlas'),
  ('MM',   'Master Melittology'),
  ('BLM',  'BLM surveys'),
  ('NWR',  'National Wildlife Refuges');

-- How a program is abbreviated wherever a person reads it (beeline-uiar):
-- pages, print-run titles, and the atlas column of the exports. Usually its
-- code, but not always: Washington's code is WaBA and the atlas writes WABA
-- (Karla Salp, 2026-11-13), and British Columbia's code is BC and the atlas
-- writes BCBA (Peter, 2026-11-22; its Ecdysis collection is NBSBC:BCBA and its
-- catalog numbers begin BCBA_). The code cannot simply change, since it is a
-- unique column on a row that samples, print runs and memberships refer to,
-- and DuckDB refuses to update such a column (duckdb/duckdb#20246); nor can
-- a column be added to program for the same reason. So the abbreviation is a
-- satellite, which nothing refers to and an UPDATE can change. Every program
-- has one (a test checks); a read takes the code where it finds none, so a
-- program added without one shows its code rather than vanishing.
CREATE TABLE program_abbreviation (
  program_id   INTEGER PRIMARY KEY REFERENCES program(entity_id),
  abbreviation TEXT UNIQUE NOT NULL
);
COMMENT ON TABLE program_abbreviation IS 'How each program is abbreviated wherever a person reads it: pages, print-run titles, the atlas column of the exports (beeline-uiar). Usually its code; Washington''s is WABA where its code is WaBA, and British Columbia''s is BCBA where its code is BC. A satellite of program because the code, a key, cannot be updated in place (duckdb/duckdb#20246). URLs, cookies, the overlay and file names keep the code.';
COMMENT ON COLUMN program_abbreviation.abbreviation IS 'The program''s short name as people write it: WABA, BCBA, OBA, MM.';
INSERT INTO program_abbreviation (program_id, abbreviation)
SELECT entity_id, CASE code WHEN 'WaBA' THEN 'WABA' WHEN 'BC' THEN 'BCBA' ELSE code END FROM program;

-- Which atlases print their own labels: a row is the flag, the way a
-- person_admin row is. None today — Oregon prints for the whole program, so
-- a print run with no atlas covers every atlas absent from this table, plus
-- samples outside any atlas (print_scope_sample, schema/155); add an atlas
-- here and its samples wait for a run scoped to it. A satellite rather than
-- a column on program because DuckDB cannot add a NOT NULL column to a table
-- other tables reference, so a migration could not have put the column there
-- without leaving a nullable one that a fresh build would not have.
CREATE TABLE atlas_printing (
  atlas_id INTEGER PRIMARY KEY REFERENCES program(entity_id)
);
COMMENT ON TABLE atlas_printing IS 'Atlases that print their own labels; presence is the flag. Empty today: Oregon prints for every atlas. An unscoped print run freezes the samples of every atlas NOT here (print_scope_sample), and an atlas here gets labels only from a run scoped to it. Only an atlas here can be a run''s scope: the rest are the program''s to print, and src/print-run.ts refuses a run scoped to one.';
COMMENT ON COLUMN atlas_printing.atlas_id IS 'The program whose labels these are: one atlas_region assigns states to.';

-- Which atlas covers a state or province — the mapping legacy promotion used
-- to carry as a six-way CASE, moved into the schema so it can be queried and
-- so its silences can be told apart (beeline-lcl). A program some row here
-- names is what the domain calls an atlas, and this table is the whole of
-- that fact: the listings' scopes, the print-run scopes and the archives
-- read it to know which programs samples are filed under by state.
--
-- A row with a NULL atlas_id is the point of the table: it says "we know this
-- region and no member atlas covers it", which is what 632 samples in Nevada,
-- Kansas, Arizona and the Yukon actually are — real Master Melittologist
-- records, not failures. No row at all is the other thing: a place the model
-- does not recognise, which is a defect worth flagging rather than filing
-- silently under "outside" (qc_rule_place_unrecognised).
--
-- Keyed on the state or province alone. Adding country to the key would buy
-- no discrimination — no US state code collides with a Canadian one — while
-- costing the sample whose country is blank, and the one whose collector is
-- Canadian and whose country field followed her rather than her coordinates.
-- Country is recorded here so that disagreement can be reported instead.
CREATE TABLE atlas_region (
  state_province TEXT PRIMARY KEY,
  country        TEXT NOT NULL,
  atlas_id       INTEGER REFERENCES program(entity_id),
  inat_place_id  BIGINT
);
-- Uniqueness as a named index rather than an inline UNIQUE, so that a store
-- brought forward by migration 0020 and one built fresh from here are the
-- same shape: a migration can only add the constraint this way (DuckDB has no
-- ALTER TABLE ADD CONSTRAINT), and two stores that differ in how they spell
-- the same rule are exactly what ADR 0006 exists to prevent.
CREATE UNIQUE INDEX atlas_region_inat_place_id_key ON atlas_region (inat_place_id);
COMMENT ON TABLE atlas_region IS 'State/province → the member atlas covering it, for the US and Canada. Geography assigns samples to atlases (schema/030); this is the lookup it does, and the programs it names are the atlases. Deliberately complete rather than data-shaped: a region absent from this table means "unrecognised", so listing only the atlases'' regions would make every other real place look like a typo.';
COMMENT ON COLUMN atlas_region.state_province IS 'The two-letter USPS or Canada Post code, exactly as a sample carries it — this is the join key, so the format is load-bearing: qc_rule_place_unrecognised fires on anything that does not match a row here.';
COMMENT ON COLUMN atlas_region.country IS 'ISO 3166-1 alpha-3, matching the ''USA'' the records already carry. Not part of the key — see the note above — but the truth a sample''s own country is checked against.';
COMMENT ON COLUMN atlas_region.atlas_id IS 'The program whose region this is, which makes that program an atlas. Null ⇒ no member atlas covers this region. That is an answer, not a gap: these are the records that belong to the umbrella program itself.';
COMMENT ON COLUMN atlas_region.inat_place_id IS 'This region''s iNaturalist place, so a sample minted from an observation can be given a state at all: iNat stamps observations with place ids and place_guess is free text ("Leach Botanical Garden"), so the two-letter code has to be reached through here (beeline-2yt). The one place id in the store for a region, the atlases'' included.';

-- Place ids were derived twice and agreed: iNaturalist's own autocomplete
-- filtered to admin_level 10 under the right country, and — independently —
-- the place id that actually appears on the observations behind the samples
-- already filed under each code. The second reaches only the 22 regions the
-- corpus has records for, which is exactly why it is worth having: it is what
-- would catch a plausible-but-wrong name match. Oregon 10, Washington 46
-- (agreeing with the one id documented before this, Washington's on the
-- atlas table of the time).
INSERT INTO atlas_region (state_province, country, atlas_id, inat_place_id)
SELECT r.state_province, r.country, a.entity_id, r.inat_place_id
FROM (VALUES
  -- The five, in the order schema declares them.
  ('OR', 'USA', 'OBA', 10), ('WA', 'USA', 'WaBA', 46), ('BC', 'CAN', 'BC', 7085),
  ('ID', 'USA', 'ID', 22),  ('NM', 'USA', 'NM', 9),
  -- Everywhere else Master Melittologists have collected, or could. The store
  -- was seeded with an Oklahoma atlas until 2026-11-03, but there is
  -- no Oklahoma Bee Atlas in the program (gh-251, migrations 0071 and 0072).
  ('OK', 'USA', NULL, 12),
  ('AL', 'USA', NULL, 19), ('AK', 'USA', NULL, 6), ('AZ', 'USA', NULL, 40), ('AR', 'USA', NULL, 36),
  ('CA', 'USA', NULL, 14), ('CO', 'USA', NULL, 34), ('CT', 'USA', NULL, 49), ('DE', 'USA', NULL, 4),
  ('DC', 'USA', NULL, 5), ('FL', 'USA', NULL, 21), ('GA', 'USA', NULL, 23), ('HI', 'USA', NULL, 11),
  ('IL', 'USA', NULL, 35), ('IN', 'USA', NULL, 20), ('IA', 'USA', NULL, 24), ('KS', 'USA', NULL, 25),
  ('KY', 'USA', NULL, 26), ('LA', 'USA', NULL, 27), ('ME', 'USA', NULL, 17), ('MD', 'USA', NULL, 39),
  ('MA', 'USA', NULL, 2), ('MI', 'USA', NULL, 29), ('MN', 'USA', NULL, 38), ('MS', 'USA', NULL, 37),
  ('MO', 'USA', NULL, 28), ('MT', 'USA', NULL, 16), ('NE', 'USA', NULL, 3), ('NV', 'USA', NULL, 50),
  ('NH', 'USA', NULL, 41), ('NJ', 'USA', NULL, 51), ('NY', 'USA', NULL, 48), ('NC', 'USA', NULL, 30),
  ('ND', 'USA', NULL, 13), ('OH', 'USA', NULL, 31), ('PA', 'USA', NULL, 42), ('RI', 'USA', NULL, 8),
  ('SC', 'USA', NULL, 43), ('SD', 'USA', NULL, 44), ('TN', 'USA', NULL, 45), ('TX', 'USA', NULL, 18),
  ('UT', 'USA', NULL, 52), ('VT', 'USA', NULL, 47), ('VA', 'USA', NULL, 7), ('WV', 'USA', NULL, 33),
  ('WI', 'USA', NULL, 32), ('WY', 'USA', NULL, 15),
  ('AB', 'CAN', NULL, 6834), ('MB', 'CAN', NULL, 7590), ('NB', 'CAN', NULL, 7587), ('NL', 'CAN', NULL, 7289),
  ('NS', 'CAN', NULL, 6853), ('NT', 'CAN', NULL, 9079), ('NU', 'CAN', NULL, 13335), ('ON', 'CAN', NULL, 6883),
  ('PE', 'CAN', NULL, 9116), ('QC', 'CAN', NULL, 13336), ('SK', 'CAN', NULL, 7953), ('YT', 'CAN', NULL, 13337)
) AS r(state_province, country, atlas_code, inat_place_id)
LEFT JOIN program a ON a.code = r.atlas_code;

-- Where a person belongs in the program, as distinct from where their samples
-- fall. Geography assigns a sample; it cannot assign a person, who may collect
-- across a border, move, or belong to the program before collecting anything
-- (beeline-2c3.11). Its own table because the answer is editorial — staff set
-- it, promotion never guesses it — and because it carries the atlas colorway
-- the volunteer's own pages are branded with.
--
-- The program a person belongs to: a member atlas, or Master Melittology
-- itself (code MM) for the volunteer who works under OBA staff's auspices
-- without being an Oregon Bee Atlas volunteer, which is real (beeline-lcl)
-- and must not read as OBA in any listing, export or atlas-branded page. A
-- MISSING ROW keeps one meaning, "nobody has asked", which is why this is a
-- row per answer and never a nullable column on person. Until 2026-10-31 the
-- row carried a kind ('atlas' or 'program') beside a nullable atlas id; with
-- atlases folded into programs the kind IS the program: an atlas's row
-- names that atlas, and the program-only member's names MM. The person
-- overlay still spells the second as `program` (field home_atlas), and the
-- roster and the change log still show it that way, so no recorded value
-- changed.
--
-- Who administers a program-only member is a separate fact, deliberately not
-- modelled: OBA staff do, and there is no second administering body to tell
-- them apart from until per-atlas staff roles exist (beeline-lcl).
CREATE TABLE person_membership (
  person_id  INTEGER PRIMARY KEY REFERENCES person(entity_id),
  program_id INTEGER NOT NULL REFERENCES program(entity_id)
);
COMMENT ON TABLE person_membership IS 'Where a person belongs: a member atlas, or Master Melittology itself (program MM) with no atlas. A row is an answer somebody gave: staff, or the nightly Ideal Logic job from a registration''s home address and atlas answer where staff had given none; absent = never asked, which is the honest default — no row is not the same as OBA, and it is not the same as "no atlas applies" either.';
COMMENT ON COLUMN person_membership.program_id IS 'The program: an atlas, or MM. Set by staff, or by the nightly Ideal Logic job from the registration''s home address and atlas answer where staff have not answered (never over staff''s answer); never inferred from where their samples landed — a Washington volunteer collecting in Oregon is still WaBA. Taking part in a program that is neither (the BLM surveys) is beeline-85m.4''s to shape, and this column is where it would land.';

-- Who may use the admin surface. A table rather than a config array so the
-- roster is editable by the people who own it (beeline-eft added five names
-- by deploy); src/app/config.ts ADMIN_LOGINS remains the bootstrap seed, so a
-- store that has never been granted anything still lets its keeper in.
CREATE TABLE person_admin (
  person_id  INTEGER PRIMARY KEY REFERENCES person(entity_id),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by TEXT
);
COMMENT ON TABLE person_admin IS 'Admin rights: /jobs, /people, /design, and the listings scope picker. Presence is the grant; revoking deletes the row.';
COMMENT ON COLUMN person_admin.granted_by IS 'iNat login of whoever granted it, or ''seed'' for the checked-in bootstrap roster. Not a foreign key: the granter may be gone.';

-- Who may act for somebody else. A household shares one iNat login, but an
-- account belongs to exactly one person (inat_account is 1:1, and beeline-oyl
-- decided it stays that way): the partner who does not hold it has no way to
-- sign in, and `mine` scope is forced for volunteers, so nobody who can log in
-- can see their samples. The Pedersons are 1,146 and 1,087 samples under one
-- login, correctly attributed to two people, and half of them unreachable.
--
-- This grants reach, never credit. Samples, labels, recordedBy and Master
-- Melittology progress stay on the person who collected — a delegate sees and
-- acts, and the work remains the other person's. Directional on purpose:
-- Gretchen acting for Robert does not imply the reverse, because a household
-- where only one partner still collects should not silently become mutual.
--
-- Granted by staff rather than by the person represented, which is the part
-- that surprises: the obvious rule — the subject consents — cannot work here,
-- since being unable to sign in is the whole reason the row exists.
CREATE TABLE person_delegate (
  person_id   INTEGER NOT NULL REFERENCES person(entity_id),
  acts_for_id INTEGER NOT NULL REFERENCES person(entity_id),
  granted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by  TEXT,
  PRIMARY KEY (person_id, acts_for_id),
  CHECK (person_id <> acts_for_id)
);
COMMENT ON TABLE person_delegate IS 'person_id may see and act on acts_for_id''s samples (beeline-oyl). Presence is the grant; revoking deletes the row. Reach, not credit: attribution and Master Melittology progress stay with the person who collected.';
COMMENT ON COLUMN person_delegate.person_id IS 'The delegate — the one who signs in, so in practice the holder of the household''s iNat account. Not enforced: a grant to someone with no account is inert rather than refused, because the same overlay pass may bind their account after this row is applied.';
COMMENT ON COLUMN person_delegate.acts_for_id IS 'The person acted for, typically the household partner who does not hold the shared login. Usually has no inat_account at all, which is the state this table exists to make workable.';
COMMENT ON COLUMN person_delegate.granted_by IS 'iNat login of the staff member who granted it. Not a foreign key: the granter may be gone — same stance as person_admin.granted_by.';

-- A household that shares one iNaturalist login divides its sample numbers
-- between the people in it (Andony, GitHub #472, 2026-12-01: the households
-- divide sample numbers at 100). The login says who posted an observation but
-- not who collected, so minting asks this table first: an observation posted
-- by inat_user_id whose sample number is a whole number inside the range
-- becomes a sample whose first collector is person_id (schema/108,
-- sample_mint_group). Only minting reads it. A sample that already exists
-- keeps the collector it has, and so does an unprinted one renumbered on
-- iNaturalist afterwards, since following the number could undo a change
-- staff made on purpose.
CREATE TABLE shared_login_number_range (
  person_id    INTEGER PRIMARY KEY REFERENCES person(entity_id),
  inat_user_id BIGINT NOT NULL,
  number_from  INTEGER NOT NULL,
  number_to    INTEGER,
  granted_by   TEXT,
  CHECK (number_from >= 0),
  CHECK (number_to IS NULL OR number_to >= number_from)
);
COMMENT ON TABLE shared_login_number_range IS 'The part of a shared iNaturalist login''s sample numbers that belongs to one person, for a household that divides numbers between its members (GitHub #472). An observation posted by inat_user_id whose sample number is a whole number from number_from to number_to becomes a sample whose first collector is person_id, not the account''s holder. One row per person. Read only when minting; existing samples are not changed.';
COMMENT ON COLUMN shared_login_number_range.person_id IS 'The person who collects the numbers in the range: someone with no iNaturalist account of their own, who uses the household''s login.';
COMMENT ON COLUMN shared_login_number_range.inat_user_id IS 'The shared login''s iNaturalist user id. Not a foreign key to inat_account: a login nobody holds mints nothing, so a range on it is inert rather than refused.';
COMMENT ON COLUMN shared_login_number_range.number_from IS 'The lowest sample number in the range, read as a whole number. A number written any other way ("A5", "05x") is outside every range.';
COMMENT ON COLUMN shared_login_number_range.number_to IS 'The highest sample number in the range; null means no upper limit.';
COMMENT ON COLUMN shared_login_number_range.granted_by IS 'iNat login of the staff member who set it. Not a foreign key, as person_delegate.granted_by is not.';

-- Who leads each program: whose work it is, and who to raise its questions
-- with (beeline-7c1). Responsibility first, with two rights: a lead may open
-- their program's Data tab, whose files hold collectors' names and true
-- coordinates (beeline-q8di), and may enter samples directly rather than
-- through iNaturalist (Peter, 2026-11-24). Nothing else follows from leading:
-- admin rights stay one global grant (person_admin), and whether staff reach
-- should narrow to their own program is a separate question (beeline-wf3n). A program may have
-- several leads, and a person usually leads one program but can lead more
-- (Olivia leads both the New Mexico Bee Atlas and the BLM surveys).
CREATE TABLE program_lead (
  program_id INTEGER NOT NULL REFERENCES program(entity_id),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by TEXT,
  PRIMARY KEY (program_id, person_id)
);
COMMENT ON TABLE program_lead IS 'person_id leads program_id: the program''s work is theirs to take up, and its questions theirs to answer. Set from /people through the person overlay (field leads). A lead may open the program''s Data tab, whose files hold collectors'' names and true coordinates, may enter samples directly rather than through iNaturalist, and may open people''s pages and decide there who else enters trap samples (person_trap_sampling_change); nothing else follows from leading.';
COMMENT ON COLUMN program_lead.program_id IS 'The program led.';
COMMENT ON COLUMN program_lead.person_id IS 'Its lead. Needs no account: a lead is somebody whose work this is, not somebody who signs in.';
COMMENT ON COLUMN program_lead.granted_at IS 'When this store first recorded it. Replaying the overlay keeps a lead it already holds, so this survives promotion — but not a rebuild, which starts every lead afresh; when a decision was made is the person change log''s to say.';
COMMENT ON COLUMN program_lead.granted_by IS 'iNat login of whoever recorded it. Not a foreign key: the granter may be gone — same stance as person_admin.granted_by.';
