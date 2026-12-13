# Photos of pinned specimens

Volunteers photograph a pinned bee and post the photo to iNaturalist with the number from its label in an observation field. Beeline fetches those observations each night and matches each to its specimen. This file covers the fetch, the storage and the matching. The pages that show the photos, and the staff list of observations that did not match, come later (beeline-l58q).

## Which fields

The list of fields is a table seeded by the schema, `specimen_number_field` (`schema/061`), and the fetch reads it to know what to ask for. It has two rows: `WABA` (iNaturalist field 18116), which is Washington's, and `Catalog Number` (2876), which every collection shares; the BC Bee Atlas already writes `BCBA_` numbers in it. Adding a field is a migration that inserts a row. A row says which atlas the field belongs to, which museum prefix that atlas's catalog numbers carry (`WSDA_`), and whether a bare number in it links to any specimen in the atlas or only to one the observer collected.

## Fetching

`src/sync-specimen-observations.ts` fetches every observation that carries a field, one field at a time, in one transaction and one `sync_run` with the source `specimen-field:<field id>`. Every run is a full fetch, so an observation that a later run does not return has been deleted or has lost the field. The run goes through `oneSyncAtATime`, so it never overlaps another sync, and uses the sync's token; it refuses to run anonymous. It asks only for the fields it needs: no coordinates and no taxon.

The nightly runs it as a step that cannot fail the run (`refreshSpecimenObservations`, after "fetch taxa" in `pipelineTail`), since nothing in promotion reads these observations. The step runs only when the caller passes the sync's token, so a test of the tail never reaches iNaturalist.

Two checks guard the run. It aborts if any result lacks a value for the field it was asked for, because iNaturalist then filtered on some other field (renamed, or the wrong id). It also keeps the check against the API's own total, as `syncINat` does. What to keep is decided from the value alone, never from what the store holds, because the store may learn of the specimen tomorrow. A field with an atlas holds only specimen numbers, so every value is kept. In the shared field, only a value shaped like a museum catalog number (`WSDA_2303966`) or a field number (7 or 8 digits, `E` and digits, or the 2018 name-based ids; [field-number-history.md](../field-number-history.md)) is kept. Values are trimmed and never otherwise changed: the `E` of an `E`-prefixed number is part of it.

## Storage

The loads go in `specimen_observation_load` and the sightings in `specimen_observation_seen`, not in `observation_load`. `observation_field` is built from `observation_load` and feeds sample promotion and the flag for observations with no sample number, and a photo of a pinned bee is not a sample. The load table is append-only and deduplicated by hash, as `observation_load` is. The presence table records which observations each run returned, since an unchanged observation writes no load. Each run deletes the earlier runs' presence rows of its field before it commits.

Because `sync_run` now holds a kind of run that is no project's, each reader was checked:

- `lastSyncStart` asks for one source, so a project's watermark never reads these runs.
- `pruneSightings` and the deletion rule (`qc_rule_observation_missing_upstream`) read `observation_seen`, which these runs never write, and join runs by the source that table gives.
- The front page's "ever synced" test ignores these runs.
- `db:reseed` does not carry them, since it does not carry their loads either; the next nightly fetches them whole.

`test/specimen-observations.test.ts` covers each.

## Matching

Nothing is stored: the matching is views over the current loads (`schema/179`), so a change to a rule changes every link at once. An observation is current when the latest completed run for its field returned it.

1. A value that equals a museum catalog number (`specimen_catalog_number`) links to that specimen.
2. Otherwise a value that equals a specimen's field number links when the observer is a collector of the specimen's sample (observation user, `inat_account`, `sample_collector`), or when the field has an atlas, bare numbers link in it, and the specimen's sample is in that atlas.
3. Where several specimens carry the number, it links only when exactly one of them passes.
4. In a field that names an atlas, the atlas's museum prefix is taken off a value that matches no catalog number, so `WSDA_2303966` is also tried as `2303966`.

One specimen can have several observations. `specimen_observation_candidate` lists what a value could name and which test passed, `specimen_observation_link` is the result, and `specimen_observation_unlinked` lists the rest with a reason: it matches no specimen, it matches without passing the tests, or it matches several with no way to choose. The fix for any of them is to correct the number on iNaturalist; nothing in Beeline overrides a match.

Why a collector test at all, when the number names one specimen almost always? On production on 2026-12-12, 2,145 of the 2,150 WABA observations were posted by a collector of the specimen they name. Two were Washington specimens posted by someone else, which the atlas branch links. Two named a specimen outside Washington posted by a non-collector, probably a typing slip, which must not link. In the shared field there is no atlas to lean on, since other collections write their own numbers there.
