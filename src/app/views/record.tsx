import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import { liveEndOf } from "../../live-end.js";
import type { Messages } from "../messages/index.js";
import { determineHref } from "./determine.js";
import { ecdysisRecordUrl } from "../ecdysis-link.js";
import { gbifOccurrenceUrl } from "../../fetch-gbif.js";
import { inatPhotoLoadable, inatThumbnailUrl } from "../inat-photo.js";
import { inatObservationUrl } from "../inat-link.js";
import type { SpecimenLabelRow, SpecimenReprint } from "../print-runs.js";
import type { PrintRunState } from "../../model.js";
import type { SampleChange } from "../../sample-change.js";
import {
  sampleHref,
  specimenHref,
  type DeterminationEvent,
  type RecordFinding,
  type RecordHold,
  type RecordWaiver,
  type SampleDetail,
  type LabelPicture,
  type SampleSpecimenPage,
  type SpecimenDetail,
  type SpecimenObservationPhotos,
} from "../record.js";
import { programHref } from "../programs.js";
import { plantNameKey } from "../../plant-name-key.js";
import type { ListedFlag } from "../listings.js";
import type { SampleAdditional } from "../additional-specimens.js";
import {
  Absent,
  AtlasMark,
  Button,
  Callout,
  Card,
  CheckboxField,
  Chip,
  DataTable,
  DetailList,
  Field,
  FindingDetail,
  FlagChips,
  EmptyState,
  LinkButton,
  Meta,
  Quiet,
  OrAbsent,
  PageHeader,
  Pager,
  InlineEdit,
  PlaceEdit,
  SelectField,
  TaxonName,
  Term,
  TextField,
  type Detail,
} from "./components/index.js";

/**
 * One record: the sample page and the specimen page (beeline-2c3.34).
 *
 * The sample blocks — what it is, where it was collected, what is flagged on
 * it — are components rather than a section of the sample page, because the
 * specimen page carries the same three. A specimen with no collector, date
 * or place is not a record of anything, so it repeats them rather than
 * linking to them; stating them once here is what keeps the two pages from
 * drifting into two different accounts of the same sample.
 */

/** A value that is simply absent, said rather than left blank. */
/** A record page has room for the words, so an absence here is always spelled (components/text.tsx). */
const Unknown = ({ m }: { m: Messages }) => <Absent label={m.record.sample.unknown} spelled />;

/** Text, or the "not recorded" line where there is none. */
const orUnknown = (m: Messages, value: string | null): Child => (value === null || value === "" ? <Unknown m={m} /> : value);

/**
 * Protocols that only restate a net sample's kind. Every sample minted from
 * an observation carries "aerial net" (ingest/mint-samples.sql), so showing
 * it beside "Net" says the same thing twice.
 */
const PROTOCOL_IS_NET = new Set(["aerial net", "net", "netting"]);

/**
 * Whether the protocol says more than the kind: the kind of trap, an old
 * record's own words, or a word that contradicts the kind, such as "aerial
 * net" on a trap sample, which a staff correction of the end date alone can
 * leave (beeline-p8y1) and the exports would otherwise say unseen.
 */
export function protocolSaysMore(sample: Pick<SampleDetail, "protocol" | "kind">): boolean {
  const protocol = sample.protocol?.trim().toLowerCase() ?? "";
  const restatesKind = sample.kind === "trap" ? protocol === "trap" : PROTOCOL_IS_NET.has(protocol);
  return protocol !== "" && !restatesKind;
}

/**
 * The locality the sample's observation yields, which choosing in the place
 * editor follows iNaturalist again; null for a sample with no observation.
 * Where nothing stands over it, that is the sample's locality, or nothing
 * if the observation names no usable place; where
 * something does, it is what the observation said when that was set, or
 * what it says now if it has moved on since.
 */
function observedLocality(sample: SampleDetail): string | null {
  if (sample.inat_observation_id === null) return null;
  const set = sample.locality_override;
  // Where iNaturalist names no place, the sample's locality is not iNaturalist's (beeline-pimo).
  if (set === null) return sample.observation_locality === null ? null : sample.locality;
  return set.observation_now ?? set.observed_locality;
}

/**
 * Whether the sample page offers the pencil on its Place row, and with a
 * box any name may be written into or only the names offered — the samples
 * listing's rule (`placeEditable`), read off the sample page's own data, so
 * a sample changeable from one is changeable from the other.
 *
 * Not where the reader may not see where it was collected. Once labels
 * have printed the locality is what the labels say, so only staff change
 * it, to correct the record before a reprint, as the staff locality form let
 * them (beeline-649); a sample entered in Beeline not even then, since its
 * own form refuses it. Staff may write any name, and so may whoever may edit
 * a sample entered in Beeline. A collector chooses among the names offered,
 * and not over a locality somebody else set, which stands until they change
 * it.
 */
export function samplePlaceEdit(
  sample: SampleDetail,
  reader: { admin: boolean; ownsLocality: boolean; editsEntered: boolean; entered: boolean },
): { free: boolean; printed: boolean } | null {
  if (sample.location_withheld) return null;
  if (reader.entered) return !sample.printed && (reader.admin || reader.editsEntered) ? { free: true, printed: false } : null;
  if (reader.admin) return { free: true, printed: sample.printed };
  if (sample.printed || !sample.mine) return null;
  if (sample.locality_override !== null && !reader.ownsLocality) return null;
  const offered = sample.locality_suggestion !== null || sample.inat_observation_id !== null;
  return offered ? { free: false, printed: false } : null;
}

/**
 * The mark of the program the sample was collected for, at the top right of
 * its page (beeline-8w8n), where the program has one: today the atlases. It
 * links to the program's page. Master Melittology has none yet, and draws
 * nothing, as an atlas with no mark on file does.
 */
function ProgramMark({ sample }: { sample: SampleDetail }) {
  return <AtlasMark code={sample.program_code} name={sample.program_name} />;
}

/** The staff note, on a record the viewer did not collect. */
export function RecordScopeNote({ m, mine }: { m: Messages; mine: boolean }) {
  return mine ? null : <Meta block>{m.record.notYours}</Meta>;
}

/**
 * Who collected a sample, in recordedBy order, as one list. Every collector
 * is a person, so every one has a page; staff get each name as a link to it,
 * and everyone else the names alone, since the page would turn them away.
 */
function Collectors({ m, sample, links }: { m: Messages; sample: SampleDetail; links: boolean }) {
  if (!links) return <>{m.format.list(sample.collectors.map((c) => c.display))}</>;
  let i = 0;
  return (
    <>
      {m.format.listParts(sample.collectors.map((c) => c.display)).map((part) => {
        if (part.type === "literal") return part.value;
        const collector = sample.collectors[i++]!;
        return <a href={`/people/${encodeURIComponent(collector.handle)}`}>{part.value}</a>;
      })}
    </>
  );
}

/**
 * What the sample is: who collected it, when, how, and where it belongs.
 * Place is here and coordinates are in `WhereCollected` — they are two
 * different claims, one about a label's text and one about a point on the
 * ground, and only the second carries provenance.
 */
