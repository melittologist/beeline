import type { Messages } from "../messages/index.js";
import { Tabs } from "./components/index.js";

/** Where each tab goes; the staff's lists of people, in order. */
export const PEOPLE_TABS = [
  { key: "people", href: "/people" },
  { key: "registrations", href: "/registrations" },
  { key: "unclaimed", href: "/unclaimed" },
] as const;

/**
 * The tabs between the staff's lists of people (beeline-dha8.2): everyone
 * Beeline knows, how they match their registrations, and the collectors it
 * doesn't know yet. Each page keeps its own address and heading, so the
 * menu needs only People.
 */
export function PeopleTabs({ m, current }: { m: Messages; current: (typeof PEOPLE_TABS)[number]["key"] }) {
  const t = m.people.tabs;
  return <Tabs label={t.label} tabs={PEOPLE_TABS.map((tab) => ({ href: tab.href, label: t[tab.key], current: tab.key === current }))} />;
}
