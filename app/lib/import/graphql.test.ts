import { describe, expect, it } from "vitest";
import {
  computeThrottleWaitMs,
  extractThrottleInfo,
  gql,
  parseRetryAfterMs,
  type AdminLike,
  type ThrottleStatus,
} from "./graphql";

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function fakeAdmin(responses: Array<Response | (() => Promise<Response>)>): { admin: AdminLike; calls: () => number } {
  let index = 0;
  return {
    admin: {
      graphql: async () => {
        const next = responses[Math.min(index, responses.length - 1)];
        index++;
        if (typeof next === "function") return next();
        return next;
      },
    },
    calls: () => index,
  };
}

const sleepRecorder = () => {
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms: number) => void sleeps.push(ms) };
};

describe("GraphQL cost-aware retry helpers", () => {
  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("0.5")).toBe(500);
    expect(parseRetryAfterMs("not-a-date")).toBeNull();
    const now = Date.parse("2027-01-01T00:00:00Z");
    expect(parseRetryAfterMs("Fri, 01 Jan 2027 00:00:05 GMT", now)).toBe(5000);
  });

  it("extracts throttle status and requested query cost", () => {
    const info = extractThrottleInfo({
      extensions: {
        cost: {
          requestedQueryCost: 120,
          throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 300, restoreRate: 50 },
        },
      },
    });
    expect(info).toEqual({
      requestedQueryCost: 120,
      status: { maximumAvailable: 2000, currentlyAvailable: 300, restoreRate: 50 },
    });
    expect(extractThrottleInfo({})).toBeNull();
  });

  it("computes a wait from the live bucket only when it cannot cover the next query", () => {
    const cached = {
      requestedQueryCost: 200,
      status: { maximumAvailable: 2000, currentlyAvailable: 100, restoreRate: 10 } satisfies ThrottleStatus,
    };
    expect(computeThrottleWaitMs(cached, { fallbackMs: 500, maxDelayMs: 15000 })).toBe(10000);
    expect(
      computeThrottleWaitMs(
        { requestedQueryCost: 50, status: { maximumAvailable: 2000, currentlyAvailable: 100, restoreRate: 10 } },
        { fallbackMs: 500, maxDelayMs: 15000 },
      ),
    ).toBe(0);
    // Without a live restore rate, fall back (clamped) rather than inventing a limit.
    expect(
      computeThrottleWaitMs(
        { requestedQueryCost: 50, status: { currentlyAvailable: 0, restoreRate: 0 } },
        { fallbackMs: 800, maxDelayMs: 15000 },
      ),
    ).toBe(800);
  });
});

describe("gql() cost-aware throttling", () => {
  it("returns data from a successful response", async () => {
    const { admin } = fakeAdmin([jsonResponse({ data: { shop: { name: "Acme" } } })]);
    await expect(gql(admin, "query { shop { name } }")).resolves.toEqual({ shop: { name: "Acme" } });
  });

  it("retries GraphQL THROTTLED errors with exponential backoff", async () => {
    const { admin, calls } = fakeAdmin([
      jsonResponse({
        errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
      }),
      jsonResponse({ data: { ok: true } }),
    ]);
    const { sleeps, sleep } = sleepRecorder();
    const data = await gql(admin, "query { ok }", undefined, { sleep, random: () => 0 });
    expect(data).toEqual({ ok: true });
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([500]);
  });

  it("respects Retry-After on HTTP 429 (as a floor over backoff)", async () => {
    const { admin, calls } = fakeAdmin([
      jsonResponse({}, { status: 429, headers: { "retry-after": "3" } }),
      jsonResponse({ data: { ok: true } }),
    ]);
    const { sleeps, sleep } = sleepRecorder();
    const data = await gql(admin, "query { ok }", undefined, { sleep, random: () => 0 });
    expect(data).toEqual({ ok: true });
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([3000]);
  });

  it("throws after exhausting retries", async () => {
    const throttle = jsonResponse({
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
    });
    const { admin, calls } = fakeAdmin([throttle, throttle, throttle]);
    const { sleeps, sleep } = sleepRecorder();
    await expect(
      gql(admin, "query { ok }", undefined, { sleep, maxAttempts: 2, random: () => 0 }),
    ).rejects.toThrow(/GraphQL request failed/);
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([500]);
  });

  it("adapts the next call using the live throttleStatus from the previous response", async () => {
    const { admin, calls } = fakeAdmin([
      jsonResponse({
        data: { first: true },
        extensions: {
          cost: {
            requestedQueryCost: 200,
            throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 100, restoreRate: 10 },
          },
        },
      }),
      jsonResponse({ data: { second: true } }),
    ]);
    const { sleeps, sleep } = sleepRecorder();
    await gql(admin, "query { first }", undefined, { sleep, random: () => 0 });
    expect(sleeps).toEqual([]);
    const second = await gql(admin, "query { second }", undefined, { sleep, random: () => 0 });
    expect(second).toEqual({ second: true });
    expect(calls()).toBe(2);
    expect(sleeps).toEqual([10000]);
  });

  it("retries thrown Shopify HttpThrottlingError shapes with Retry-After", async () => {
    let attempts = 0;
    const admin: AdminLike = {
      graphql: async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("Shopify is throttling requests"), {
            name: "HttpThrottlingError",
            response: {
              code: 429,
              statusText: "Too Many Requests",
              headers: { "retry-after": "2" },
              retryAfter: 2,
              body: {},
            },
          });
        }
        return jsonResponse({ data: { ok: true } });
      },
    };
    const { sleeps, sleep } = sleepRecorder();
    const data = await gql(admin, "query { ok }", undefined, { sleep, random: () => 0 });
    expect(data).toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  it("retries thrown GraphqlQueryError shapes carrying THROTTLED errors", async () => {
    let attempts = 0;
    const admin: AdminLike = {
      graphql: async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("Throttled"), {
            name: "GraphqlQueryError",
            body: {
              errors: { graphQLErrors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] },
              extensions: {
                cost: {
                  requestedQueryCost: 50,
                  throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 20, restoreRate: 10 },
                },
              },
            },
          });
        }
        return jsonResponse({ data: { ok: true } });
      },
    };
    const { sleeps, sleep } = sleepRecorder();
    const data = await gql(admin, "query { ok }", undefined, { sleep, random: () => 0 });
    expect(data).toEqual({ ok: true });
    expect(attempts).toBe(2);
    // Wait = max(backoff 500, bucket recovery for 50 points at 10/s = 3000ms).
    expect(sleeps).toEqual([3000]);
  });

  it("does not retry non-throttle GraphQL errors", async () => {
    const { admin, calls } = fakeAdmin([
      jsonResponse({ errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }] }),
    ]);
    const { sleeps, sleep } = sleepRecorder();
    await expect(gql(admin, "query { ok }", undefined, { sleep })).rejects.toThrow(/Access denied/);
    expect(calls()).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
