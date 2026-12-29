import type { Child } from "hono/jsx";
import type { Messages } from "../messages/index.js";
import type { CreditedSource } from "../messages/en.js";
import type { Session } from "../session.js";
import type { Acting } from "../acting.js";
import { AlertIcon, FeedbackIcon, MenuIcon, PersonIcon } from "./icons.js";

export interface PageEnv {
  /** Stamp appended to stylesheet URLs so a CSS change is not cached past it. */
  styleVersion: string;
  /** Non-production instances announce themselves (beeline-2u8). */
  environment: "development" | "sandbox" | "production";
  /** URL of the built islands bundle, or null when it hasn't been built. */
  islandsSrc: string | null;
  session: Session;
  /** Whether this session may see the admin surface (/jobs, beeline-6va). */
  admin: boolean;
  /** Whether they may open the People list: staff, and anyone who leads a program. */
  opensPeople: boolean;
  /**
   * Whether a job has something wrong (src/app/job-trouble.ts): an alert
   * beside "Admin" in the menu and a mark on the menu's button, for admins,
   * who are the only ones with an Admin link (beeline-222u). The admin page
   * carries the same alert beside its link to Jobs (beeline-dha8.3).
   */
  jobsFailing: boolean;
  /** Whether the account menu links to /keys: staff, and anyone who has made a key (src/app/server.tsx). */
  keysLink: boolean;
  /**
   * Whose records `mine` means, and everyone this session could switch to
   * (beeline-oyl). Empty for almost everybody: a grant is a staff decision
   * about a household.
   */
  acting: Acting;
  /** The header's "Send feedback" panel; null when no address is configured. */
  feedback: Feedback | null;
  m: Messages;
}

/**
 * What the "Send feedback" panel offers. A mailto link does nothing useful on
 * a computer with no mail program (Windows offers to install one), so the
 * address and the page details are also shown, to copy into any email
 * (GitHub #497).
 */
export interface Feedback {
  /** The mailto link, already carrying the page, the time, the browser and the session. */
  href: string;
  /** The address the link writes to: one, or a comma-separated list. */
  address: string;
  /** The lines of the email body that say where the person was. */
  details: string;
}

/**
 * The stylesheets, in cascade order. Split by concern so a design change
 * lands in one obvious file; served statically rather than bundled so that
 * `pnpm app:dev` picks up a CSS edit without restarting the server.
 */
const STYLESHEETS = ["/tokens.css", "/static/elements.css", "/static/layout.css", "/static/components.css"];

/** Stylesheet URL with the cache-busting stamp attached. */
const versioned = (href: string, version: string) => `${href}${href.includes("?") ? "&" : "?"}v=${version}`;

/**
 * The header nav: the page that explains the process, the records people
 * work through, and the page where volunteers identify their own specimens.
 * "How Beeline works" is here rather than in the menu at Andony's request
 * (gh-262), and "Identify specimens" at Caleb's (email, 2026-11-16):
 * entering determinations is one of the main things a volunteer comes to do,
 * and a link on every page says so without anyone opening a menu.
 * Rendered twice — inline on wide screens, in the hamburger menu on narrow ones.
 */
function NavLinks({ m }: { m: Messages }) {
  return (
    <>
      <a href="/how-it-works">{m.layout.nav.howItWorks}</a>
      <a href="/samples">{m.layout.nav.samples}</a>
      <a href="/specimens">{m.layout.nav.specimens}</a>
      <a href="/determinations">{m.layout.nav.identify}</a>
    </>
  );
}

/**
 * Everything else a person can open — reference pages and staff tools — in
 * the menu left of the brand, grouped by what it is for rather than by who
 * may use it (beeline-45v.5). Each item is still shown only to whoever may
 * open it. Never the account menu: that one is about the person signed in.
 */
function MoreLinks({ m, admin, opensPeople, jobsFailing }: { m: Messages; admin: boolean; opensPeople: boolean; jobsFailing: boolean }) {
  return (
    <nav class="menu-section" aria-label={m.layout.more}>
      {[
        { href: "/calendar", label: m.layout.nav.calendar, shown: true },
        { href: "/glossary", label: m.layout.nav.glossary, shown: true },
        { href: "/nomenclature", label: m.layout.nav.nomenclature, shown: true },
        { href: "/programs", label: m.layout.nav.programs, shown: true },
        // Staff's, because its counts are of every sample (src/app/areas.ts).
        { href: "/areas", label: m.layout.nav.areas, shown: admin },
        // Registrations and Unknown collectors are tabs of People (beeline-dha8.2).
        { href: "/people", label: m.layout.nav.people, shown: opensPeople },
        { href: "/print-runs", label: m.layout.nav.printRuns, shown: admin },
        { href: "/exports", label: m.layout.nav.exports, shown: admin },
        // Edited copies of the specimens download, compared before they are applied; staff's, like the link on /specimens.
        { href: "/specimens/upload", label: m.layout.nav.uploads, shown: admin },
        // Jobs and Design are linked from the admin page rather than the menu (beeline-dha8.3).
        { href: "/beeline-admin", label: m.layout.nav.admin, shown: admin },
      ]
        .filter((link) => link.shown)
        // Alphabetical by the words on screen, so a renamed or translated
        // label keeps its place rather than the order this list is typed in.
        .sort((a, b) => a.label.localeCompare(b.label, m.locale))
        .map((link) =>
          link.href === "/beeline-admin" && jobsFailing ? (
            <a href={link.href} class="menu-alert">
              {link.label} <AlertIcon />
              <span class="visually-hidden">{m.layout.jobsFailing}</span>
            </a>
          ) : (
            <a href={link.href}>{link.label}</a>
          ),
        )}
    </nav>
  );
}

