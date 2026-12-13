# Photos of pinned specimens

Volunteers photograph a pinned bee and post the photo to iNaturalist with the number from its label in an observation field. Beeline fetches those observations each night and matches each to its specimen. This file covers the fetch, the storage and the matching. The pages that show the photos, and the staff list of observations that did not match, come later (beeline-l58q).

## Which fields

The list of fields is a table seeded by the schema, `specimen_number_field` (`schema/061`), and the fetch reads it to know what to ask for. It has two rows: `WABA` (iNaturalist field 18116), which is Washington's, and `Catalog Number` (2876), which every collection shares; the BC Bee Atlas already writes `BCBA_` numbers in it. Adding a field is a migration that inserts a row. A row says which atlas the field belongs to and whether a bare number in it links to any specimen in the atlas or only to one the observer collected. A second table, `museum_catalog_prefix`, lists the prefixes museums put before a field number to make a catalog number (`WSDA_` for Washington, `BCBA_` for British Columbia), each with its atlas.

## Fetching

`src/sync-specimen-observations.ts` fetches every observation that carries a field, one field at a time, in one transaction and one `sync_run` with the source `specimen-field:<field id>`. Every run is a full fetch, so an observation that a later run does not return has been deleted or has lost the field. The run goes through `oneSyncAtATime`, so it never overlaps another sync, and uses the sync's token; it refuses to run anonymous. It asks only for the fields it needs: no coordinates and no taxon.

The nightly runs it as a step that cannot fail the run (`refreshSpecimenObservations`, after "fetch taxa" in `pipelineTail`), since nothing in promotion reads these observations. The step runs only when the caller passes the sync's token, so a test of the tail never reaches iNaturalist.

Four checks guard the run, because a run that completes deletes the earlier sightings and so every link. The run aborts if any result lacks a value for the field it was asked for. It aborts if a page shorter than a full one says more observations remain above its cursor (`total_results` counts only what is above `id_above`: 2,150 at 0, 1,304 at 300000000 on 2026-12-12, so it checks a page and nothing else), and if the whole run fetched fewer than the first page announced. And it refuses to complete a run that returned nothing, or kept fewer than half as many observations as the field's previous completed run. That last one is what catches a renamed field: iNaturalist answers a filter on a name it does not know with no observations at all, and the field-id check never sees a result to object to. A refused run rolls back and leaves the earlier sightings, and the next night tries again. The whole step has a ten-minute deadline (`NIGHTLY_SPECIMEN_PHOTOS_DEADLINE_MS`); stopping at it rolls back the field being fetched and is not a failure of the nightly. What to keep is decided from the value alone, never from what the store holds, because the store may learn of the specimen tomorrow. A field with an atlas holds only specimen numbers, so every value is kept. In the shared field, only a value shaped like a museum catalog number (`WSDA_2303966`) or a field number (7 or 8 digits, `E` and digits, or the 2018 name-based ids; [field-number-history.md](../field-number-history.md)) is kept. Values are trimmed of a space, tab, newline, return, form feed and the no-break space, by the fetch and by the view alike, and never otherwise changed: the `E` of an `E`-prefixed number is part of it.

## Storage

The loads go in `specimen_observation_load` and the sightings in `specimen_observation_seen`, not in `observation_load`. `observation_field` is built from `observation_load` and feeds sample promotion and the flag for observations with no sample number, and a photo of a pinned bee is not a sample. The load table is append-only and deduplicated by hash, as `observation_load` is. The presence table records which observations each run returned, since an unchanged observation writes no load, and which load the run read for each. A field's value is read from the load its own latest run recorded, because another field's run may have stored a newer load whose value this field's run would not have kept. Each run deletes the earlier runs' presence rows of its field before it commits.

Because `sync_run` now holds a kind of run that is no project's, each reader was checked:

- `lastSyncStart` asks for one source, so a project's watermark never reads these runs.
- `pruneSightings` and the deletion rule (`qc_rule_observation_missing_upstream`) read `observation_seen`, which these runs never write, and join runs by the source that table gives.
- The front page's "ever synced" test ignores these runs (tested through `loadDashboard`).
- `db:reseed` does not carry them, since it does not carry their loads either; the next nightly fetches them whole (tested in `test/reseed-store.test.ts`).

`test/specimen-observations.test.ts` covers each. `test/nightly-specimen-photos.test.ts` runs both jobs that end in the pipeline's tail, the nightly and the weekly sweep, and checks that each hands the token it minted to the fetch.

## Matching

Nothing is stored: the matching is views over the current loads (`schema/179`), so a change to a rule changes every link at once. An observation is current when the latest completed run for its field returned it.

1. A value that equals a museum catalog number (`specimen_catalog_number`) links to that specimen.
2. Otherwise a value that equals a specimen's field number links when the observer is a collector of the specimen's sample (observation user, `inat_account`, `sample_collector`), or when the field has an atlas, bare numbers link in it, and the specimen's sample is in that atlas.
3. Where several specimens carry the number, it links only when exactly one of them passes.
4. A value that starts with a known museum prefix, in any field, and equals no catalog number is tried with the prefix taken off, then put through the same tests. So `BCBA_2459707` in Catalog Number links to its collector's specimen before Ecdysis has reported the catalog number.

One specimen can have several observations. `specimen_observation_candidate` lists what a value could name and which test passed, `specimen_observation_field_link` settles each field of an observation, and `specimen_observation_link` is the result: one row for each observation and specimen. An observation whose two fields name different specimens links to none. `specimen_observation_unlinked` lists the rest with a reason: it matches no specimen, it matches without passing the tests, it matches several with no way to choose, or its fields name different specimens. An observation from the shared Catalog Number field is listed only when its observer has an `inat_account`, since other collections use that field and their observations are not ours to list. The fix for any of them is to correct the number on iNaturalist; nothing in Beeline overrides a match.

Why a collector test at all, when the number names one specimen almost always? On production on 2026-12-12, 2,145 of the 2,150 WABA observations were posted by a collector of the specimen they name. Two were Washington specimens posted by someone else, which the atlas branch links. Two named a specimen outside Washington posted by a non-collector, probably a typing slip, which must not link. In the shared field there is no atlas to lean on, since other collections write their own numbers there.
