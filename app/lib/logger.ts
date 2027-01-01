/**
 * Structured JSON-line logger with mandatory secret redaction.
 *
 * Rule: no secrets or customer data in logs. Layers:
 *  - keys that look like credentials are replaced with "[REDACTED]"
 *  - keys that look like raw webhook payloads or customer PII (payload,
 *    customer*, email, phone, address, names, ...) are replaced wholesale so
 *    a webhook body can never leak into logs even when logged accidentally
 *  - strings that look like Shopify access tokens (shpat_/shpca_/shpou_/...)
 *    are scrubbed even when they appear in free text or nested payloads
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_DEPTH = 6;

const SECRET_KEY = /(secret|token|password|authorization|api[-_]?key|credential)/i;
// Payloads and customer PII must never be written to logs.
const PRIVATE_KEY =
  /(payload|raw[-_]?body|webhook[-_]?body|customer|email|phone|address|first[-_]?name|last[-_]?name|full[-_]?name|postal|zip|birth)/i;
const TOKEN_VALUE = /\bshp[a-z]{2,4}_[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_VALUE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[MAX_DEPTH]";
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) || PRIVATE_KEY.test(k) ? "[REDACTED]" : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    return value.replace(TOKEN_VALUE, "[REDACTED]").replace(EMAIL_VALUE, "[REDACTED]");
  }
  return value;
}

function currentLevel(): number {
  const configured = process.env.LOG_LEVEL;
  return configured && configured in ORDER ? ORDER[configured as LogLevel] : ORDER.info;
}

function emit(level: LogLevel, msg: string, data?: Record<string, unknown>) {
  if (ORDER[level] < currentLevel()) return;
  const safeMsg = String(msg).replace(TOKEN_VALUE, "[REDACTED]").replace(EMAIL_VALUE, "[REDACTED]");
  const entry = { ts: new Date().toISOString(), level, msg: safeMsg, ...(data ? (redact(data) as Record<string, unknown>) : {}) };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else console.log(line);
}

export const logger = {
  debug: (msg: string, data?: Record<string, unknown>) => emit("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => emit("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => emit("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => emit("error", msg, data),
};