/**
 * The site footer: where Beeline's code is, and credit for the outside data
 * the pages show, on every page, as several of the licences ask wherever the
 * data appears.
 */
function SiteFooter({ m }: { m: Messages }) {
  const c = m.layout.credits;
  const list = (sources: readonly CreditedSource[]) =>
    sources.map((s, i) => (
      <>
        {i > 0 ? ", " : ""}
        <a href={s.href}>{s.name}</a>
        {s.terms === undefined ? null : (
          <>
            {" ("}
            {s.termsHref === undefined ? s.terms : <a href={s.termsHref}>{s.terms}</a>}
            {")"}
          </>
        )}
      </>
    ));
  return (
    <footer class="site-footer">
      <p>
        {c.source.lead} <a href={c.source.href}>{c.source.label}</a>.
      </p>
      <p>
        {c.observations}: {list(c.observationSources)}.
      </p>
      <p>
        {c.records}: {list(c.recordSources)}.
      </p>
      <p>
        {c.places}: {list(c.placeSources)}.
      </p>
      <p>
        {c.elevations}: {list(c.elevationSources)}.
      </p>
    </footer>
  );
}

/**
 * Any instance that is not production says so (beeline-2u8). The sandbox
 * also says where Beeline now is, since a decision made there is not kept.
 */
function EnvBanner({ environment, m }: { environment: PageEnv["environment"]; m: Messages }) {
  if (environment === "production") return null;
  return <div class="env-banner">{environment === "sandbox" ? m.layout.sandboxBanner : m.layout.envBanner(environment)}</div>;
}

/**
 * The pages that exist before a session does — the sign-in door and the
 * pending-approval holding page. Same head and same environment banner as
 * the app proper (beeline-2u8 asks for the banner on the front door
 * specifically: a volunteer must not mistake a sandbox for the real thing
 * *before* signing in either), minus every piece of chrome that needs a
 * session.
 */