export function SampleFacts({
  m,
  sample,
  placeEdit = null,
  methodEdit = false as MethodEditKind,
  methodChoices = [],
  trapCountEdit = false,
  hostEdit = false,
  personLinks = false,
  collectorsEdit = false,
}: {
  m: Messages;
  sample: SampleDetail;
  /** Whether the reader may change the collectors, from a page of its own: staff (beeline-v0j), or the first collector or whoever acts for them (beeline-phiy). */
  collectorsEdit?: boolean;
  /**
   * Whether each collector's name links to their person page: for staff,
   * who are the only readers that page lets in (beeline-3ugg).
   */
  personLinks?: boolean;
  /**
   * Whether the reader may correct the method and dates: staff only
   * (beeline-p8y1, beeline-0wbq, beeline-qu2c).
   */
  /** Which sample the Method pencil is offered for, and so what its hint says; false offers none. */
  methodEdit?: MethodEditKind;
  /** The codes of the methods the Method form offers (`readMethodCodes`, src/app/sample-method.ts), the traps alone for a sample entered in Beeline. */
  methodChoices?: readonly string[];
  /** Whether the reader may correct a trap sample's trap count: staff, on any trap sample (beeline-kgyd.4.1). */
  trapCountEdit?: boolean;
  /** Whether the reader may set the floral host: staff, on a sample a host can be kept against (beeline-hlay). */
  hostEdit?: boolean;
  /**
   * Whether the reader may change the locality from the Place row, and
   * whether they may write any name or only one offered (`samplePlaceEdit`).
   * Null on the specimen page, which repeats these facts for reading.
   */
  placeEdit?: { free: boolean; printed: boolean } | null;
}) {
  const s = m.record.sample;
  const items: Array<Detail | null> = [
    { term: <Term m={m} slug="collector">{s.collectors}</Term>, value: (
        <>
          <Collectors m={m} sample={sample} links={personLinks} />
          {collectorsEdit && (
            <>
              {" "}
              <a href={`/samples/${sample.sample_id}/collectors`} aria-label={m.collectorsEdit.linkLabel(sample.sample_number)}>
                {m.collectorsEdit.link}
              </a>
            </>
          )}
        </>
      ),
    },
    { term: s.collected, value: m.format.dateRange(sample.date_start, sample.date_end) },
    // One row, not two: the kind and the protocol are the same fact, and on
    // every sample minted from an observation the protocol is the constant
    // "aerial net" (ingest/mint-samples.sql). It says something only where
    // it says more than the kind: the kind of trap, or an old record's own
    // words.
    {
      term: <Term m={m} slug="method">{s.method}</Term>,
      value: (
        <>
          <span class="inline-edit-text">
            {sample.kind === "trap" ? <Term m={m} slug="trap-sample">{s.methodTrap}</Term> : s.methodNet}
            {protocolSaysMore(sample) && <Meta> · {sample.protocol}</Meta>}
          </span>
          {methodEdit !== false && <MethodEdit m={m} sample={sample} methods={methodChoices} kind={methodEdit} />}
        </>
      ),
    },
    // How many traps (`sample_method.trap_count`): shown to anyone where there is a count, and to staff on every trap sample, with the pencil to set or correct it.
    sample.trap_count === null && !(trapCountEdit && sample.kind === "trap")
      ? null
      : {
          term: s.trapCountRow,
          value: (
            <>
              <span class="inline-edit-text">{orUnknown(m, sample.trap_count === null ? null : String(sample.trap_count))}</span>
              {trapCountEdit && sample.kind === "trap" && <TrapCountEdit m={m} sample={sample} />}
            </>
          ),
        },
    {
      term: s.place,
      value: (
        <>
          <span class="inline-edit-text">
            {orUnknown(m, m.format.place([sample.locality, sample.county, sample.state_province, sample.country]) || null)}
          </span>
          {placeEdit !== null && (
            <PlaceEdit
              m={m}
              sampleId={sample.sample_id}
              sampleNumber={sample.sample_number}
              locality={sample.locality}
              county={sample.county}
              stateProvince={sample.state_province}
              observed={observedLocality(sample)}
              suggestions={[
                ...(sample.locality_suggestion === null ? [] : [sample.locality_suggestion]),
                ...sample.locality_alternatives,
              ]}
              free={placeEdit.free}
              printed={placeEdit.printed}
              back={sampleHref(sample.sample_id)}
            />
          )}
          {/* The observation's own words, beside what the model made of them.
              Nothing else on the site shows them, and where the locality is
              missing this is the string that has to change upstream. */}
          {sample.observation_place_guess === null ? null : (
            <Meta block>{s.asRecorded(sample.observation_place_guess)}</Meta>
          )}
          {/* Inside a federal wilderness (beeline-zdfz): said, never blocking. */}
          {sample.wildernesses.length === 0 ? null : (
            <Meta block>{s.inWilderness(m.format.list(sample.wildernesses))}</Meta>
          )}
          {/* The EPA ecoregion the point lies in (beeline-l5so): a plain fact. */}
          {sample.ecoregion === null ? null : <Meta block>{s.inEcoregion(sample.ecoregion)}</Meta>}
          {/* So does a name Beeline gave because iNaturalist names no place (beeline-pimo). */}
          {sample.locality_from_point ? <Meta block>{s.localityFromPoint}</Meta> : null}
          {/* A staff-set locality carries its provenance beside it, as the
              coordinates carry theirs (beeline-649): who, why, and what
              iNaturalist says now where the observation has moved on. */}
          {sample.locality_override === null ? null : (
            <Meta block>
              {sample.locality_override.set_by === null
                ? s.staffLocality.setByStaff
                : s.staffLocality.setBy(sample.locality_override.set_by)}
              {sample.locality_override.reason === null ? null : (
                <> {s.staffLocality.because(sample.locality_override.reason)}</>
              )}
            </Meta>
          )}
          {sample.locality_override?.observation_now == null ? null : (
            <Meta block>{s.staffLocality.observationNow(sample.locality_override.observation_now)}</Meta>
          )}
        </>
      ),
    },
    {
      term: <Term m={m} slug="program">{s.program}</Term>,
      value: <a href={programHref(sample.program_code)}>{sample.program_name}</a>,
    },
    // A bee taken off no flower has no floral host, and that is complete —
    // so the row is absent rather than reading as something missing. Staff
    // keep the row, for the pencil, and where they said there is none.
    sample.host_name_as_observed === null && sample.host_inat_taxon_id === null && sample.host_override === null && !hostEdit
      ? null
      : {
          // A trap does not say which flower its bees visited, so the plant
          // its observation names is one beside the trap (beeline-vjqy).
          term: <Term m={m} slug="floral-host">{sample.near_trap ? s.plantNearTrap : s.host}</Term>,
          // A scientific name, so it is printed like one. Italics come from
          // the rank and never from the string: 'Onagraceae' and
          // 'Chamaenerion' are both one word and only the second is italic.
          // An unknown rank prints upright, which is the honest answer for
          // the legacy hosts whose source column is unrecoverable.
          value: <HostValue m={m} sample={sample} s={s} edit={hostEdit ? <HostEdit m={m} sample={sample} /> : null} />,
        },
    {
      term: <Term m={m} slug="observation">{s.observation}</Term>,
      value:
        sample.inat_observation_id === null ? (
          <Meta>{s.observationNone}</Meta>
        ) : sample.observation_gone_since !== null ? (
          // The id still says which observation the record came from, so it
          // stays; the link does not, since the page is gone (beeline-wcc6).
          <>
            {String(sample.inat_observation_id)} <Meta>{s.observationGone(sample.observation_gone_since)}</Meta>
          </>
        ) : (
          <a href={inatObservationUrl(sample.inat_observation_id)}>
            {String(sample.inat_observation_id)}
          </a>
        ),
    },
    // What the collector wrote when no observation field held it: the plant's
    // condition, the weather, who they were with, why a count is odd. Most
    // observations carry none, so the row is absent rather than saying so —
    // an absence is only worth words where it tells the reader something
    // (components/text.tsx), and "this volunteer typed nothing" does not.
    //
    // Rendered as text. iNaturalist notes can contain markdown and HTML, and
    // hono/jsx escapes an interpolated string, so what is shown is what was
    // typed — including the markup, visibly, rather than interpreted.
    sample.observation_notes === null ? null : { term: s.notes, value: sample.observation_notes },
  ];
  return <DetailList items={items} />;
}

/**
 * The floral host (beeline-rfkj.3), found by its id or, with none, by its
 * name (beeline-rfkj.5): the name as observed, which is what the
 * sample stores, and under it what iNaturalist says about the taxon today.
 *
 * In this order: the name as observed, with the common name in its tooltip
 * and printed on a quiet line under the name (TaxonName's `vernacular`, with
 * `vernacularShown`, so the hidden copy goes and a screen reader reads it
 * once, beeline-h0hs; the common name is the current
 * taxon's); then "now
 * X on iNaturalist" wherever X, the current name, differs from it (not only
 * where the taxon was replaced: a taxon can be renamed under the same id, and
 * a replacement can carry the same name), compared as the name lookups
 * compare names (plantNameKey), so a hybrid written without its sign, a line
 * break or a "var." is no new name; and, where there is no current
 * taxon, that the name was split or is no longer used. Every line but the
 * first is absent while the taxon is not in the cache, or is not yet known
 * (pending) or not found (absent), and the page then reads as it did before.
 */
function HostValue({
  m,
  sample,
  s,
  edit,
}: {
  m: Messages;
  sample: SampleDetail;
  s: Messages["record"]["sample"];
  /** The staff pencil, drawn beside the name so the form opens in its place. */
  edit: Child;
}) {
  // A scientific name, so it is printed like one. Italics come from the rank
  // and never from the string: 'Onagraceae' and 'Chamaenerion' are both one
  // word and only the second is italic. An unknown rank prints upright, which
  // is the honest answer for the legacy hosts whose source column is
  // unrecoverable.
  const observed = sample.host_name_as_observed;
  const current = sample.host_current_name;
  const changed = current !== null && observed !== null && observed !== "" && plantNameKey(current) !== plantNameKey(observed);
  const set = sample.host_override;
  const t = s.staffHost;
  const name =
    observed === null ? (
      sample.host_inat_taxon_id !== null ? (
        s.hostTaxonId(String(sample.host_inat_taxon_id))
      ) : set === null ? (
        <Absent label={m.absence.none} spelled />
      ) : (
        t.none
      )
    ) : (
      <TaxonName rank={sample.host_rank ?? ""} scientificName={observed} vernacular={sample.host_common_name} vernacularShown />
    );
  return (
    <>
      {/* The name gives way to the form while the pencil is open; a reader with no pencil gets the name as it always was. */}
      {edit === null ? name : <span class="inline-edit-text">{name}</span>}
      {edit}
      {observed !== null && sample.host_common_name !== null && sample.host_common_name !== "" && (
        <Quiet block>{sample.host_common_name}</Quiet>
      )}
      {changed ? (
        <Meta block>{s.hostNow(<TaxonName rank={sample.host_current_rank ?? ""} scientificName={current} />)}</Meta>
      ) : null}
      {sample.host_standing === "split" ? (
        <Meta block>
          {sample.host_split_within_name === null || sample.host_split_within_rank === null
            ? s.hostSplit
            : s.hostSplitWithin(
                sample.host_split_within_rank,
                <TaxonName rank={sample.host_split_within_rank} scientificName={sample.host_split_within_name} />,
              )}
        </Meta>
      ) : null}
      {sample.host_standing === "retired" ? <Meta block>{s.hostNoLongerUsed}</Meta> : null}
      {/* A host set in Beeline carries its provenance beside it, as the
          locality and the coordinates do: who, why, and what iNaturalist
          gives now where the observation has moved on. */}
      {set === null ? null : (
        <Meta block>
          {set.set_by === null ? t.setByStaff : t.setBy(set.set_by)} {t.because(set.reason)}
        </Meta>
      )}
      {set?.observation_now == null ? null : (
        <Meta block>{t.observationNow(<TaxonName rank={set.observation_now.rank} scientificName={set.observation_now.name} />)}</Meta>
      )}
    </>
  );
}

/**
 * Staff setting the floral host (beeline-hlay), from a pencil on the host row,
 * as the coordinates are changed from theirs: the plant as an iNaturalist page
 * address or taxon number, or a box to say there is none, and the reason,
 * which is required. Where a host set in Beeline stands, a second form under
 * it goes back to following iNaturalist, which needs no reason.
 */
function HostEdit({ m, sample }: { m: Messages; sample: SampleDetail }) {
  const t = m.record.sample.staffHost;
  const action = `/samples/${sample.sample_id}/host`;
  return (
    <InlineEdit
      label={t.open}
      action={action}
      back={sampleHref(sample.sample_id)}
      save={t.save}
      cancel={m.listings.samples.placeEdit.cancel}
      after={
        sample.host_override === null ? undefined : (
          <form method="post" action={action}>
            <input type="hidden" name="remove" value="1" />
            <button type="submit" class="outlined compact-button">
              {t.remove}
            </button>
          </form>
        )
      }
    >
      <Meta block>{sample.inat_observation_id === null ? t.hintNoObservation : t.hint}</Meta>
      <TextField id="host-taxon" name="taxon" label={t.taxon} hint={t.taxonHint} />
      <CheckboxField id="host-none" name="none" label={t.noHost} checked={false} />
      <TextField id="host-note" name="note" label={t.note} required />
    </InlineEdit>
  );
}

/**
 * Where it was collected, with why we believe it.
 *
 * Coordinates never travel without their provenance and the observation's
 * geoprivacy beside them — the CSV carries the same three columns for the
 * same reason (src/app/listings.ts). Absence is a statement too: obscured
 * pairs are deliberately never brought into the sample layer, so "no
 * coordinates" means none believed rather than none recorded.
 */
