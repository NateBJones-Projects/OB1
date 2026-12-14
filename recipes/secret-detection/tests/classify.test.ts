import { assertEquals } from "jsr:@std/assert@1.0.19";
import { classifySensitivity, maxSensitivityTier } from "../classify.ts";

Deno.test("classify: returns standard when no rule matches", () => {
  assertEquals(classifySensitivity("plain synthetic text", []), "standard");
});

Deno.test("classify: returns standard for an empty rule set regardless of content", () => {
  assertEquals(classifySensitivity("synthetic RESTRICTED_MARKER", []), "standard");
});

Deno.test("classify: matches a personal rule literal", () => {
  assertEquals(
    classifySensitivity("synthetic PERSONAL_MARKER text", [
      { tier: "personal", literal: "PERSONAL_MARKER" },
    ]),
    "personal",
  );
});

Deno.test("classify: matches a restricted rule literal", () => {
  assertEquals(
    classifySensitivity("synthetic RESTRICTED_MARKER text", [
      { tier: "restricted", literal: "RESTRICTED_MARKER" },
    ]),
    "restricted",
  );
});

Deno.test("classify: lets the most sensitive of several matching rules win, in either order", () => {
  const rules = [
    { tier: "personal", literal: "PERSONAL_MARKER" },
    { tier: "restricted", literal: "RESTRICTED_MARKER" },
  ] as const;
  const text = "synthetic PERSONAL_MARKER and RESTRICTED_MARKER together";
  assertEquals(classifySensitivity(text, rules), "restricted");
  assertEquals(classifySensitivity(text, [...rules].reverse()), "restricted");
});

Deno.test("classify: does not downgrade once the most sensitive tier has matched", () => {
  const rules = [
    { tier: "restricted", literal: "RESTRICTED_MARKER" },
    { tier: "standard", literal: "STANDARD_MARKER" },
  ] as const;
  assertEquals(
    classifySensitivity("synthetic RESTRICTED_MARKER and STANDARD_MARKER", rules),
    "restricted",
  );
});

Deno.test("classify: ignores rules whose literal is absent from the text", () => {
  assertEquals(
    classifySensitivity("synthetic clean text", [
      { tier: "restricted", literal: "ABSENT_MARKER" },
    ]),
    "standard",
  );
});

Deno.test("classify: combines two tiers with the highest winning", () => {
  assertEquals(maxSensitivityTier("standard", "personal"), "personal");
  assertEquals(maxSensitivityTier("restricted", "personal"), "restricted");
  assertEquals(maxSensitivityTier("standard", "standard"), "standard");
});