export function PublicPage(props: {
  environment: PageEnv["environment"];
  m: Messages;
  title: string;
  styleVersion?: string;
  children?: Child;
}) {
  const { m } = props;
  return (
    <html lang={m.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{m.layout.pageTitle(props.title)}</title>
        {STYLESHEETS.map((href) => (
          <link rel="stylesheet" href={versioned(href, props.styleVersion ?? "0")} />
        ))}
      </head>
      <body>
        <EnvBanner environment={props.environment} m={m} />
        <main>{props.children}</main>
        <SiteFooter m={m} />
      </body>
    </html>
  );
}

export function Layout(props: {
  env: PageEnv;
  title: string;
  /** Extra stylesheets for this page only — /design's proofing chrome. */
  stylesheets?: readonly string[];
  children?: Child;
}) {
  const { env, title } = props;
  const { m, session } = env;
  return (
    <html lang={m.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* No search engine has any business here: every page is private. */}
        <meta name="robots" content="noindex" />
        <title>{m.layout.pageTitle(title)}</title>
        {[...STYLESHEETS, ...(props.stylesheets ?? [])].map((href) => (
          <link rel="stylesheet" href={versioned(href, env.styleVersion)} />
        ))}
        {env.islandsSrc && <script type="module" src={env.islandsSrc}></script>}
      </head>
      <body>
        <EnvBanner environment={env.environment} m={m} />
        {/* Acting for someone changes what every "my samples" surface means,
            so it is stated at the top of every page rather than tucked into
            the menu that switched it on (beeline-oyl). */}
        {env.acting.actingFor !== null && env.acting.impersonating && (
          // Impersonation (beeline-jjt): the one thing on the page that is not
          // what the volunteer sees, so it says so, and says it is read-only.
          <div class="acting-banner impersonating">
            <span>{m.layout.impersonating.banner(env.acting.actingFor.name)}</span>
            <form method="post" action="/impersonation/stop">
              <button>{m.layout.impersonating.stop}</button>
            </form>
          </div>
        )}
        {env.acting.actingFor !== null && !env.acting.impersonating && (
          <div class="acting-banner">
            <span>{m.layout.acting.banner(env.acting.actingFor.name)}</span>
            <form method="post" action="/acting/stop">
              <button>{m.layout.acting.stop}</button>
            </form>
          </div>
        )}
        {/* The dropdowns are <details> so they work with no JavaScript at all;
            the islands bundle adds outside-click/Escape dismissal on top. */}
        <header>
          {/* The alert beside "Admin" is inside a closed menu, so the button
              that opens it carries a mark too, and says why. */}
          <details class={env.admin && env.jobsFailing ? "menu nav-menu has-alert" : "menu nav-menu"}>
            <summary
              aria-label={env.admin && env.jobsFailing ? `${m.layout.menu}: ${m.layout.jobsFailing}` : m.layout.menu}
              title={env.admin && env.jobsFailing ? `${m.layout.menu}: ${m.layout.jobsFailing}` : m.layout.menu}
            >
              <MenuIcon />
            </summary>
            <div class="menu-panel">
              {/* The inline nav is hidden on a narrow screen, so the records
                  come along here; on a wide one they stay in the header. */}
              <nav class="menu-section nav-records" aria-label={m.layout.records}>
                <NavLinks m={m} />
              </nav>
              <MoreLinks m={m} admin={env.admin} opensPeople={env.opensPeople} jobsFailing={env.jobsFailing} />
            </div>
          </details>
          {/* The brand and the nav share a baseline: the header centres its
              items, and centring a title-sized word beside label-sized links
              puts their baselines at different heights. */}
          <div class="header-title">
            <a href="/" class="brand">
              {m.brand}
            </a>
            <nav class="nav-inline">
              <NavLinks m={m} />
            </nav>
          </div>
          {/* In the header itself, never in a menu: the one thing a person
              who has hit something wrong must not have to hunt for. */}
          {env.feedback !== null && (
            <details class="menu feedback-menu">
              <summary class="feedback-link">
                <FeedbackIcon />
                <span>{m.layout.feedback.label}</span>
              </summary>
              <div class="menu-panel feedback-panel">
                {/* Most computers have a mail program, so the email is the
                    panel's one action; copying is for those that don't. */}
                <p>{m.layout.feedback.lead}</p>
                <a class="button feedback-mail" href={env.feedback.href}>
                  {m.layout.feedback.openMail}
                </a>
                <p>{m.layout.feedback.fallback}</p>
                <div class="feedback-copy">
                  <label for="feedback-address">{m.layout.feedback.addressLabel}</label>
                  <input id="feedback-address" readonly value={env.feedback.address} />
                  {/* Shown by the islands bundle, which does the copying; without it the text is there to select. */}
                  <button type="button" class="outlined" hidden data-copy="feedback-address" data-copied={m.layout.feedback.copied} data-failed={m.layout.feedback.copyFailed}>
                    {m.layout.feedback.copy}
                  </button>
                </div>
                <div class="feedback-copy">
                  <label for="feedback-details">{m.layout.feedback.detailsLabel}</label>
                  <textarea id="feedback-details" readonly rows={env.feedback.details.split("\n").length}>
                    {env.feedback.details}
                  </textarea>
                  <button type="button" class="outlined" hidden data-copy="feedback-details" data-copied={m.layout.feedback.copied} data-failed={m.layout.feedback.copyFailed}>
                    {m.layout.feedback.copy}
                  </button>
                </div>
              </div>
            </details>
          )}
          {/* The account menu is about the person signed in — who they are,
              who they act for, signing out — and never a place to find pages. */}
          <details class="menu account-menu">
            <summary aria-label={m.layout.account(session.login)} title={m.layout.account(session.login)}>
              {session.iconUrl !== null ? <img class="avatar" src={session.iconUrl} alt="" /> : <PersonIcon />}
            </summary>
            <div class="menu-panel">
              <div class="menu-identity">{session.login}</div>
              {env.acting.canActFor.length > 0 && (
                <div class="menu-section">
                  <div class="menu-heading">{m.layout.acting.start}</div>
                  {env.acting.canActFor.map((person) => (
                    <form method="post" action="/acting">
                      <input type="hidden" name="person" value={String(person.personId)} />
                      <button>{m.layout.acting.startFor(person.name)}</button>
                    </form>
                  ))}
                </div>
              )}
              {/* Everyone signed in: anyone may make a read key, and a person who has lost staff rights can still revoke the others (beeline-pnqr.2, beeline-pnqr.9). */}
              {env.keysLink && (
                <div class="menu-section">
                  <a href="/keys">{m.layout.apiKeys}</a>
                </div>
              )}
              {session.stub === true ? (
                // A dev-login session has no cookie behind it to end.
                <div class="menu-identity">{m.layout.devSession}</div>
              ) : (
                <form method="post" action="/auth/logout">
                  <button>{m.layout.signOut}</button>
                </form>
              )}
            </div>
          </details>
        </header>
        <main>{props.children}</main>
        <SiteFooter m={m} />
      </body>
    </html>
  );
}