export function WhereCollected({
  m,
  sample,
  admin = false,
  canSetPoint = false,
  placePending = false,
}: {
  m: Messages;
  sample: SampleDetail;
  admin?: boolean;
  /** The sample can hold a staff point: it has an observation, old records, or was entered in Beeline. */
  canSetPoint?: boolean;
  placePending?: boolean;
}) {
  const w = m.record.sample.where;
  // The staff editor belongs on both branches, and matters most on the one
  // with no coordinates: an obscured observation with no trusted access
  // yields none and cannot print, and only a person can put the true point
  // in (beeline-942). A sample with no observation is offered it too when
  // it is one that can hold a point: built from old records, or entered in
  // Beeline (beeline-kgyd.4.2, `canSetPoint`).
  const edit = admin && canSetPoint ? <CoordinatesEdit m={m} sample={sample} /> : null;
  // Staff never reach this: a withheld location is a volunteer reading
  // somebody else's protected sample (src/app/listings.ts `withheld`).
  if (sample.location_withheld) {
    return (
      <>
        <h2>{w.heading}</h2>
        <Meta block>
          {w.withheld({
            geoprivacy: sample.geoprivacy,
            taxonGeoprivacy: sample.taxon_geoprivacy,
          })}
        </Meta>
      </>
    );
  }
  if (sample.latitude === null || sample.longitude === null) {
    return (
      <>
        <h2>{w.heading}</h2>
        <Meta block>{w.coordinatesNone}</Meta>
        {edit !== null && (
          <DetailList
            items={[
              {
                term: w.coordinates,
                value: (
                  <>
                    <span class="inline-edit-text">
                      <Absent label={m.absence.none} spelled />
                    </span>
                    {edit}
                  </>
                ),
              },
            ]}
          />
        )}
      </>
    );
  }
  // Only says something where the public view DIFFERS from what is above.
  // Null on both means iNaturalist publishes the coordinates as they are,
  // which the Source row has already said — and on the 6,365 samples that
  // have coordinates and no observation at all it said it about an
  // observation that does not exist.
  const privacy =
    sample.geoprivacy === "private"
      ? w.privacyPrivate
      : sample.geoprivacy === "obscured"
        ? w.privacyObscured
        : sample.taxon_geoprivacy === "private"
          ? w.privacyTaxonPrivate
          : sample.taxon_geoprivacy === "obscured"
            ? w.privacyTaxonObscured
            : null;
  return (
    <>
      <h2>{w.heading}</h2>
      <DetailList
        items={[
          {
            term: w.coordinates,
            value: (
              <>
                <span class="inline-edit-text mono">{`${sample.latitude}, ${sample.longitude}`}</span>
                {edit}
              </>
            ),
          },
          {
            term: <Term m={m} slug="coordinate-uncertainty">{w.accuracy}</Term>,
            value:
              sample.coordinate_uncertainty_m === null ? (
                <Unknown m={m} />
              ) : (
                w.accuracyValue(sample.coordinate_uncertainty_m)
              ),
          },
          {
            term: w.source,
            value: (
              <>
                <Meta>{w.sources[sample.location_source ?? ""] ?? sample.location_source}</Meta>
                {/* Who set them and why, beside the source — the same lines
                    the locality carries (beeline-942). */}
                {sample.location_override === null ? null : (
                  <Meta block>
                    {sample.location_override.set_by === null
                      ? m.record.sample.staffCoordinates.setByStaff
                      : m.record.sample.staffCoordinates.setBy(sample.location_override.set_by)}
                    {sample.location_override.reason === null ? null : (
                      <> {m.record.sample.staffCoordinates.because(sample.location_override.reason)}</>
                    )}
                  </Meta>
                )}
                {sample.location_override?.observation_now == null ? null : (
                  <Meta block>
                    {m.record.sample.staffCoordinates.observationNow(
                      sample.location_override.observation_now.latitude,
                      sample.location_override.observation_now.longitude,
                    )}
                  </Meta>
                )}
              </>
            ),
          },
          privacy === null
            ? null
            : {
                term: <Term m={m} slug="obscured-coordinates">{w.privacy}</Term>,
                value: <Meta>{privacy}</Meta>,
              },
          {
            term: w.elevation,
            value:
              sample.elevation_m === null ? (
                <Meta>{w.elevationNone}</Meta>
              ) : (
                <>
                  {w.elevationValue(sample.elevation_m)}
                  <Meta block>
                    {w.elevationFrom(sample.elevation_file ?? sample.elevation_source ?? "")}
                    {/* Descriptive, not a task: an elevation is derived from
                        coordinates and is never the collector's gap to fill
                        (schema/170), so this says what will happen rather
                        than asking for anything. */}
                    {sample.elevation_stale && <> {w.elevationStale}</>}
                  </Meta>
                </>
              ),
          },
        ]}
      />
      {admin && placePending ? (
        <Callout tone="warning">
          <p>{m.record.sample.staffCoordinates.placePending}</p>
        </Callout>
      ) : null}
      {admin && sample.label_diverged !== null ? <TakeObservationLocation m={m} sample={sample} /> : null}
      {/* The record's state is not its point's (beeline-rax1). Staff only,
          as only staff correct a printed place; not beside placePending,
          which already asks for the county and state to be checked. */}
      {admin && !placePending && sample.place_disagreement !== null ? (
        <Callout tone="warning">
          <p>
            {m.record.sample.placeDisagrees(
              m.format.place([sample.place_disagreement.point_state_province, sample.place_disagreement.point_country]),
              m.format.place([sample.state_province, sample.country]) || null,
              sample.place_disagreement.county_inside,
            )}
          </p>
        </Callout>
      ) : null}
    </>
  );
}

/**
 * A sample Beeline printed whose observation the collector has since moved
 * (beeline-1kb.17.1, GitHub #298): where iNaturalist puts it now, and one
 * button for staff to take that, county and state included. Staff only,
 * because only staff can reprint, and whether the label or iNaturalist is
 * the wrong one is a question the page cannot answer for them.
 */
function TakeObservationLocation({ m, sample }: { m: Messages; sample: SampleDetail }) {
  const t = m.record.sample.takeObservationLocation;
  const d = sample.label_diverged!;
  const where =
    d.state_province === null
      ? null
      : d.county === null
        ? d.state_province
        : d.country === "USA"
          ? `${d.county} County, ${d.state_province}`
          : `${d.county}, ${d.state_province}`;
  const distance = d.distance_m >= 1000 ? `${Math.round(d.distance_m / 1000)} km` : `${Math.round(d.distance_m)} m`;
  return (
    <Callout tone="warning">
      <p>{t.lead(d.latitude, d.longitude, where, distance)}</p>
      <p>{t.then}</p>
      <form method="post" action={`/samples/${sample.sample_id}/take-observation-location`}>
        <TextField id="take-observation-location-note" name="note" label={t.note} hint={t.noteHint} />
        <Button variant="tonal">{t.action}</Button>
      </form>
    </Callout>
  );
}

/** Which sample gets the Method pencil: one built from old records, one entered in Beeline past its form, or one with an observation. */
function methodEditKind(sample: SampleDetail, enteredPastItsForm: boolean): MethodEditKind {
  if (sample.from_old_records) return "old";
  if (enteredPastItsForm) return "entered";
  if (sample.inat_observation_id !== null) return "observed";
  return false;
}

/**
 * The sentence above the Method form. A sample with an observation says whether its dates still follow it: they do until
 * the labels print, unless staff set them, and a printed sample's labels are not changed by a correction.
 */
function methodHint(t: Messages["record"]["sample"]["methodEdit"], sample: SampleDetail, kind: Exclude<MethodEditKind, false>): string {
  if (kind === "entered") return t.hintEntered;
  if (sample.inat_observation_id === null) return t.hint;
  if (sample.date_set_by_staff) return sample.printed ? t.hintDateSetPrinted : t.hintDateSet;
  return sample.printed ? t.hintObservedPrinted : t.hintObserved;
}

type MethodEditKind = false | "old" | "entered" | "observed";

/**
 * Staff correcting how and when a sample was collected (beeline-p8y1,
 * beeline-0wbq, beeline-qu2c), from a pencil on the Method row: the method's
 * words, the day collecting ended, which makes an old sample a trap sample,
 * and the day it started. A date saved here is kept: the nightly never moves
 * a sample whose dates staff set (src/app/sample-method.ts).
 */
function MethodEdit({ m, sample, methods, kind }: { m: Messages; sample: SampleDetail; methods: readonly string[]; kind: Exclude<MethodEditKind, false> }) {
  const t = m.record.sample.methodEdit;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return (
    <InlineEdit
      label={t.open}
      action={`/samples/${sample.sample_id}/method`}
      back={sampleHref(sample.sample_id)}
      save={t.save}
      cancel={m.listings.samples.placeEdit.cancel}
    >
      <Meta block>{methodHint(t, sample, kind)}</Meta>
      {/* What the form shows rides along as base:*, so a save can tell a
          field nobody touched from a stale one (beeline-0br). */}
      <input type="hidden" name="base:protocol" value={sample.protocol ?? ""} />
      <SelectField
        id="method-protocol"
        name="protocol"
        label={t.protocol}
        hint={t.protocolHint}
        value={sample.protocol ?? ""}
        options={[
          // What the sample has now, when it is not a method on the list: kept as written unless another is chosen.
          ...((sample.protocol ?? "").trim() === "" || methods.includes(sample.protocol ?? "") ? [] : [[sample.protocol ?? "", t.protocolAsWritten(sample.protocol ?? "")] as const]),
          ...((sample.protocol ?? "").trim() === "" ? [["", t.protocolChoose] as const] : []),
          ...methods.map((code) => [code, code] as const),
        ]}
      />
      <input type="hidden" name="base:date_start" value={iso(sample.date_start)} />
      <Field id="method-date-start" label={t.dateStart} hint={t.dateStartHint}>
        <input id="method-date-start" name="date_start" type="date" value={iso(sample.date_start)} required />
      </Field>
      <input type="hidden" name="base:date_end" value={liveEndOf(sample.date_start, sample.date_end)} />
      <Field id="method-date-end" label={t.dateEnd} hint={t.dateEndHint}>
        <input
          id="method-date-end"
          name="date_end"
          type="date"
          value={liveEndOf(sample.date_start, sample.date_end)}
        />
      </Field>
      <TextField id="method-note" name="note" label={t.note} />
    </InlineEdit>
  );
}

