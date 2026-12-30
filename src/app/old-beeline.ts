import type { Env, Hono, MiddlewareHandler } from "hono";

/**
 * Where the old Beeline runs from cutover (beeline-83b8.12). New Beeline takes
 * melittologist.org on 3 November 2026, and the old system moves here and
 * keeps running, its volunteer determination screens open, until it closes.
 * Andony told volunteers on 4 November that it closes on 31 December 2026, and
 * no page here offers it any more, but it stays up and goes on taking
 * determinations after that, probably through February 2027 (Peter,
 * 2026-12-30, beeline-t3c6). What volunteers enter there comes into this store by
 * another route (beeline-c43w).
 *
 * Everything in this file is temporary, and goes when the old Beeline does.
 */
export const OLD_BEELINE_ORIGIN = "https://old.melittologist.org";

/**
 * The old interface's own pages (its client/src/Main.jsx), none of which this
 * app uses, so a bookmark to one is sent to the same page on the old
 * Beeline's new address. `/determinations` is missing on purpose: it is this
 * app's own page, so a volunteer who bookmarked the old one lands on the
 * sign-in page here.
 */
export const OLD_BEELINE_PAGES = [
  "/volunteerLogin",
  "/adminLogin",
  "/dashboard",
  "/tasks",
  "/datasets",
  "/scripts",
  "/admin",
] as const;

/**
 * Registered ahead of the session gate, since nobody arriving from an old
 * bookmark is signed in here. The target's origin is fixed and its path is one
 * of the routes above, so nothing a visitor writes can send them elsewhere.
 * Temporary redirects (302, and 307 for the API, which keeps the method and
 * body), because the old Beeline goes away.
 */
export function registerOldBeelineRedirects<E extends Env>(
  app: Hono<E>,
  /**
   * Refuses a request that carries credentials (`refuseStrayCredentials`,
   * src/app/api.ts). Passed in, never imported: the API imports the
   * store, which a browser cannot load, and importing it here broke the
   * deploy on 2026-11-13 (beeline-r0fq), when the message catalogue, which is
   * in the browser bundle, still imported this module.
   */
  refuseStrayCredentials: MiddlewareHandler,
): void {
  const target = (url: string) => {
    const { pathname, search } = new URL(url);
    return `${OLD_BEELINE_ORIGIN}${pathname}${search}`;
  };
  // A request carrying credentials is refused and never redirected, so an API
  // key sent to the wrong path is not passed on to the old Beeline's server
  // (src/app/api.ts).
  for (const page of OLD_BEELINE_PAGES) {
    app.get(page, refuseStrayCredentials, (c) => c.redirect(target(c.req.url), 302));
  }
  // The old interface's API, should anything still call it here.
  app.all("/api/*", refuseStrayCredentials, (c) => c.redirect(target(c.req.url), 307));
}
