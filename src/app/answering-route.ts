import type { Context, HonoRequest } from "hono";
import { routePath } from "hono/route";

/**
 * Which route a request ended at, for a middleware that asks after `await
 * next()`: request timing, and the record of what an API key did.
 *
 * Hono numbers the routes a request matches, middlewares included, and runs
 * them in order; `routePath(c)` and `c.req.param()` read the one at
 * `c.req.routeIndex`. Until Hono 5 that index stayed at the last route that
 * ran. Hono 5 puts it back as each `next()` returns, so a middleware reads its
 * own pattern (`/*`) and none of the parameters. Hono's suggestion,
 * `routePath(c, -1)`, names the last route that matched, which may be a
 * catch-all that never ran. So the furthest index is kept here as Hono sets it.
 */
const furthest = new WeakMap<HonoRequest, number>();

/** Start keeping the furthest route. Call before `next()`; a second call for the same request changes nothing. */
export function rememberRoute(c: Context): void {
  const req = c.req;
  if (furthest.has(req)) return;
  let index = req.routeIndex;
  furthest.set(req, index);
  Object.defineProperty(req, "routeIndex", {
    configurable: true,
    enumerable: true,
    get: () => index,
    set: (next: number) => {
      index = next;
      if (next > furthest.get(req)!) furthest.set(req, next);
    },
  });
}

/** The pattern and parameters of the route the request ended at, which may be a middleware that answered it. */
export function answeringRoute(c: Context): { path: string; params: Record<string, string> } {
  const here = c.req.routeIndex;
  c.req.routeIndex = furthest.get(c.req) ?? here;
  try {
    return { path: routePath(c), params: c.req.param() };
  } finally {
    c.req.routeIndex = here;
  }
}