/**
 * Staff correcting how many traps a trap sample had, from its own pencil on
 * the Method row. The count is the sample's `sample_method.trap_count`, so the
 * form shows it and a blank takes it away.
 */
function TrapCountEdit({ m, sample }: { m: Messages; sample: SampleDetail }) {
  const t = m.record.sample.trapCount;
  return (
    <InlineEdit
      label={t.open}
      action={`/samples/${sample.sample_id}/trap-count`}
      back={sampleHref(sample.sample_id)}
      save={t.save}
      cancel={m.listings.samples.placeEdit.cancel}
    >
      <Meta block>{t.hint}</Meta>
      <TextField id="trap-count" name="count" label={t.count} value={sample.trap_count?.toString() ?? null} />
      <TextField id="trap-count-note" name="note" label={t.note} />
    </InlineEdit>
  );
}

/**
 * Staff setting the coordinates (beeline-942), from a pencil on the
 * Coordinates row (beeline-8w8n), as the place is changed from its row. The
 * pair and its accuracy in one small form, and where staff coordinates
 * stand, a second form under it that takes them away so the observation's
 * apply again.
 */
function CoordinatesEdit({ m, sample }: { m: Messages; sample: SampleDetail }) {
  const t = m.record.sample.staffCoordinates;
  const action = `/samples/${sample.sample_id}/coordinates`;
  const back = sampleHref(sample.sample_id);
  const num = (v: number | null) => (v === null ? null : String(v));
  return (
    <InlineEdit
      label={t.open}
      action={action}
      back={back}
      save={t.save}
      cancel={m.listings.samples.placeEdit.cancel}
      after={
        sample.location_override === null || sample.inat_observation_id === null ? undefined : (
          <form method="post" action={action}>
            <input type="hidden" name="remove" value="1" />
            <button type="submit" class="outlined compact-button">
              {t.remove}
            </button>
          </form>
        )
      }
    >
      <Meta block>{sample.inat_observation_id === null ? t.hintNoObservation : t.hint}</Meta>
      {sample.printed ? <Meta block>{t.printed}</Meta> : null}
      <TextField id="staff-latitude" name="latitude" label={t.latitude} value={num(sample.latitude)} />
      <TextField id="staff-longitude" name="longitude" label={t.longitude} value={num(sample.longitude)} />
      <TextField id="staff-uncertainty" name="uncertainty" label={t.uncertainty} value={num(sample.coordinate_uncertainty_m)} />
    </InlineEdit>
  );
}

/** What the staff forms over a sample's flags need; null for everyone else. */
export interface StaffQc {
  sampleId: number;
  printed: boolean;
  /** Holds and waivers are kept by observation, so a sample without one takes neither. */
  hasObservation: boolean;
}

/**
 * What is flagged on this sample, in the words the QC home uses — read
 * through the same roll-up, so a chip in a listing and this page cannot
 * disagree about a sample (schema/130). Then the flags staff have waived,
 * which the roll-up leaves out, and for staff the forms to hold the sample
 * or waive a flag (beeline-plu, beeline-1kb.9).
 */
