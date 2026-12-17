/**
 * The component library. Every visual treatment the app uses lives here or
 * in a stylesheet rule these components own — a screen that needs something
 * new gets a component, not an inline style.
 *
 * All of these are plain hono/jsx functions: none needs client-side
 * behavior, so none is an island. Proofed at /design/components.
 */
export { AtlasMark } from "./atlas-mark.js";
export { Breadcrumbs } from "./breadcrumbs.js";
export { Button, LinkButton, BUTTON_VARIANTS, type ButtonVariant } from "./button.js";
export { Card } from "./card.js";
export { Chip, TONES, type Tone } from "./chip.js";
export { Callout, EmptyState } from "./feedback.js";
export { FindingDetail } from "./finding.js";
export { Carousel } from "./carousel.js";
export { PhotoCarousel, type Photo } from "./photo-carousel.js";
export { DetailList, type Detail } from "./details.js";
export { CheckboxField, Field, SegmentedField, SelectField, TextField } from "./field.js";
export {
  ColumnMenu,
  FilterBar,
  FilterPills,
  HiddenParams,
  Pager,
  PanelRow,
  Pill,
  SearchForm,
  type ColumnFilter,
  type ColumnMenuSpec,
  type ColumnSort,
  type FilterPill,
} from "./listing.js";
export { LocalityAlternatives, SuggestedLocality, type SuggestedLocalityAction } from "./suggested-locality.js";
export { DataTable, type Align, type CellColumn, type TableColumn } from "./table.js";
export { Steps, Step } from "./steps.js";
export { Progress } from "./progress.js";
export { Tabs, type Tab } from "./tabs.js";
export {
  TaxonName,
  isItalicRank,
  PREFIX_QUALIFIERS,
  SUFFIX_QUALIFIERS,
  type TaxonNameProps,
  type TaxonQualifier,
} from "./taxon.js";
export { Term, type GlossarySlug } from "./term.js";
export { Absent, Meta, OrAbsent, PageHeader, Quiet } from "./text.js";
export { Combobox, PlaceFilterField, TaxonFilterField, type ComboboxChoice } from "./combobox.js";
export { PlaceEdit } from "./place-edit.js";
export { FlagChips } from "./flag-chips.js";
export { InlineEdit } from "./inline-edit.js";
