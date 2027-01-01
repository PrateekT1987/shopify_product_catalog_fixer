/**
 * GraphQL documents for catalog import. GraphQL Admin API only, 2026-10.
 * Field names verified against the current schema; products -> variants and
 * products -> media are the only nested connections (bulk limit: 5 total).
 *
 * `gql()` is cost-aware: it reads `extensions.cost.throttleStatus` from every
 * response, adapts before the next call using that live status (never a
 * hard-coded rate limit), retries GraphQL THROTTLED errors and HTTP 429s with
 * exponential backoff + jitter, and honours `Retry-After`.
 */
import { logger } from "../logger";

export const PRODUCTS_BULK_QUERY = `#graphql
  {
    products {
      edges {
        node {
          id
          title
          handle
          status
          description
          productType
          vendor
          tags
          updatedAt
          seo { title description }
          variants {
            edges {
              node {
                id
                title
                sku
              }
            }
          }
          media {
            edges {
              node {
                ... on MediaImage {
                  id
                  image { url width height alt }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const CURRENT_BULK_OPERATION = `#graphql
  {
    currentBulkOperation {
      id
      status
      objectCount
      url
      errorCode
    }
  }
`;

export const RUN_BULK_QUERY = `#graphql
  mutation RunBulkQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }
`;

/** Single product fetch for webhook-driven sync (create/update). */
export const PRODUCT_BY_ID = `#graphql
  query ProductById($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      status
      description
      productType
      vendor
      tags
      updatedAt
      seo { title description }
      variants(first: 100) {
        nodes { id title sku }
      }
      media(first: 25) {
        nodes {
          ... on MediaImage {
            id
            image { url width height alt }
          }
        }
      }
    }
  }