export function SampleFlags({
  m,
  findings,
  waivers = [],
  hold = null,
  withheld = false,
  staff = null,
}: {
  m: Messages;
  findings: readonly RecordFinding[];
  waivers?: readonly RecordWaiver[];
  hold?: RecordHold | null;
  /** Where the page withholds the location, a waiver's recorded flag text is withheld too. */
  withheld?: boolean;
  staff?: StaffQc | null;
}) {
  const f = m.record.sample.flags;
  const t = m.record.sample.qcDecisions;
  const canDecide = staff !== null && staff.hasObservation;
  return (
    <>
      <h2>{f.heading}</h2>
      {findings.length === 0 ? (
        <Meta block>{f.clean}</Meta>
      ) : (
        <>
          <ul class="stack plain">
            {findings.map((row) => (
              <li>
                <Chip tone={row.severity === "blocking" ? "blocking" : "warning"}>
                  {row.severity === "blocking" ? m.qc.blocksPrinting : m.qc.headsUp}
                </Chip>{" "}
                {m.qcInstructions[row.rule_name] ?? row.rule_name}
                {(row.details || row.detail_taxon_name) && (
                  <>
                    {" "}
                    <FindingDetail
                      details={row.details}
                      taxonName={row.detail_taxon_name}
                      taxonRank={row.detail_taxon_rank}
                      taxonLead={m.qc.identifiedAs}
                      ruleName={row.rule_name}
                    />
                  </>
                )}
                {/* A specimen-keyed finding names its specimen: "which of my
                    2,252" is the first question it raises. */}
                {row.specimen_id !== null && (
                  <>
                    {" "}
                    <a href={specimenHref(row.specimen_id)}>
                      {row.field_number === null ? f.onOneSpecimen : f.onSpecimen(row.field_number)}
                    </a>
                  </>
                )}
                {canDecide && row.waivable && (
                  <details>
                    <summary>{t.waive}</summary>
                    <form method="post" action={`/samples/${staff.sampleId}/waiver`} class="form-column">
                      <input type="hidden" name="rule" value={row.rule_name} />
                      <Meta block>{t.waiveHint}</Meta>
                      <TextField id={`waive-${row.rule_name}`} name="note" label={t.reason} />
                      <p class="row">
                        <Button>{t.waiveSave}</Button>
                      </p>
                    </form>
                  </details>
                )}
              </li>
            ))}
          </ul>
          <Meta block>{m.qc.refreshNote}</Meta>
        </>
      )}
      {waivers.length > 0 && (
        <>
          <h3>{t.waivedHeading}</h3>
          <ul class="stack plain">
            {waivers.map((w) => (
              <li>
                {m.qcInstructions[w.rule_name] ?? w.rule_name}
                {!withheld && w.finding !== "" && <Meta block>{t.flagSaid(w.finding)}</Meta>}
                <Meta block>
                  {w.waived_by === null ? t.waivedByStaff : t.waivedBy(w.waived_by)}
                  {/* A staff note can say where, so it goes where the location does. */}
                  {!withheld && <> {t.because(w.reason)}</>}
                </Meta>
                {!w.in_force && <Meta block>{t.noLongerApplies}</Meta>}
                {canDecide && (
                  <form method="post" action={`/samples/${staff.sampleId}/waiver`}>
                    <input type="hidden" name="rule" value={w.rule_name} />
                    <input type="hidden" name="remove" value="1" />
                    <Button variant="outlined">{t.removeWaiver}</Button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {staff !== null && <StaffHold m={m} staff={staff} hold={hold} />}
    </>
  );
}

/**
 * Holding a sample back from printing, or lifting the hold (beeline-plu).
 * The hold itself shows above as a flag, with its note, to everyone; this
 * says who placed it and offers the one action. Admin only, like every
 * staff form here.
 */
function StaffHold({ m, staff, hold }: { m: Messages; staff: StaffQc; hold: RecordHold | null }) {
  const t = m.record.sample.qcDecisions;
  const action = `/samples/${staff.sampleId}/hold`;
  return (
    <>
      <h3>{t.holdHeading}</h3>
      {!staff.hasObservation ? (
        <Meta block>{t.noObservation}</Meta>
      ) : hold !== null ? (
        <>
          <Meta block>
            {hold.held_by === null ? t.heldByStaff : t.heldBy(hold.held_by)} {t.because(hold.reason)}
          </Meta>
          <form method="post" action={action} class="form-column">
            <input type="hidden" name="lift" value="1" />
            <TextField id="lift-note" name="note" label={t.liftNote} />
            <p class="row">
              <Button variant="outlined">{t.lift}</Button>
            </p>
          </form>
        </>
      ) : (
        <>
          <Meta block>{t.holdHint}</Meta>
          {staff.printed && <Meta block>{t.holdPrinted}</Meta>}
          <form method="post" action={action} class="form-column">
            <TextField id="hold-note" name="note" label={t.reason} />
            <p class="row">
              <Button>{t.hold}</Button>
            </p>
          </form>
        </>
      )}
    </>
  );
}

/**
 * Staff releasing a settled season's sample for printing, or withdrawing the
 * release (beeline-3vs.7). The release is offered only where it would change
 * something: a sample, of any season, with no release and bees that have no
 * label on paper, and whose count does not follow its observation. Where one stands, the page says who wrote it and when, and offers to
 * withdraw it.
 */
function PrintRelease({ m, sample, queue }: { m: Messages; sample: SampleDetail; queue: string | null }) {
  const t = m.record.sample.printRelease;
  const action = `/samples/${sample.sample_id}/release-labels`;
  const latest = sample.print_release;
  if (latest !== null && latest.action === "release") {
    // One sentence, for what the sample is waiting for now. An active season's sample prints by the usual rules, so it says nothing.
    const releasedSentence = !sample.settled
      ? null
      : !sample.has_point
        ? t.awaitingCoordinates
        : sample.awaiting_place
          ? t.awaitingPlace
          : queue === null
            ? t.releasedHint
            : t.releasedHintQueued(queue);
    return (
      <>
        <Meta block>
          {t.released(latest.by, m.format.day(latest.at))}
          {latest.reason !== null && <> {t.because(latest.reason)}</>}
          {releasedSentence !== null && <> {releasedSentence}</>}
        </Meta>
        <Meta block>{t.withdrawHint}</Meta>
        <form method="post" action={action}>
          <input type="hidden" name="withdraw" value="1" />
          <Button variant="outlined">{t.withdraw}</Button>
        </form>
      </>
    );
  }
  // A withdrawal is still said, with who and when, above the offer to release again.
  const withdrawn =
    latest === null ? null : (
      <Meta block>
        {t.withdrawn(latest.by, m.format.day(latest.at))}
        {latest.reason !== null && <> {t.because(latest.reason)}</>}
      </Meta>
    );
  // A count that follows its observation is not staff's to vouch for (releaseLabels refuses it).
  const follows = sample.inat_observation_id !== null && !sample.printed;
  if (sample.labels_to_print === 0 || follows) return withdrawn;
  return (
    <>
      {withdrawn}
      <Meta block>{t.hint(sample.labels_to_print, sample.settled, sample.follows_point_when_released, queue)}</Meta>
      <form method="post" action={action} class="form-column">
        <TextField id="release-note" name="note" label={t.note} />
        <p class="row">
          <Button variant="outlined">{t.release}</Button>
        </p>
      </form>
    </>
  );
}

/**
 * Staff printing the sample's own labels themselves (beeline-h35m): its first
 * labels and its additional specimens go in the signed-in admin's print queue
 * and their own run prints them. Offered only where pressing it would work
 * (the writer's own test, SAMPLE_QUEUE_BLOCKER); where it is in someone else's
 * queue, the page says whose and offers nothing to take it.
 */
function PrintQueue({ m, sample, state }: { m: Messages; sample: SampleDetail; state: { queue: { name: string; mine: boolean } | null; blocker: "no_labels" | "not_released" | "printing" | null } }) {
  const t = m.record.sample.printQueue;
  const post = (to: "me" | "program", button: string, variant: "filled" | "outlined") => (
    <form method="post" action="/print-queue/move" class="form-column">
      <input type="hidden" name="to" value={to} />
      <input type="hidden" name="sample" value={String(sample.sample_id)} />
      <input type="hidden" name="back" value={`/samples/${sample.sample_id}`} />
      <p class="row">
        <Button variant={variant}>{button}</Button>
      </p>
    </form>
  );
  if (state.queue !== null) {
    return (
      <>
        <Meta block>{state.queue.mine ? t.mine : t.others(state.queue.name)}</Meta>
        {state.queue.mine && post("program", t.back, "outlined")}
      </>
    );
  }
  if (state.blocker === null) {
    return (
      <>
        <Meta block>{t.hint}</Meta>
        {post("me", t.button, "outlined")}
      </>
    );
  }
  if (state.blocker === "not_released") return <Meta block>{t.notReleased}</Meta>;
  if (state.blocker === "printing") return <Meta block>{t.printing}</Meta>;
  return null;
}

/** The fix-it action: upstream where there is an observation, here where
 * there is not — and only for someone who actually collected it. */
function SampleActions({ m, sample, trapEditHref, deleteHref }: { m: Messages; sample: SampleDetail; trapEditHref?: string; deleteHref?: string }) {
  const s = m.record.sample;
  // A sample entered in Beeline is edited from the form it was entered with
  // (beeline-3vs.2); the correction form below needs an old Beeline record.
  // A deletion cut short leaves no entry mark, so no edit form, and is finished from the delete page alone.
  if (trapEditHref === undefined && deleteHref !== undefined) {
    return (
      <p class="row">
        <LinkButton href={deleteHref} variant="tonal">
          {m.trapSample.delete.button}
        </LinkButton>
      </p>
    );
  }
  if (trapEditHref !== undefined) {
    return (
      <p class="row">
        <LinkButton href={trapEditHref}>{m.trapSample.edit}</LinkButton>
        {deleteHref !== undefined && (
          <LinkButton href={deleteHref} variant="tonal">
            {m.trapSample.delete.button}
          </LinkButton>
        )}
      </p>
    );
  }
  // Nothing upstream to fix and, because the sample cites an observation,
  // nothing here either: the edit form can only correct a sample with none
  // (src/app/sample-edit.ts). The missing-upstream flag says staff will look
  // into it (beeline-wcc6).
  if (sample.observation_gone_since !== null) return null;
  if (sample.inat_observation_id !== null) {
    return (
      <p class="row">
        <LinkButton href={inatObservationUrl(sample.inat_observation_id)}>
          {s.viewOnInat}
        </LinkButton>
      </p>
    );
  }
  if (!sample.mine) return null;
  return (
    <p class="row">
      <LinkButton href={`/samples/${sample.sample_id}/edit`}>{s.edit}</LinkButton>
    </p>
  );
}

/** The determination of record for one specimen, as a listing cell. */
function RecordedName({
  m,
  row,
}: {
  m: Messages;
  row: { rank: string | null; scientific_name: string | null; qualifier: "cf." | "aff." | "nr." | null };
}) {
  if (row.scientific_name === null || row.rank === null) {
    return <Absent label={m.record.sample.specimens.undetermined} spelled />;
  }
  return <TaxonName rank={row.rank} scientificName={row.scientific_name} qualifier={row.qualifier ?? undefined} />;
}

/** The sample's specimens, paged: the largest trap sample holds 2,252. */
/**
 * Where a specimen's label is (beeline-1kb.2): in a run being prepared, on
 * paper, in the post, or — every imported specimen — printed before Beeline
 * existed, which is said rather than left blank. A specimen whose only run
 * was canceled says so; the next run numbers it again.
 */
function LabelState({ m, state, at }: { m: Messages; state: PrintRunState | null; at: Date | null }) {
  const c = m.record.sample.specimens.label;
  if (state === null || at === null) return <Absent label={c.legacy} spelled />;
  if (state === "canceled") return <Absent label={c.canceled} spelled />;
  if (state === "mailed") return <>{c.mailed(m.format.day(at))}</>;
  if (state === "printed") return <>{c.printed(m.format.day(at))}</>;
  return <>{c.printing(m.format.day(at))}</>;
}

/**
 * Labels for additional specimens of a trap sample (beeline-3vs.10), under
 * the Specimens heading: the open request with Take back and Change for whoever
 * may ask, the button and its form where the sample can take a request, and
 * the earlier requests folded. Kept apart in words from reprinting, which
 * prints labels that exist again.
 */
function AdditionalSpecimens({ m, sample, additional, queue }: { m: Messages; sample: SampleDetail; additional: SampleAdditional; queue: string | null }) {
  const t = m.record.sample.additionalSpecimens;
  const back = sampleHref(sample.sample_id);
  const action = `/samples/${sample.sample_id}/additional-specimens`;
  const open = additional.requests.filter((r) => r.state === "open");
  const earlier = additional.requests.filter((r) => r.state !== "open");
  const who = (name: string | null) => name ?? m.absence.notRecorded;
  return (
    <>
      {open.map((r) => (
        <div class="additional-request">
          <Meta block>
            {t.pending(r.quantity, who(r.requested_by), m.format.day(r.requested_at), queue)}
            {r.replaced_quantity !== null && <> {t.changedFrom(r.replaced_quantity, r.quantity)}</>}
          </Meta>
          {r.note !== null && <Meta block>{t.noteSaid(r.note)}</Meta>}
          {additional.held && <Meta block>{t.waiting}</Meta>}
          {additional.mayAsk && (
            <div class="row">
              <details class="more-specimens">
                <summary class="button outlined">{t.change}</summary>
                <form method="post" action={action} class="form-column">
                  <input type="hidden" name="replaces" value={String(r.request_id)} />
                  <QuantityField m={m} max={999999 - r.count_seen} value={r.quantity} />
                  {/* Withheld from this reader, the note is not shown, and the change keeps it. */}
                  {!sample.location_withheld && <TextField id="additional-note-change" name="note" label={t.note} value={r.note} />}
                  <p class="row">
                    <Button variant="outlined">{t.changeSave}</Button>
                    <a href={back} data-close-details="">
                      {m.listings.samples.placeEdit.cancel}
                    </a>
                  </p>
                </form>
              </details>
              <form method="post" action={`/additional-specimens/${r.request_id}/withdraw`}>
                <Button variant="outlined">{t.withdraw}</Button>
              </form>
            </div>
          )}
        </div>
      ))}
      {additional.offered && (
        <details class="more-specimens">
          <summary class="button outlined">{t.open}</summary>
          <form method="post" action={action} class="form-column">
            <input type="hidden" name="seen" value={String(additional.total)} />
            <Meta block>{t.hint(queue)}</Meta>
            <QuantityField m={m} max={999999 - additional.total} />
            <TextField id="additional-note" name="note" label={t.note} />
            <p class="row">
              <Button variant="outlined">{t.save}</Button>
              <a href={back} data-close-details="">
                {m.listings.samples.placeEdit.cancel}
              </a>
            </p>
          </form>
        </details>
      )}
      {earlier.length > 0 && (
        <details class="additional-history">
          <summary>{t.history(earlier.length)}</summary>
          <ul>
            {earlier.map((r) => (
              <li>
                {t.historyLine(r.quantity, who(r.requested_by), m.format.day(r.requested_at))}
                {r.replaced_quantity !== null && <> {t.changedFrom(r.replaced_quantity, r.quantity)}</>}{" "}
                {r.state === "withdrawn"
                  ? t.state.withdrawn(who(r.withdrawn_by), m.format.day(r.withdrawn_at!))
                  : r.state === "covered"
                    ? t.state.covered
                    : r.state === "printed"
                      ? t.state.printed(m.format.day(r.printed_at!))
                      : t.state.printing(m.format.day(r.prepared_at!))}
                {r.note !== null && <Meta block>{t.noteSaid(r.note)}</Meta>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** How many additional specimens: a whole number from 1, with the browser's own floor and cap; the server checks again. */
function QuantityField({ m, max, value }: { m: Messages; max: number; value?: number }) {
  const t = m.record.sample.additionalSpecimens;
  const id = value === undefined ? "additional-quantity" : "additional-quantity-change";
  return (
    <Field id={id} label={t.quantity}>
      <input id={id} name="quantity" type="number" step="1" min="1" max={String(max)} value={value === undefined ? "" : String(value)} required />
    </Field>
  );
}

function SampleSpecimens({
  m,
  sample,
  page,
  additional,
  queue = null,
}: {
  m: Messages;
  sample: SampleDetail;
  page: SampleSpecimenPage;
  additional?: SampleAdditional;
  /** Whose print queue the sample's labels are in, when they are in one (beeline-h35m). */
  queue?: string | null;
}) {
  const c = m.record.sample.specimens;
  // The number people read: the declared count, or the highest place a specimen a request made holds where that is higher (sample_specimen_total).
  const total = additional?.total ?? sample.specimen_count;
  const pending = additional?.pending ?? 0;
  return (
    <>
      <h2>{c.heading}</h2>
      {page.total === 0 ? (
        <>
          <EmptyState>{c.none}</EmptyState>
          {additional !== undefined && <AdditionalSpecimens m={m} sample={sample} additional={additional} queue={queue} />}
        </>
      ) : (
        <>
          <Meta block>
            {pending > 0 ? c.countPending(total, pending) : c.count(total)}
            {/* The working count is free to move until printing freezes
                specimens (schema/030), so the two numbers can honestly
                disagree and the page says so rather than picking one. */}
            {page.total !== total && <> {c.counted(total, page.total)}</>}
          </Meta>
          {additional !== undefined && <AdditionalSpecimens m={m} sample={sample} additional={additional} queue={queue} />}
          <DataTable
            rows={page.rows}
            columns={[
              {
                label: c.colFieldNumber,
                align: "code",
                cell: (row) => (
                  <a href={specimenHref(row.specimen_id)}>
                    {row.field_number === null ? (
                      /* Two absences, told apart by the label column's state:
                         a number taken back by a canceled run, which the next
                         run replaces, or a label that predates numbering. */
                      <Absent label={row.label_state === "canceled" ? c.awaitingNumber : c.noFieldNumber} spelled />
                    ) : (
                      row.field_number
                    )}
                  </a>
                ),
              },
              { label: c.colNumber, align: "number", cell: (row) => m.format.number(row.specimen_number) },
              {
                label: c.colLabel,
                cell: (row) => (
                  <>
                    <LabelState m={m} state={row.label_state} at={row.label_at} />
                    {row.from_request && <Meta block>{m.record.sample.additionalSpecimens.fromRequest}</Meta>}
                    {/* Everyone who can see the page is told where a reprint is going when that is not the collector.
                        The collector's front page still does not count it as labels on their way. */}
                    {row.reprint_queue !== null ? (
                      <Meta block>{c.label.reprintInQueue(row.reprint_queue, row.reprint_to)}</Meta>
                    ) : row.reprint_to !== null ? (
                      <Meta block>{c.label.reprintGoingTo(row.reprint_to)}</Meta>
                    ) : (
                      row.reprint_requested && row.reprint_to === null && <Meta block>{c.label.reprintRequested}</Meta>
                    )}
                  </>
                ),
              },
              { label: c.colDetermination, cell: (row) => <RecordedName m={m} row={row} /> },
              {
                label: c.colDeterminer,
                cell: (row) => (
                  <>
                    {/* An undetermined specimen has nobody here; the dash, since
                        the determination cell already spells it out. */}
                    <OrAbsent value={row.determiner} label={m.absence.none} />
                    {row.counts_as_expert === true && (
                      <>
                        {" "}
                        <Chip>{c.expert}</Chip>
                      </>
                    )}
                  </>
                ),
              },
            ]}
          />
          <Pager
            summary={m.listings.paging.page(page.page, page.pages)}
            previousHref={page.page > 1 ? sampleHref(sample.sample_id, page.page - 1) : null}
            nextHref={page.page < page.pages ? sampleHref(sample.sample_id, page.page + 1) : null}
            previousLabel={m.listings.paging.previous}
            nextLabel={m.listings.paging.next}
          />
        </>
      )}
    </>
  );
}

export function SamplePage({
  m,
  sample,
  findings,
  waivers = [],
  hold = null,
  specimens,
  history,
  admin = false,
  ownsLocality = false,
  trapEditHref,
  deleteHref,
  entered = false,
  enteredPastItsForm = false,
  methodChoices = [],
  placePending = false,
  collectorsSaved = false,
  mayChangeCollectors = false,
  additional,
  printQueue = { queue: null, blocker: null },
  mayQueue = false,
  queueMoved = null,
}: {
  m: Messages;
  sample: SampleDetail;
  /** The collectors were just changed from the page for it: say so once (beeline-v0j). */
  collectorsSaved?: boolean;
  /** The reader is staff, or the sample's first collector, or acts for them: they get the Change link (beeline-phiy). */
  mayChangeCollectors?: boolean;
  findings: readonly RecordFinding[];
  waivers?: readonly RecordWaiver[];
  hold?: RecordHold | null;
  specimens: SampleSpecimenPage;
  history: readonly SampleChange[];
  /** Staff may write any locality and see the forms over flags; off while impersonating, like every admin surface. */
  admin?: boolean;
  /** Whether the locality standing over the observation is the reader's own, which they may change again (beeline-7i6). */
  ownsLocality?: boolean;
  /** Where this reader edits the sample, when it was entered in Beeline and they may (beeline-3vs.2). */
  trapEditHref?: string;
  /** Where staff delete the sample, when it was entered in Beeline and nothing has been done with it (beeline-kgyd.4.10). */
  deleteHref?: string;
  /** Additional specimens (beeline-3vs.10): the requests, the number of specimens shown, and what this reader may do. */
  additional?: SampleAdditional;
  /** Whose print queue the sample's labels are in, and why they cannot be put in one (beeline-h35m). */
  printQueue?: { queue: { name: string; mine: boolean } | null; blocker: "no_labels" | "not_released" | "printing" | null };
  /** The reader is staff and not impersonating: they may put the labels in their own queue. */
  mayQueue?: boolean;
  /** What the move that brought the reader back here did, said once, so a press that changed nothing says why (beeline-h35m). */
  queueMoved?: { moved: number; taken: number; alreadyThere: number; inOthersQueue: number; elsewhere: number; samplesMoved: number; noLabels: number; notReleased: number; inRun: number } | null;
  /** Entered in Beeline, and its labels printed or frozen, so its own form no longer opens (beeline-0wbq). */
  enteredPastItsForm?: boolean;
  /** Whether the sample was entered in Beeline rather than imported (beeline-3vs.2). */
  entered?: boolean;
  /** The codes of the methods staff may choose on the Method form. */
  methodChoices?: readonly string[];
  /**
   * Staff just set the point and its county and state could not be written
   * from it at once (beeline-1kb.17.1); the page says so, since a reprint
   * would print the old ones.
   */
  placePending?: boolean;
}) {
  return (
    <>
      <p>
        <a href="/samples">{m.record.sample.back}</a>
      </p>
      <PageHeader
        title={<span class="record-number">{m.record.sample.title(sample.sample_number)}</span>}
        meta={`${m.format.dateRange(sample.date_start, sample.date_end)} · ${m.format.place([
          sample.locality,
          sample.county,
          sample.state_province,
        ])}`}
        mark={<ProgramMark sample={sample} />}
      />
      <RecordScopeNote m={m} mine={sample.mine} />
      {collectorsSaved && <Callout tone="success">{m.collectorsEdit.saved}</Callout>}
      <Card>
        <SampleFacts
          m={m}
          sample={sample}
          placeEdit={samplePlaceEdit(sample, { admin, ownsLocality, entered, editsEntered: trapEditHref !== undefined })}
          methodEdit={admin ? methodEditKind(sample, enteredPastItsForm) : false}
          methodChoices={methodChoices}
          trapCountEdit={admin}
          hostEdit={admin && (sample.inat_observation_id !== null || (sample.from_old_records && !entered))}
          personLinks={admin}
          collectorsEdit={mayChangeCollectors}
        />
        <SampleActions m={m} sample={sample} trapEditHref={trapEditHref} deleteHref={deleteHref} />
        {admin && <PrintRelease m={m} sample={sample} queue={printQueue.queue?.name ?? null} />}
        {mayQueue && queueMoved !== null && (
          <Callout>{m.printRuns.queue.moved(queueMoved.moved, queueMoved.taken, queueMoved.alreadyThere, queueMoved.inOthersQueue, queueMoved.elsewhere, queueMoved.samplesMoved, queueMoved.noLabels, queueMoved.notReleased, queueMoved.inRun)}</Callout>
        )}
        {mayQueue && <PrintQueue m={m} sample={sample} state={printQueue} />}
        {/* Everyone who can read the sample is told whose run prints its labels; only staff get the buttons. */}
        {!mayQueue && printQueue.queue !== null && <Meta block>{m.record.sample.printQueue.readOnly(printQueue.queue.name)}</Meta>}
      </Card>
      <Card>
        <WhereCollected
          m={m}
          sample={sample}
          admin={admin}
          canSetPoint={sample.inat_observation_id !== null || sample.from_old_records || entered}
          placePending={placePending}
        />
      </Card>
      <Card>
        <SampleFlags
          m={m}
          findings={findings}
          waivers={waivers}
          hold={hold}
          withheld={sample.location_withheld}
          staff={
            admin
              ? { sampleId: sample.sample_id, printed: sample.printed, hasObservation: sample.inat_observation_id !== null }
              : null
          }
        />
      </Card>
      <Card>
        <SampleSpecimens m={m} sample={sample} page={specimens} additional={additional} queue={printQueue.queue?.name ?? null} />
      </Card>
      {/* Last, like the person page: history is what you read after acting. */}
      <Card>
        <SampleHistory m={m} history={history} />
      </Card>
    </>
  );
}

/**
 * The lines of a sample's history the panel shows (the old Kind lines are left out). One act writes several lines, because the log records every field
 * that changed: changing a method writes Method, Method as written and the old Sampling effort column, and changing a
 * count writes Number of traps and Sampling effort. The panel shows one line for the act: it leaves out Sampling effort
 * where the same act changed Number of traps or Method, and Method as written where the same act changed Method to the
 * value the wording became. A Method as written line with no Method line (a wording corrected to another wording for the
 * same method) is shown. Every line is still in the log and in what the API returns. An act is what one pass of the log
 * recorded for the sample: its lines share their time, author, source and reason (`recordSampleChanges` takes one
 * instant for a pass, and a correction records its own sample alone).
 */
export function historyForPanel(history: readonly SampleChange[]): SampleChange[] {
  const act = (e: SampleChange) => JSON.stringify([e.at, e.author, e.source, e.reason, e.store, e.sample_id]);
  const fields = new Map<string, Map<string, string>>();
  for (const e of history) {
    const own = fields.get(act(e)) ?? fields.set(act(e), new Map()).get(act(e))!;
    own.set(e.field, e.new_value);
  }
  return history.filter((e) => {
    const own = fields.get(act(e))!;
    // Kind is the method's and no longer logged; the lines written before stay in the log and the API.
    if (e.field === "kind") return false;
    if (e.field === "sampling_effort") return !own.has("trap_count") && !own.has("method");
    if (e.field === "protocol") return !(own.has("method") && own.get("method") === e.new_value);
    return true;
  });
}

/**
 * What the change log recorded about this sample, newest first (beeline-ewl,
 * the second instance of ADR 0007). Shaped like the person page's history —
 * same columns, same "set to"/"cleared" reading — because staff read both.
 */
function SampleHistory({ m, history: logged }: { m: Messages; history: readonly SampleChange[] }) {
  const h = m.record.history;
  const history = historyForPanel(logged);
  const value = (v: string) => (v === "" ? <Meta>{h.blank}</Meta> : <code>{v}</code>);
  return (
    <>
      <h2>{h.heading}</h2>
      <Meta block>{h.hint}</Meta>
      {history.length === 0 ? (
        <Meta block>{h.empty}</Meta>
      ) : (
        <DataTable
          rows={history}
          columns={[
            { label: h.colWhen, align: "date", cell: (row) => m.format.dateTime(new Date(row.at)) },
            { label: h.colWhat, cell: (row) => h.field[row.field] },
            {
              label: h.colChange,
              cell: (row) =>
                row.old_value === "" ? (
                  <>
                    {h.set} {value(row.new_value)}
                  </>
                ) : row.new_value === "" ? (
                  <>
                    {h.cleared} {value(row.old_value)}
                  </>
                ) : (
                  <>
                    {value(row.old_value)} → {value(row.new_value)}
                  </>
                ),
            },
            {
              label: h.colWho,
              cell: (row) => (
                <>
                  {row.author === "" ? <Meta>{h.source[row.source]}</Meta> : <code>{row.author}</code>}
                  {row.author !== "" && row.source === "api" && <Meta block>{h.viaApi}</Meta>}
                  {row.reason !== "" && <Meta block>{row.reason}</Meta>}
                </>
              ),
            },
          ]}
        />
      )}
    </>
  );
}

/**
 * The determination history: every assertion anyone has made about this
 * specimen, newest event first, with the one `determination_of_record`
 * selects marked.
 *
 * Marked rather than sorted to the top. The record is frequently not the
 * newest — the rule is latest expert, else latest volunteer (schema/110) —
 * and hoisting it would rebuild the flattened read this page exists to
 * replace. Where the two differ the page says why, because a volunteer whose
 * later identification is not the one in use is owed the reason.
 */
export function Determinations({ m, events, admin = false }: { m: Messages; events: readonly DeterminationEvent[]; admin?: boolean }) {
  const d = m.record.determinations;
  if (events.length === 0) {
    return (
      <>
        <h2>{d.heading}</h2>
        <EmptyState>{d.empty}</EmptyState>
      </>
    );
  }
  // Newest by when it was recorded, not by the list's order: the list puts the old Beeline's outranked names last, so its
  // first row can be older than another that was recorded after it.
  const newest = events.reduce((a, b) => (b.recorded_at > a.recorded_at || (+b.recorded_at === +a.recorded_at && b.entity_id > a.entity_id) ? b : a));
  const recordIsNewest = newest.of_record;
  return (
    <>
      <h2>{d.heading}</h2>
      <Meta block>{d.intro}</Meta>
      <DataTable
        rows={events}
        columns={[
          {
            label: d.colDetermination,
            cell: (e) => (
              <>
                <TaxonName
                  rank={e.rank}
                  scientificName={e.scientific_name}
                  authorship={e.authorship}
                  qualifier={e.qualifier ?? undefined}
                />
                {/* The name as the source wrote it, beside the node it
                    resolved to — the only record of what was actually said
                    once staging is frozen (schema/040). Shown only when it
                    differs, so it reads as information rather than as noise. */}
                {e.verbatim_identification !== null && e.verbatim_identification !== e.scientific_name && (
                  <Meta block>{d.verbatim(e.verbatim_identification)}</Meta>
                )}
                {(e.sex !== null || e.caste !== null) && (
                  <Meta block>
                    {m.format.list([
                      ...(e.sex === null ? [] : [d.sex(e.sex)]),
                      ...(e.caste === null ? [] : [d.caste(e.caste)]),
                    ])}
                  </Meta>
                )}
                {e.notes !== null && <Meta block>{e.notes}</Meta>}
              </>
            ),
          },
          {
            label: d.colDeterminer,
            cell: (e) => (
              <>
                {e.determiner ?? <Meta>{d.determinerUnknown}</Meta>}
                {e.counts_as_expert && (
                  <>
                    {" "}
                    <Chip>{d.expert}</Chip>
                  </>
                )}
              </>
            ),
          },
          {
            label: d.colDetermined,
            align: "date",
            cell: (e) =>
              e.determined_on === null ? (
                <Meta>{d.determinedUnknown}</Meta>
              ) : (
                m.format.datePrecise(e.determined_on, e.determined_on_precision)
              ),
          },
          {
            label: d.colRecorded,
            cell: (e) => (
              <>
                {m.format.day(e.recorded_at)}
                <Meta block>
                  {e.upload_id === null ? (
                    (d.channels[e.channel] ?? e.channel)
                  ) : admin ? (
                    <a href={`/uploads/${e.upload_id}`}>{d.channels.uploaded_file}</a>
                  ) : (
                    d.channels.uploaded_file
                  )}
                </Meta>
              </>
            ),
          },
          { label: d.colStatus, cell: (e) => e.of_record && <Chip tone="success">{d.ofRecord}</Chip> },
        ]}
      />
      <Meta block>
        {d.recordRule}
        {!recordIsNewest && <> {d.recordNotNewest}</>}
      </Meta>
    </>
  );
}

/**
 * Asking for this specimen's label again (gh-218). Everyone sees a request
 * that is waiting, since it is their label coming; only staff get the form,
 * and it is offered exactly where pressing it would work (specimenReprint).
 */
function SpecimenReprintBlock({
  m,
  specimenId,
  reprint,
  admin,
}: {
  m: Messages;
  specimenId: number;
  reprint: SpecimenReprint;
  admin: boolean;
}) {
  const t = m.record.specimen.reprint;
  const action = `/specimens/${specimenId}/reprint`;
  const { pending } = reprint;
  if (pending === null && !admin) return null;
  return (
    <>
      <h3>{t.heading}</h3>
      {pending !== null ? (
        <>
          <Meta block>
            {reprint.queue === null
              ? t.pending(pending.requested_by, m.format.day(pending.requested_at))
              : t.pendingInQueue(pending.requested_by, m.format.day(pending.requested_at), reprint.queue.name, reprint.queue.mine)}
            {pending.reason !== null && <> {t.because(m.printRuns.reprintReason[pending.reason] ?? pending.reason)}</>}
          </Meta>
          {pending.note !== null && <Meta block>{t.noteSaid(pending.note)}</Meta>}
          {pending.send_to !== null && <Meta block>{t.sendsTo(pending.send_to)}</Meta>}
          {pending.waiting && <Meta block>{t.waiting}</Meta>}
          {admin && (
            <form method="post" action="/print-queue/move" class="form-column">
              <input type="hidden" name="request" value={String(pending.reprint_request_id)} />
              <input type="hidden" name="back" value={`/specimens/${specimenId}`} />
              <Meta block>
                {reprint.queue === null ? t.queueHint : reprint.queue.mine ? t.queueBackHint : t.queueOthersHint(reprint.queue.name)}
              </Meta>
              <p class="row">
                {reprint.queue === null && (
                  <Button name="to" value="me" variant="tonal">
                    {t.printMyself}
                  </Button>
                )}
                {reprint.queue !== null && (
                  <Button name="to" value="program" variant="outlined">
                    {t.backToProgram}
                  </Button>
                )}
              </p>
            </form>
          )}
          {admin && (
            <form method="post" action={action}>
              <input type="hidden" name="withdraw" value="1" />
              <Button variant="outlined">{t.withdraw}</Button>
            </form>
          )}
        </>
      ) : reprint.blocker === null ? (
        <form method="get" action="/specimens/reprint/decide" class="form-column">
          <Meta block>{t.hint}</Meta>
          <input type="hidden" name="specimen" value={String(specimenId)} />
          <input type="hidden" name="back" value={`/specimens/${specimenId}`} />
          <p class="row">
            <Button>{t.button}</Button>
          </p>
        </form>
      ) : (
        <Meta block>{reprint.blocker === "unnumbered" ? t.cannotUnnumbered : t.cannotPrinting}</Meta>
      )}
    </>
  );
}

/**
 * Every label a specimen has had, one row per print run — the proofing
 * lookup's other half (reference-implementation.md, requirement 6): a
 * number that matches twice shows each specimen's labels beside their runs.
 * Only staff can open a run, so only they get the link; a volunteer reads
 * the same rows without it.
 */
function SpecimenLabels({
  m,
  labels,
  labelPictures,
  withheld,
  admin,
}: {
  m: Messages;
  labels: readonly SpecimenLabelRow[];
  labelPictures: readonly LabelPicture[];
  /** The sample's location is withheld from this reader, and the label prints it. */
  withheld: boolean;
  admin: boolean;
}) {
  const c = m.record.specimen.labels;
  const state = m.printRuns.state;
  const when = (at: Date | null) => (at === null ? <Absent label={c.notYet} /> : <>{m.format.day(at)}</>);
  return (
    <>
      <h2>{c.heading}</h2>
      {labels.length === 0 ? (
        <Meta block>{c.legacy}</Meta>
      ) : (
        <>
          {withheld && <Meta block>{c.withheld}</Meta>}
          <Meta block>{c.intro}</Meta>
          {labelPictures.length > 0 && (
            <div class="label-figures" tabindex={0} role="group" aria-label={c.row}>
              {labelPictures.map((p) => (
                <figure class={p.current && labelPictures.length > 1 ? "label-figure current" : "label-figure"}>
                  {raw(p.svg)}
                  {labelPictures.length > 1 && (
                    <figcaption>
                      {p.current && (
                        <>
                          <Chip tone="success">{c.current}</Chip>{" "}
                        </>
                      )}
                      {m.printRuns.run.title(p.label.prepared_at, p.label.atlas_abbreviation)}
                    </figcaption>
                  )}
                  {!p.printed && <Meta block>{c.notPrinted}</Meta>}
                </figure>
              ))}
            </div>
          )}
          <DataTable
            rows={labels}
            columns={[
              {
                label: c.colRun,
                cell: (l) => (
                  <>
                    {admin ? (
                      <a href={`/print-runs/${l.print_run_id}`}>{m.printRuns.run.title(l.prepared_at, l.atlas_abbreviation)}</a>
                    ) : (
                      m.printRuns.run.title(l.prepared_at, l.atlas_abbreviation)
                    )}
                    {l.reprint && (
                      <>
                        {" "}
                        <Chip>{c.reprint}</Chip>
                      </>
                    )}
                    {l.request !== null && (
                      <Meta block>
                        {c.requestedBy(
                          l.request.requested_by,
                          l.request.reason === null ? null : (m.printRuns.reprintReason[l.request.reason] ?? l.request.reason),
                          l.request.note,
                        )}
                      </Meta>
                    )}
                    {l.recipient !== null && <Meta block>{c.sentTo(l.recipient)}</Meta>}
                  </>
                ),
              },
              // The number as it printed or would have. On a canceled
              // run it is burned and gone from the registry, so this cell
              // is where a proof sheet from that run is matched to its
              // specimen (beeline-1kb.21).
              { label: c.colNumber, align: "code", cell: (l) => l.number_text },
              { label: c.colState, cell: (l) => (l.kept_by_printer ? m.printRuns.stateKept : (state[l.state] ?? l.state)) },
              {
                label: c.colSheet,
                align: "number",
                cell: (l) => `${m.format.number(l.sheet)} · ${m.format.number(l.cell)}`,
              },
              { label: c.colPrepared, align: "date", cell: (l) => m.format.day(l.prepared_at) },
              { label: c.colPrinted, align: "date", cell: (l) => when(l.printed_at) },
              { label: c.colMailed, align: "date", cell: (l) => (l.kept_by_printer ? c.keptByPrinter : when(l.mailed_at)) },
            ]}
          />
        </>
      )}
    </>
  );
}

export function SpecimenPage({
  m,
  specimen,
  events,
  findings,
  labels,
  labelPictures,
  reprint,
  photos = [],
  admin,
}: {
  m: Messages;
  specimen: SpecimenDetail;
  events: readonly DeterminationEvent[];
  /** The sample's findings: its own become chips, this specimen's a card. */
  findings: readonly RecordFinding[];
  labels: readonly SpecimenLabelRow[];
  /** Every label the specimen got, newest first, each drawn as it printed; empty for an imported specimen, or where the location is withheld. */
  labelPictures: readonly LabelPicture[];
  /** A reprint waiting, and whether staff may ask for one (gh-218). */
  reprint: SpecimenReprint;
  /** The iNaturalist photos of observations that name this specimen. */
  photos?: readonly SpecimenObservationPhotos[];
  admin: boolean;
}) {
  const sample = specimen.sample;
  const c = m.record.specimen;
  const mine = findings
    .filter((f) => f.specimen_id === specimen.specimen_id)
    .map((f) => ({ ...f, specimen_id: null, field_number: null }));
  return (
    <>
      <p>
        <a href={sampleHref(sample.sample_id)}>{c.back(sample.sample_number)}</a>
      </p>
      <PageHeader
        title={
          <span class="record-number">
            {specimen.field_number === null
              ? c.titleUnnumbered(specimen.specimen_number, sample.sample_number)
              : c.title(specimen.field_number)}
          </span>
        }
        meta={`${m.format.dateRange(sample.date_start, sample.date_end)} · ${m.format.place([
          sample.locality,
          sample.county,
          sample.state_province,
        ])}`}
        mark={<ProgramMark sample={sample} />}
      />
      <RecordScopeNote m={m} mine={sample.mine} />
      {/* No number is two different stories. A label row with none means a
          run minted a number and was canceled, burning it; the next freeze
          numbers the specimen again. No label row at all is an imported
          specimen from before field numbering. The first version told the
          second story about both (beeline-1kb.21). */}
      {specimen.field_number === null &&
        (labels.length > 0 ? (
          <Meta block>{c.fieldNumberWithdrawn(labels[0]!.number_text, m.printRuns.run.title(labels[0]!.prepared_at, labels[0]!.atlas_abbreviation))}</Meta>
        ) : (
          <Meta block>{c.fieldNumberNone}</Meta>
        ))}

      {/* The history first: it is why this page exists. */}
      <Card>
        <Determinations m={m} events={events} admin={admin} />
        {/* Only the person whose specimen it is can name it on that screen,
            so staff browsing someone else's are not pointed there. */}
        {sample.mine && !events.some((e) => !e.source_said_expert) && (
          <Meta block>
            {c.identifyPrompt} <a href={determineHref("sample", null)}>{c.identifyLink}</a>
          </Meta>
        )}
      </Card>
      <Card>
        <SpecimenLabels m={m} labels={labels} labelPictures={labelPictures} withheld={sample.location_withheld} admin={admin} />
        <SpecimenReprintBlock
          m={m}
          specimenId={specimen.specimen_id}
          reprint={reprint}
          admin={admin}
        />
      </Card>

      {/* Where the specimen is published: the number Ecdysis reported, as a
          link to its record where it gave one (beeline-8dx9.11), and the
          records GBIF holds (beeline-t1ua). No card for a specimen in
          neither: there is nothing to say about it. */}
      {(specimen.catalog_number !== null || specimen.gbif.length > 0) && (
        <Card>
          <h2>{c.ecdysis.heading}</h2>
          <DetailList
            items={[
              specimen.catalog_number === null
                ? null
                : {
                    term: c.ecdysis.catalogNumber,
                    value:
                      ecdysisRecordUrl(specimen.ecdysis_record_id) === null ? (
                        <span class="mono">{specimen.catalog_number}</span>
                      ) : (
                        <a class="mono" href={ecdysisRecordUrl(specimen.ecdysis_record_id)!}>
                          {specimen.catalog_number}
                        </a>
                      ),
                  },
              ...specimen.gbif.map((g) => ({
                term: c.ecdysis.gbif,
                value: (
                  <>
                    <a class="mono" href={gbifOccurrenceUrl(g.gbif_id)}>
                      {c.ecdysis.gbifRecord(g.gbif_id)}
                    </a>
                    {g.via_osac && <Meta> {c.ecdysis.viaOsac}</Meta>}
                  </>
                ),
              })),
            ]}
          />
        </Card>
      )}

      {/* Photos of this pin posted on iNaturalist, where there are any
          (beeline-xydp): after the determinations and the labels, since
          they are what a reader may want next, not why the page exists.
          Never on /determinations, where a link would put the community
          identification one click from a volunteer naming their own bee. */}
      {photos.length > 0 && (
        <Card>
          <h2>{c.photos.heading}</h2>
          <Meta block>{c.photos.intro}</Meta>
          <ul class="specimen-observations">
            {photos.map((obs, i) => (
              <li>
                <p class="meta">
                  {obs.credits.length === 0 ? c.photos.noCredit : obs.credits.join("; ")} ·{" "}
                  <a href={inatObservationUrl(obs.inat_id)}>{c.photos.observation(obs.inat_id)}</a>
                </p>
                {obs.taxon !== null && <Meta block>{c.photos.onInat(<TaxonName rank={obs.taxon.rank} scientificName={obs.taxon.name} />)}</Meta>}
                {obs.by_other && <Meta block>{c.photos.byOther}</Meta>}
                {/* Which side is wrong, the page cannot say (beeline-l58q.6). */}
                {(obs.other_date !== null || obs.other_point !== null) && (
                  <Callout tone="warning">
                    {obs.other_date !== null && (
                      <p>{c.photos.otherDate(m.format.date(obs.other_date), m.format.dateRange(sample.date_start, sample.date_end))}</p>
                    )}
                    {obs.other_point !== null && (
                      <p>{c.photos.otherPoint(obs.other_point.latitude, obs.other_point.longitude, obs.other_point.distance_m)}</p>
                    )}
                  </Callout>
                )}
                <ul class="specimen-photos">
                  {obs.photos.map((url, j) => (
                    <li>
                      {/* An address the image policy would block is a link to the observation, not a broken image. */}
                      {inatPhotoLoadable(url) ? (
                        <a href={inatObservationUrl(obs.inat_id)}>
                          <img
                            src={inatThumbnailUrl(url)}
                            alt={c.photos.alt(specimen.field_number)}
                            loading={i === 0 && j === 0 ? undefined : "lazy"}
                            decoding="async"
                          />
                        </a>
                      ) : (
                        <a href={inatObservationUrl(obs.inat_id)}>{c.photos.linkOnly}</a>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* What became of the pin, where a staff inventory has said
          (specimen_disposition, beeline-fud5), or what the old Beeline's
          records leave in doubt about it, as Beeline read them
          (beeline-iuva). The ordinary specimen has no row and no card:
          there is nothing to say about it. */}
      {specimen.remarks !== null && (
        <Card>
          <h2>{c.disposition.heading}</h2>
          <DetailList
            items={[
              specimen.disposition === null
                ? null
                : {
                    term: c.disposition.state,
                    value: specimen.disposition === "missing" ? c.disposition.missing : c.disposition.inCollection,
                  },
              { term: c.disposition.remarks, value: specimen.remarks },
            ]}
          />
          {specimen.remarks_by !== null && specimen.remarks_on !== null && (
            <Meta block>{c.disposition.statedBy(specimen.remarks_by, m.format.date(specimen.remarks_on))}</Meta>
          )}
        </Card>
      )}

      {/* And then the whole sample, not a stub of it: a determination read
          without where and when the insect was collected is not a record. */}
      <Card>
        {/* The sample's own flags as chips beside its name, as the listing
            shows them: what is wrong with the sample is the sample page's
            to say in full, and each chip's panel links there. */}
        <h2 class="heading-with-chips">
          <a href={sampleHref(sample.sample_id)}>{m.record.sample.title(sample.sample_number)}</a>{" "}
          <FlagChips m={m} flags={asListedFlags(findings.filter((f) => f.specimen_id === null))} sampleId={sample.sample_id} />
        </h2>
        <SampleFacts m={m} sample={sample} personLinks={admin} />
      </Card>
      <Card>
        <WhereCollected m={m} sample={sample} />
      </Card>
      {/* Flags about this specimen itself, where there are any; the
          sample's are the chips above. Shown as this specimen's, so without
          the link to it each carries on the sample page. */}
      {mine.length > 0 && (
        <Card>
          <SampleFlags m={m} findings={mine} />
        </Card>
      )}
    </>
  );
}

/**
 * A sample's findings as the listing's flags (`ListedFlag`): one per rule,
 * its details gathered, blocking first, so `FlagChips` draws them as the
 * samples listing does.
 */
function asListedFlags(findings: readonly RecordFinding[]): ListedFlag[] {
  const byRule = new Map<string, ListedFlag>();
  for (const f of findings) {
    const flag = byRule.get(f.rule_name) ?? { rule: f.rule_name as ListedFlag["rule"], severity: f.severity, details: [] };
    if (f.details !== null && f.details !== "") flag.details.push(f.details);
    byRule.set(f.rule_name, flag);
  }
  const flags = [...byRule.values()];
  return [...flags.filter((f) => f.severity === "blocking"), ...flags.filter((f) => f.severity !== "blocking")];
}
