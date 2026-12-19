/**
 * Signing in to Ecdysis, for the two reads that need it: the record download
 * (src/fetch-ecdysis.ts) and, since Ecdysis turned on Symbiota's site-wide
 * CAPTCHA (beeline-p3gc, December 2026), the taxonomy export
 * (src/fetch-ecdysis-taxonomy.ts).
 *
 * The CAPTCHA (`ENABLE_GLOBAL_CAPTCHA` in Symbiota's config/symbbase.php,
 * new in 3.4.17) sends a visitor who is neither signed in nor past it to
 * `/profile/index.php`, from every page outside `/profile/`. A signed-in
 * session skips it. The v2 API is not behind it.
 *
 * Kept apart from fetch-ecdysis.ts so that the taxonomy fetch, which runs in
 * a child process of its own, does not load DuckDB with it.
 */

export interface EcdysisCredentials {
  username: string;
  password: string;
}

export const ECDYSIS_LOGIN_URL = "https://ecdysis.org/profile/index.php";
export const ECDYSIS_USER_AGENT = "beeline (https://github.com/melittologist/beeline)";

/** A response's cookies as one Cookie header: Symbiota's session is a cookie set on the login reply. */
function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";", 1)[0]!.trim())
    .filter((c) => c.includes("="))
    .join("; ");
}

/**
 * Sign in, and give back the session as a Cookie header. Throws, saying
 * nothing of the credentials, when no session cookie comes back.
 *
 * The login form has no CSRF token; its username field is `login` and the
 * submit is `action=login` (beeatlas, verified 2026-06-24). The reply is a
 * redirect carrying the session cookie, so it is not followed. A refused
 * sign-in still sets a cookie, for a session that is not signed in, so
 * whatever is asked next is the test of whether it worked.
 */
export async function signInToEcdysis(f: typeof fetch, credentials: EcdysisCredentials, signal: AbortSignal): Promise<string> {
  const login = await f(ECDYSIS_LOGIN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": ECDYSIS_USER_AGENT },
    body: new URLSearchParams({ login: credentials.username, password: credentials.password, action: "login", remember: "0" }),
    redirect: "manual",
    signal,
  });
  const cookie = cookieHeader(login);
  if (cookie === "") throw new Error(`Ecdysis sign-in set no session cookie (answered ${login.status})`);
  return cookie;
}

/** Whether a response not followed (`redirect: "manual"`) sends the reader to Ecdysis's sign-in page, as its CAPTCHA does. */
export function sentToSignIn(res: Response): boolean {
  return res.status >= 300 && res.status < 400 && (res.headers.get("location") ?? "").includes("/profile/index.php");
}
