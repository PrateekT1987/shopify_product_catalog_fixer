import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { logger, redact } from "./logger";

const LEVELS = ["debug", "info", "warn", "error"] as const;

describe("redact()", () => {
  it("redacts values under credential-like keys at any depth", () => {
    const input = {
      shop: "acme.myshopify.com",
      session: { accessToken: "shpat_secretvalue123456", refreshToken: "shpou_refresh12345678" },
      SHOPIFY_API_SECRET: "abcdef",
      nested: [{ apiKey: "xyz", name: "fine" }],
    };
    const out = redact(input) as Record<string, unknown>;
    expect(out.shop).toBe("acme.myshopify.com");
    expect(out.session).toEqual({ accessToken: "[REDACTED]", refreshToken: "[REDACTED]" });
    expect(out.SHOPIFY_API_SECRET).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>[])[0]).toEqual({ apiKey: "[REDACTED]", name: "fine" });
  });

  it("scrubs Shopify token patterns inside free strings", () => {
    const out = redact({ msg: "token was shpat_16CharTokenValue here" }) as { msg: string };
    expect(out.msg).not.toMatch(/shpat_/);
    expect(out.msg).toContain("[REDACTED]");
  });

  it("leaves ordinary data untouched", () => {
    const input = { shop: "acme.myshopify.com", productId: "gid://shopify/Product/1", score: 42 };
    expect(redact(input)).toEqual(input);
  });

  it("redacts raw webhook payloads and customer PII keys at any depth", () => {
    const out = redact({
      topic: "customers/data_request",
      shop: "acme.myshopify.com",
      payload: { customer: { email: "buyer@example.com" }, orders_requested: [1] },
      customerId: "123",
      customerDataStored: false,
      nested: { email: "a@b.com", phone: "555", firstName: "Ada", safe: "ok" },
      rawBody: "{\"email\":\"x@y.com\"}",
    }) as Record<string, unknown>;
    expect(out.topic).toBe("customers/data_request");
    expect(out.shop).toBe("acme.myshopify.com");
    expect(out.payload).toBe("[REDACTED]");
    expect(out.customerId).toBe("[REDACTED]");
    expect(out.customerDataStored).toBe("[REDACTED]");
    expect(out.rawBody).toBe("[REDACTED]");
    expect(out.nested).toEqual({ email: "[REDACTED]", phone: "[REDACTED]", firstName: "[REDACTED]", safe: "ok" });
  });

  it("scrubs email addresses from strings (defense in depth for PII)", () => {
    const out = redact({ msg: "failed for buyer@example.com shpat_1234567890" }) as { msg: string };
    expect(out.msg).not.toContain("buyer@example.com");
    expect(out.msg).not.toContain("shpat_");
    expect(out.msg).toContain("[REDACTED]");
  });

  it("handles arrays, null and primitives", () => {
    expect(redact([1, "two", null])).toEqual([1, "two", null]);
    expect(redact(null)).toBe(null);
    expect(redact(7)).toBe(7);
  });
});

describe("logger", () => {
  const original = process.env.LOG_LEVEL;
  const captured: string[] = [];
  const origLog = console.log;
  const origError = console.error;

  beforeEach(() => {
    captured.length = 0;
    console.log = (line: string) => captured.push(line);
    console.error = (line: string) => captured.push(line);
  });

  afterEach(() => {
    process.env.LOG_LEVEL = original;
    console.log = origLog;
    console.error = origError;
  });

  it("emits valid JSON lines that pass ordinary fields through", () => {
    process.env.LOG_LEVEL = "info";
    logger.info("webhook processed", { topic: "app/uninstalled", shop: "acme.myshopify.com" });
    const parsed = JSON.parse(captured[0]);
    expect(parsed.level).toBe("info");
    expect(parsed.msg).toBe("webhook processed");
    expect(parsed.topic).toBe("app/uninstalled");
    expect(parsed.shop).toBe("acme.myshopify.com");
  });

  it("never writes a secret to the log line", () => {
    process.env.LOG_LEVEL = "debug";
    logger.debug("session loaded", { accessToken: "shpat_supersecretvalue1" });
    logger.debug("copy: shpat_supersecretvalue1");
    const joined = captured.join("\n");
    expect(joined).not.toContain("shpat_supersecretvalue1");
    expect(joined).toContain("[REDACTED]");
  });

  it("respects LOG_LEVEL filtering", () => {
    process.env.LOG_LEVEL = "warn";
    for (const level of LEVELS) logger[level]("msg-" + level);
    const levels = captured.map((line) => JSON.parse(line).level);
    expect(levels).toEqual(["warn", "error"]); // debug/info filtered out
  });

  it("routes errors to console.error", () => {
    process.env.LOG_LEVEL = "error";
    logger.error("boom", { code: 500 });
    const parsed = JSON.parse(captured[0]);
    expect(parsed.level).toBe("error");
    expect(parsed.msg).toBe("boom");
  });
});
