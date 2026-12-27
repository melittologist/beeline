import { Hono, type MiddlewareHandler } from "hono";
import { describe, expect, test } from "vitest";
import { answeringRoute, rememberRoute } from "../src/app/answering-route.js";

/** What the outermost middleware sees after the request, for an app with the shapes the real one has. */
async function seen(path: string) {
  const heard: unknown[] = [];
  const outer: MiddlewareHandler = async (c, next) => {
    rememberRoute(c);
    await next();
    heard.push(answeringRoute(c), c.req.routeIndex);
  };
  const a = new Hono();
  a.use(outer);
  // A second middleware that asks too, as the API's does inside request timing.
  a.use(outer);
  a.use("/closed/*", async (c) => c.text("no", 403));
  a.get("/closed/:id", (c) => c.text("never"));
  a.get("/samples/:id", (c) => c.text("ok"));
  a.get("/passed/:first", (_c, next) => next());
  a.get("/passed/:second", (c) => c.text("ok"));
  a.get("/broken/:id", () => {
    throw new Error("broken");
  });
  a.onError((_err, c) => c.text("failed", 500));
  const sub = new Hono();
  sub.post("/people/:id/expert", (c) => c.text("ok"));
  sub.all("*", (c) => c.text("none", 404));
  a.route("/api/v1", sub);
  // Matches everything and is never reached by an address answered above.
  a.use("*", (_c, next) => next());
  await a.request(path, path.startsWith("/api") ? { method: "POST" } : {});
  // Both middlewares are told the same, and each still finds its own place afterwards.
  expect(heard).toHaveLength(4);
  expect(heard[2]).toEqual(heard[0]);
  expect([heard[3], heard[1]]).toEqual([0, 1]);
  return heard[0];
}

describe("the route a request ended at", () => {
  test("is the one that answered, with its parameters, not a catch-all that matched after it", async () => {
    expect(await seen("/samples/72")).toEqual({ path: "/samples/:id", params: { id: "72" } });
    expect(await seen("/api/v1/people/5/expert")).toEqual({ path: "/api/v1/people/:id/expert", params: { id: "5" } });
    expect(await seen("/api/v1/nothing")).toMatchObject({ path: "/api/v1/*" });
  });

  test("is the middleware that refused, the later route where one passed, and the handler that threw", async () => {
    expect(await seen("/closed/72")).toMatchObject({ path: "/closed/*" });
    expect(await seen("/passed/72")).toEqual({ path: "/passed/:second", params: { second: "72" } });
    expect(await seen("/broken/72")).toEqual({ path: "/broken/:id", params: { id: "72" } });
  });
});
