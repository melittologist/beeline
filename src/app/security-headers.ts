import { INAT_PHOTO_HOSTS } from "./inat-photo.js";
import { secureHeaders } from "hono/secure-headers";

/** The one page that frames another site, and the one site it may frame (beeline-2zej.1.12). */
export const CALENDAR_PATH = "/calendar";
export const CALENDAR_FRAME_ORIGIN = "https://calendar.google.com";

/**
 * Security headers on every response, from one place (beeline-m9o) — the
 * way the session gate covers every route: registered first in createApp, so
 * a route cannot be added without them, error pages and static files
 * included.
 *
 * The policy is what the app actually loads, stated narrowly:
 * - scripts: the one Vite-built island bundle, same-origin. No inline script
 *   and no inline handlers anywhere; the `application/json` data block on
 *   /determinations is not script and CSP does not apply to it.
 * - styles: same-origin stylesheets (tokens.css included). Inline `style=`
 *   attributes are allowed through `style-src-attr` alone — the /design pages
 *   and the static error page use them (Peter, 2026-10-03) — and inline
 *   `<style>` elements stay forbidden, since nothing uses one.
 * - images: same-origin, plus iNaturalist's static host (the account menu's
 *   avatar, `inat_sign_in.icon_url`, and all-rights-reserved photos of
 *   pinned specimens) and its open-data bucket (openly licensed photos,
 *   beeline-xydp). Pinned to the hosts rather than `https:`.
 * - connections: the islands fetch only same-origin JSON.
 * - forms: same-origin only. Sign-in starts from a link, not a form, so the
 *   redirect to iNaturalist is a top-level navigation `form-action` does not
 *   govern.
 * - frames: none, except that the calendar page (CALENDAR_PATH) may frame
 *   Google Calendar. The directive's value is chosen per request, so every
 *   other page still answers `frame-src 'none'`.
 * - framing: nobody, which `frame-ancestors` says and the old
 *   X-Frame-Options header repeats for browsers that predate it.
 *
 * Referrer-Policy is NOT hono's `no-referrer`: the error page's way back
 * reads the Referer of a same-site page that linked there (errorResponse in
 * server.tsx), so the full URL is kept same-origin and only the origin goes
 * elsewhere.
 *
 * HSTS is left off in development, where the app runs over plain http.
 */
export function securityHeaders(environment: string) {
  return secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      styleSrcAttr: ["'unsafe-inline'"],
      imgSrc: ["'self'", ...INAT_PHOTO_HOSTS.map((host) => `https://${host}`)],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      formAction: ["'self'"],
      frameSrc: [(c) => (c.req.path === CALENDAR_PATH ? CALENDAR_FRAME_ORIGIN : "'none'")],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      objectSrc: ["'none'"],
    },
    xFrameOptions: "DENY",
    referrerPolicy: "strict-origin-when-cross-origin",
    strictTransportSecurity: environment === "development" ? false : "max-age=15552000; includeSubDomains",
  });
}
