import type { Messages } from "../messages/index.js";
import { NOMENCLATURE } from "../taxonomy.js";
import { PLANTS_TAB } from "../nomenclature-plants.js";
import { Tabs } from "./components/index.js";

/** Where each tab goes: the animals' names are the default, the plants' are beside them. */
export const NOMENCLATURE_TABS = [
  { key: "animals", href: NOMENCLATURE },
  { key: "plants", href: PLANTS_TAB },
] as const;

/**
 * The tabs between the two kinds of names (beeline-dha8.1). Both pages are
 * titled Nomenclature; each has its own lede. A name's own page has no tabs.
 */
export function NomenclatureTabs({ m, current }: { m: Messages; current: (typeof NOMENCLATURE_TABS)[number]["key"] }) {
  const t = m.taxonomy.tabs;
  return <Tabs label={t.label} tabs={NOMENCLATURE_TABS.map((tab) => ({ href: tab.href, label: t[tab.key], current: tab.key === current }))} />;
}
