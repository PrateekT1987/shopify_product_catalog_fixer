/** Shared (client-safe) limits for brand styles. No server imports here. */
export const STYLE_LIMITS = {
  nameMax: 60,
  promptMax: 400,
  marginMin: 0,
  marginMax: 45,
  supportedAspects: ["1:1", "4:5", "5:4", "3:4", "4:3", "16:9", "9:16"] as const,
};