`;

/** Structural type for the admin GraphQL client (authenticated per shop). */
export type AdminLike = {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
};

export interface ThrottleStatus {
  maximumAvailable?: number;
  currentlyAvailable?: number;
  restoreRate?: number;
}

export interface GqlRetryOptions {
  /** Total attempts including the first call. Default 4 (3 retries). */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface GraphQLErrorLike {
  message?: string;
  extensions?: { code?: string; [key: string]: unknown };
}

interface GraphQLBody {
  data?: Record<string, unknown>;
  errors?: GraphQLErrorLike[] | { graphQLErrors?: GraphQLErrorLike[] };
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      actualQueryCost?: number;
      throttleStatus?: ThrottleStatus;
    };
  };
}

interface CachedThrottle {
  status: ThrottleStatus;
  requestedQueryCost?: number;
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 15_000;

const throttleCache = new WeakMap<object, CachedThrottle>();

const defaultSleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Parse an HTTP `Retry-After` value (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.ceil(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

/** Read `extensions.cost` / `throttleStatus` from a response body. */
export function extractThrottleInfo(body: unknown): CachedThrottle | null {
  if (!body || typeof body !== "object") return null;
  const cost = (body as GraphQLBody).extensions?.cost;
  const raw = cost?.throttleStatus;
  if (!raw || typeof raw !== "object") return null;
  const status: ThrottleStatus = {};
  const maximumAvailable = finiteNumber(raw.maximumAvailable);
  const currentlyAvailable = finiteNumber(raw.currentlyAvailable);
  const restoreRate = finiteNumber(raw.restoreRate);
  if (maximumAvailable !== undefined) status.maximumAvailable = maximumAvailable;
  if (currentlyAvailable !== undefined) status.currentlyAvailable = currentlyAvailable;
  if (restoreRate !== undefined) status.restoreRate = restoreRate;
  const requestedQueryCost = finiteNumber(cost?.requestedQueryCost);
  return { status, ...(requestedQueryCost !== undefined ? { requestedQueryCost } : {}) };
}

/**
 * Estimate how long to wait for the live throttle bucket to recover enough
 * points for the next query. Uses only the status Shopify returned.
 */
export function computeThrottleWaitMs(
  cached: CachedThrottle,
  opts: { fallbackMs: number; maxDelayMs: number },
): number {
  const { status } = cached;
  const available = status.currentlyAvailable ?? 0;
  const restoreRate = status.restoreRate ?? 0;
  const maximum = status.maximumAvailable ?? 0;
  const requested = cached.requestedQueryCost ?? (maximum > 0 ? Math.min(100, maximum * 0.05) : 50);
  const target = Math.max(1, requested);
  if (available >= target) return 0;
  if (restoreRate <= 0) return clamp(opts.fallbackMs, 0, opts.maxDelayMs);
  const wait = Math.ceil(((target - available) / restoreRate) * 1000);
  return clamp(wait, 0, opts.maxDelayMs);
}

function backoffDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number, random: () => number): number {
  const exponential = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const jitter = Math.floor(random() * exponential * 0.5);
  return Math.min(maxDelayMs, exponential + jitter);
}

function bodyErrors(body: GraphQLBody | undefined): GraphQLErrorLike[] {
  if (!body) return [];
  if (Array.isArray(body.errors)) return body.errors;
  if (body.errors && Array.isArray(body.errors.graphQLErrors)) return body.errors.graphQLErrors;
  return [];
}

export function isThrottledGraphQLError(error: GraphQLErrorLike): boolean {
  const code = error.extensions?.code;
  if (typeof code === "string" && code.toUpperCase() === "THROTTLED") return true;
  return typeof error.message === "string" && /throttl/i.test(error.message);
}

function errorsMessage(errors: GraphQLErrorLike[], fallback: string): string {
  const messages = errors
    .map((e) => (typeof e.message === "string" ? e.message : ""))
    .filter(Boolean)
    .join("; ");
  return messages || fallback;
}

function rememberThrottle(admin: AdminLike, info: CachedThrottle | null): void {
  if (typeof admin !== "object" || admin === null) return;
  if (!info) {
    // Do not keep a stale low-bucket reading when a response omits cost data.
    throttleCache.delete(admin);
    return;
  }
  throttleCache.set(admin, info);
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  if (typeof headers === "object") {
    const record = headers as Record<string, unknown>;
    const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
    if (key) {
      const value = record[key];
      return Array.isArray(value) ? String(value[0] ?? "") : value == null ? null : String(value);
    }
  }
  return null;
}

interface ThrownThrottleInfo {
  retryAfterMs: number | null;
  cached: CachedThrottle | null;
  errors: GraphQLErrorLike[];
  message: string;
}

/** Classify a thrown Shopify admin GraphQL error for throttling retries. */
function classifyThrownError(error: unknown): { throttle: ThrownThrottleInfo | null; errors: GraphQLErrorLike[] } {
  if (!error || typeof error !== "object") return { throttle: null, errors: [] };
  const err = error as {
    name?: string;
    message?: string;
    body?: GraphQLBody;
    headers?: unknown;
    response?: { code?: number; retryAfter?: number; body?: GraphQLBody; headers?: unknown };
  };
  const body = err.body ?? err.response?.body;
  const cached = extractThrottleInfo(body);
  const errors = bodyErrors(body);
  const code = err.response?.code;
  const throttledByBody = errors.some(isThrottledGraphQLError);
  const throttledByName = err.name === "HttpThrottlingError" || err.name === "HttpMaxRetriesError";
  const throttledByMessage = typeof err.message === "string" && /throttl/i.test(err.message);
  if (code !== 429 && !throttledByBody && !throttledByName && !throttledByMessage) {
    return { throttle: null, errors };
  }
  let retryAfterMs: number | null =
    parseRetryAfterMs(headerValue(err.headers ?? err.response?.headers, "retry-after")) ??
    parseRetryAfterMs(headerValue(body as { headers?: unknown } | undefined, "retry-after"));
  if (retryAfterMs === null && typeof err.response?.retryAfter === "number" && Number.isFinite(err.response.retryAfter)) {
    retryAfterMs = Math.max(0, Math.ceil(err.response.retryAfter * 1000));
  }
  return {
    throttle: {
      retryAfterMs,
      cached,
      errors,
      message: typeof err.message === "string" ? err.message : "throttled",
    },
    errors,
  };
}

function retryDelay(args: {
  attempt: number;
  retryAfterMs: number | null;
  cached: CachedThrottle | null;
  baseDelayMs: number;
  maxDelayMs: number;
  random: () => number;
}): number {
  const backoff = backoffDelayMs(args.attempt, args.baseDelayMs, args.maxDelayMs, args.random);
  if (args.retryAfterMs !== null) {
    // Respect Shopify's Retry-After as a floor, and never wait less than our
    // own backoff+jitter.
    return Math.max(args.retryAfterMs, backoff);
  }
  if (args.cached) {
    const costWait = computeThrottleWaitMs(args.cached, {
      fallbackMs: backoff,
      maxDelayMs: args.maxDelayMs,
    });
    return Math.max(backoff, costWait);
  }
  return backoff;
}

type AttemptOutcome =
  | { kind: "success"; data: Record<string, unknown> }
  | { kind: "retry"; waitMs: number; reason: string }
  | { kind: "error"; error: Error };

async function attemptGql(
  admin: AdminLike,
  query: string,
  variables: Record<string, unknown> | undefined,
  opts: {
    attempt: number;
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    random: () => number;
  },
): Promise<AttemptOutcome> {
  const graphqlOptions = variables ? { variables } : undefined;
  try {
    const response = await admin.graphql(query, graphqlOptions);
    const retryAfterHeader = response.headers?.get?.("retry-after") ?? null;
    if (response.status === 429) {
      if (opts.attempt < opts.maxAttempts) {
        return {
          kind: "retry",
          waitMs: retryDelay({
            attempt: opts.attempt,
            retryAfterMs: parseRetryAfterMs(retryAfterHeader),
            cached: null,
            baseDelayMs: opts.baseDelayMs,
            maxDelayMs: opts.maxDelayMs,
            random: opts.random,
          }),
          reason: "http_429",
        };
      }
      return { kind: "error", error: new Error("GraphQL request failed: throttled (HTTP 429)") };
    }

    let body: GraphQLBody & { headers?: unknown };
    try {
      body = (await response.json()) as GraphQLBody & { headers?: unknown };
    } catch {
      return {
        kind: "error",
        error: new Error(`GraphQL request failed: HTTP ${response.status} with an invalid JSON body`),
      };
    }

    const throttle = extractThrottleInfo(body);
    rememberThrottle(admin, throttle);
    const errors = bodyErrors(body);

    if (!response.ok) {
      if (response.status === 429 && opts.attempt < opts.maxAttempts) {
        return {
          kind: "retry",
          waitMs: retryDelay({
            attempt: opts.attempt,
            retryAfterMs: parseRetryAfterMs(retryAfterHeader ?? headerValue(body.headers, "retry-after")),
            cached: throttle,
            baseDelayMs: opts.baseDelayMs,
            maxDelayMs: opts.maxDelayMs,
            random: opts.random,
          }),
          reason: "http_429",
        };
      }
      return {
        kind: "error",
        error: new Error(`GraphQL request failed: ${errorsMessage(errors, `HTTP ${response.status}`)}`),
      };
    }

    if (errors.some(isThrottledGraphQLError)) {
      if (opts.attempt < opts.maxAttempts) {
        return {
          kind: "retry",
          waitMs: retryDelay({
            attempt: opts.attempt,
            retryAfterMs: parseRetryAfterMs(retryAfterHeader ?? headerValue(body.headers, "retry-after")),
            cached: throttle,
            baseDelayMs: opts.baseDelayMs,
            maxDelayMs: opts.maxDelayMs,
            random: opts.random,
          }),
          reason: "graphql_throttled",
        };
      }
      return { kind: "error", error: new Error(`GraphQL request failed: ${errorsMessage(errors, "throttled")}`) };
    }

    if (errors.length > 0) {
      return {
        kind: "error",
        error: new Error(`GraphQL request failed: ${errorsMessage(errors, `HTTP ${response.status}`)}`),
      };
    }

    return { kind: "success", data: body.data ?? {} };
  } catch (error) {
    const classified = classifyThrownError(error);
    if (classified.throttle) {
      rememberThrottle(admin, classified.throttle.cached);
      if (opts.attempt < opts.maxAttempts) {
        return {
          kind: "retry",
          waitMs: retryDelay({
            attempt: opts.attempt,
            retryAfterMs: classified.throttle.retryAfterMs,
            cached: classified.throttle.cached,
            baseDelayMs: opts.baseDelayMs,
            maxDelayMs: opts.maxDelayMs,
            random: opts.random,
          }),
          reason: "throttled",
        };
      }
      return {
        kind: "error",
        error: new Error(
          `GraphQL request failed: ${errorsMessage(classified.throttle.errors, "throttled after retries")}`,
        ),
      };
    }
    if (classified.errors.length > 0) {
      return {
        kind: "error",
        error: new Error(`GraphQL request failed: ${errorsMessage(classified.errors, "GraphQL error")}`),
      };
    }
    return {
      kind: "error",
      error:
        error instanceof Error ? error : new Error(typeof error === "string" ? error : "GraphQL request failed"),
    };
  }
}

/** Minimal admin GraphQL call with cost-aware throttling and retries. */
export async function gql(
  admin: AdminLike,
  query: string,
  variables?: Record<string, unknown>,
  options: GqlRetryOptions = {},
): Promise<Record<string, unknown>> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  // Adaptive pre-call wait from the live throttle status of the previous call
  // on this admin client. If the bucket is empty, wait for enough restore.
  if (typeof admin === "object" && admin !== null) {
    const cached = throttleCache.get(admin);
    if (cached) {
      const waitMs = computeThrottleWaitMs(cached, {
        fallbackMs: backoffDelayMs(1, baseDelayMs, maxDelayMs, random),
        maxDelayMs,
      });
      if (waitMs > 0) {
        logger.info("waiting before GraphQL call based on throttle status", { waitMs });
        await sleep(waitMs);
      }
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const outcome = await attemptGql(admin, query, variables, {
      attempt,
      maxAttempts,
      baseDelayMs,
      maxDelayMs,
      random,
    });
    if (outcome.kind === "success") return outcome.data;
    if (outcome.kind === "error") throw outcome.error;
    logger.warn("GraphQL request throttled, backing off", {
      attempt,
      maxAttempts,
      waitMs: outcome.waitMs,
      reason: outcome.reason,
    });
    await sleep(outcome.waitMs);
  }
  throw new Error("GraphQL request failed: exhausted retries");
}
