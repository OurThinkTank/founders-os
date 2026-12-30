// ============================================================
// Founders OS - Query result check
// ============================================================

/**
 * Throws if any query failed. Without this, a failed read looks the same
 * as an empty result, and the tool reports that nothing was found.
 */
export function requireOk(
  what: string,
  ...results: { error?: { message: string } | null }[]
): void {
  for (const { error } of results) {
    if (error) throw new Error(`Failed to load ${what}: ${error.message}`);
  }
}
