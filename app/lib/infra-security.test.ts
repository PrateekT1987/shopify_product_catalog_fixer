import { describe, expect, it } from "vitest";
import {
  assertSecureDatabaseUrl,
  assertSecureStorageEndpoint,
  databaseUrlSecurityProblem,
  isLoopbackHost,
  storageEndpointSecurityProblem,
} from "./infra-security";

describe("infrastructure privacy/TLS checks", () => {
  it("recognises loopback hosts", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("db.example.com")).toBe(false);
  });

  it("requires TLS for production Postgres outside loopback", () => {
    expect(databaseUrlSecurityProblem("postgresql://u:p@db.example.com:5432/app", "production")).toMatch(/TLS/);
    expect(databaseUrlSecurityProblem("postgresql://u:p@db.example.com:5432/app?sslmode=disable", "production")).toMatch(/TLS/);
    expect(databaseUrlSecurityProblem("postgresql://u:p@db.example.com:5432/app?sslmode=require", "production")).toBeNull();
    expect(databaseUrlSecurityProblem("postgresql://u:p@db.example.com:5432/app?sslmode=verify-full", "production")).toBeNull();
    expect(() => assertSecureDatabaseUrl("postgresql://u:p@db.example.com:5432/app", "production")).toThrow();
  });

  it("allows loopback and non-production development URLs", () => {
    expect(databaseUrlSecurityProblem("postgresql://u:p@localhost:5432/app", "production")).toBeNull();
    expect(databaseUrlSecurityProblem("postgresql://u:p@db.example.com:5432/app", "development")).toBeNull();
    expect(databaseUrlSecurityProblem(undefined, "production")).toBeNull();
  });

  it("requires HTTPS for a custom storage endpoint in production", () => {
    expect(storageEndpointSecurityProblem("http://s3.example.com", "production")).toMatch(/HTTPS/);
    expect(storageEndpointSecurityProblem("https://s3.example.com", "production")).toBeNull();
    expect(storageEndpointSecurityProblem("http://localhost:9090", "production")).toBeNull();
    expect(storageEndpointSecurityProblem("http://localhost:9090", "development")).toBeNull();
    expect(storageEndpointSecurityProblem(undefined, "production")).toBeNull();
    expect(() => assertSecureStorageEndpoint("http://s3.example.com", "production")).toThrow();
  });
});
