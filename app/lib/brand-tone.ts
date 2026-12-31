/**
 * Per-shop brand tone setting applied to every text-fix generation request.
 */
import type { PrismaClient } from "@prisma/client";
import dbDefault from "../db.server";
import { BRAND_TONES, CUSTOM_INSTRUCTIONS_MAX, type BrandToneKey } from "./text-fix/constants";

type Db = PrismaClient | typeof dbDefault;

export interface BrandToneSetting {
  tone: BrandToneKey;
  customInstructions: string | null;
}

export function validateBrandTone(input: { tone?: unknown; customInstructions?: unknown }): { ok: true; value: BrandToneSetting } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const tone = String(input.tone ?? "").trim();
  if (!(BRAND_TONES as readonly string[]).includes(tone)) {
    errors.push(`tone must be one of: ${BRAND_TONES.join(", ")}`);
  }
  const custom = typeof input.customInstructions === "string" ? input.customInstructions.trim() : "";
  if (custom.length > CUSTOM_INSTRUCTIONS_MAX) {
    errors.push(`custom instructions must be ${CUSTOM_INSTRUCTIONS_MAX} characters or fewer`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { tone: tone as BrandToneKey, customInstructions: custom || null } };
}

export async function getBrandTone(shop: string, db: Db = dbDefault): Promise<BrandToneSetting> {
  const row = await db.brandTone.findUnique({ where: { shop } });
  if (!row) return { tone: "professional", customInstructions: null };
  const tone = (BRAND_TONES as readonly string[]).includes(row.tone) ? (row.tone as BrandToneKey) : "professional";
  return { tone, customInstructions: row.customInstructions };
}

export async function saveBrandTone(shop: string, value: BrandToneSetting, db: Db = dbDefault): Promise<BrandToneSetting> {
  await db.brandTone.upsert({
    where: { shop },
    create: { shop, tone: value.tone, customInstructions: value.customInstructions },
    update: { tone: value.tone, customInstructions: value.customInstructions },
  });
  return value;
}
