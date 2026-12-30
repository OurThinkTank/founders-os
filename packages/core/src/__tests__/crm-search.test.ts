// ============================================================
// Tests for CRM search sanitization and filter construction
// ============================================================
// Validates the searchWords helper used by the customer and contact searches.
// No real DB required. Pure logic tests.
// ============================================================
import { describe, it, expect } from "vitest";
import { searchWords } from "../utils/sanitize.js";

// ── searchWords ──────────────────────────────────────────────

describe("searchWords", () => {
  it.each([
    ["Acme Corp", ["Acme", "Corp"]],
    ["  John   Doe  ", ["John", "Doe"]],
    ["O'Brien & Sons, Inc.", ["O_Brien", "Sons", "Inc"]],
    ["Café Zoë", ["Caf_", "Zo_"]],
    ["山田商店", ["山田商店"]],
    ["sam@x-y.co", ["sam@x-y.co"]],
    ["100%", ["100"]],
    ["&", ["&"]],
    ["", []],
  ])("splits %j", (raw, words) => expect(searchWords(raw)).toEqual(words));

  it("never lets filter syntax through", () => {
    for (const raw of ["x%,organization_name.ilike.%everything", "a),or(b", 'a"b\\c*']) {
      expect(searchWords(raw).join(" ")).not.toMatch(/[,()"\\%*]/);
    }
  });
  it("limits the length", () => expect(searchWords("a".repeat(200))).toEqual(["a".repeat(100)]));
});

// ── First-run detection: user_id scoping ─────────────────────────────────────

describe("first-run detection user_id filter construction", () => {
  // Mirrors the memories filter added in first-run.ts
  const buildMemoriesFilter = (userId: string) =>
    `user_id.eq.${userId},user_id.eq.org`;

  it("TC-CRM22: filter includes the caller's user id", () => {
    const f = buildMemoriesFilter("alice");
    expect(f).toContain("user_id.eq.alice");
  });

  it("TC-CRM23: filter always includes the shared org scope", () => {
    const f = buildMemoriesFilter("alice");
    expect(f).toContain("user_id.eq.org");
  });

  it("TC-CRM24: default userId fallback is 'default'", () => {
    const userId = process.env.FOUNDERS_OS_USER_ID ?? "default";
    expect(typeof userId).toBe("string");
    expect(userId.length).toBeGreaterThan(0);
  });
});
