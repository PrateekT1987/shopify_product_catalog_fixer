import { describe, expect, it } from "vitest";
import { buildSystemPrompt, scanText } from "./guardrails";
import type { TextField } from "../text-fix/constants";

const FIELD: TextField = "description";

function scan(value: string, source: string[] = [], field: TextField = FIELD) {
  return scanText(value, source, field, );
}

describe("guardrail scanner", () => {
  it("flags materials that are not in the product data", () => {
    const flags = scan("Handmade from genuine leather with a solid oak frame.");
    const codes = flags.map((f) => f.code);
    expect(codes).toContain("material");
    expect(flags.some((f) => f.term === "genuine leather")).toBe(true);
    expect(flags.some((f) => f.term === "oak")).toBe(true);
  });

  it("flags ingredients, certifications and health claims", () => {
    const flags = scan("Enriched with vitamin E. FDA approved. Clinically proven to relieve pain. Vegan and cruelty-free.");
    const codes = new Set(flags.map((f) => f.code));
    expect(codes.has("ingredient")).toBe(true);
    expect(codes.has("certification")).toBe(true);
    expect(codes.has("health_claim")).toBe(true);
  });

  it("flags SKU-like identifiers", () => {
    const flags = scan("Model number SKU-4471, part no. AB-992.");
    expect(flags.some((f) => f.code === "sku")).toBe(true);
  });

  it("does not flag terms the merchant's own data already contains", () => {
    const flags = scan("Our genuine leather wallet, handmade in Italy.", ["genuine leather wallet", "Italy"]);
    expect(flags.every((f) => f.term !== "genuine leather")).toBe(true);
    expect(flags.some((f) => f.term === "handmade")).toBe(false); // not a banned term at all
  });

  it("word-boundary matching: wool does not match woolley", () => {
    expect(scan("The Woolley collection")).toHaveLength(0);
    expect(scan("Pure wool blend")).toHaveLength(1);
  });

  it("clean, data-grounded text passes with no flags", () => {
    const flags = scan("A practical tote bag with sturdy handles, offered in three colours.");
    expect(flags).toHaveLength(0);
  });

  it("attaches the field to every flag", () => {
    const flags = scanText("Sterling silver ring", [], "title");
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f.field === "title")).toBe(true);
    expect(flags.every((f) => f.message.length > 0)).toBe(true);
  });

  it("the system prompt states the strict rules and the tone", () => {
    const prompt = buildSystemPrompt("luxury", "Never use exclamation marks.");
    expect(prompt).toContain("luxury");
    expect(prompt).toContain("NEVER invent");
    expect(prompt).toContain("materials");
    expect(prompt).toContain("certifications");
    expect(prompt).toContain("SKU");
    expect(prompt).toContain("Never use exclamation marks.");
    expect(prompt).toContain("Prices, inventory");
  });

  it("the system prompt truncates long custom instructions", () => {
    const long = "x".repeat(700);
    const prompt = buildSystemPrompt("minimal", long);
    expect(prompt).toContain("x".repeat(600));
    expect(prompt).not.toContain("x".repeat(601));
  });
});
