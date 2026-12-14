// Vendored from recipes/secret-detection v1.0.0; keep byte-identical below this line.
// Literal-rule sensitivity classification over the three tiers. Pure and local: it depends on
// nothing but the input text and the rule set (no network, no filesystem, no provider).

import type { SensitivityRule, SensitivityTier } from "./types.ts";

// Higher rank wins when several rules match the same text.
const TIER_RANK: Readonly<Record<SensitivityTier, number>> = {
  standard: 0,
  personal: 1,
  restricted: 2,
};

/** The most sensitive tier among the rules whose literal appears in `text`; `standard` if none. */
export function classifySensitivity(
  text: string,
  rules: readonly SensitivityRule[],
): SensitivityTier {
  let tier: SensitivityTier = "standard";
  for (const rule of rules) {
    if (TIER_RANK[rule.tier] > TIER_RANK[tier] && text.includes(rule.literal)) {
      tier = rule.tier;
    }
  }
  return tier;
}

/** The more sensitive of two tiers, so separate checks combine with the highest winning. */
export function maxSensitivityTier(a: SensitivityTier, b: SensitivityTier): SensitivityTier {
  return TIER_RANK[b] > TIER_RANK[a] ? b : a;
}
