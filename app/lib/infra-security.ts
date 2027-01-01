/**
 * Infrastructure privacy/TLS safeguards.
 *
 * Production Postgres and object storage must be private and encrypted in
 * transit. We fail closed when a production deployment configuration points
 * at a non-TLS, non-loopback endpoint, while local development (docker-compose
 * on loopback) stays frictionless.
 */

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "127.0.0.1" || h.startsWith("127.");
}

function isProduction(env: string | undefined): boolean {
  return env === "production";
}

/**
 * Returns an error message when DATABASE_URL is not TLS-protected outside
 * loopback in production, otherwise null.
 */
export function databaseUrlSecurityProblem(
  databaseUrl: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string | null {
  if (!databaseUrl || !isProduction(nodeEnv)) return null;
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return "DATABASE_URL is not a valid URL";
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return "DATABASE_URL must use the postgres:// or postgresql:// scheme";
  }
  if (isLoopbackHost(url.hostname)) return null;
  const sslmode = (url.searchParams.get("sslmode") ?? "").toLowerCase();
  if (sslmode === "require" || sslmode === "verify-ca" || sslmode === "verify-full") return null;
  return "DATABASE_URL must enable TLS in production (sslmode=require, verify-ca, or verify-full)";
}

export function assertSecureDatabaseUrl(
  databaseUrl: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  const problem = databaseUrlSecurityProblem(databaseUrl, nodeEnv);
  if (problem) throw new Error(problem);
}

/**
 * Returns an error message when a custom S3-compatible endpoint is not HTTPS
 * outside loopback in production, otherwise null. An undefined endpoint uses
 * the AWS S3 HTTPS default and is always acceptable.
 */
export function storageEndpointSecurityProblem(
  endpoint: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): string | null {
  if (!endpoint || !isProduction(nodeEnv)) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "STORAGE_ENDPOINT is not a valid URL";
  }
  if (isLoopbackHost(url.hostname)) return null;
  if (url.protocol !== "https:") {
    return "STORAGE_ENDPOINT must use HTTPS in production";
  }
  return null;
}

export function assertSecureStorageEndpoint(
  endpoint: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  const problem = storageEndpointSecurityProblem(endpoint, nodeEnv);
  if (problem) throw new Error(problem);
}
