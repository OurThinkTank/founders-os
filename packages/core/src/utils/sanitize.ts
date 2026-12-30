// ============================================================
// Founders OS — Search Words
// ============================================================
// Search text goes into PostgREST filters such as:
//
//   .or(`organization_name.ilike.%${word}%,city.ilike.%${word}%`)
//
// There, commas separate clauses and parentheses start groups, so
// those characters must never come from the search text.
// ============================================================

/**
 * Splits a search into words that are safe inside an .or() ilike filter.
 * Apostrophes and accented letters become "_", which matches any one
 * character, so "O'Brien" also finds the curly form. A word with no plain
 * letters or digits, such as a Japanese name, is kept as it is.
 * Words that are only punctuation, such as "&", are left out.
 */
export function searchWords(raw: string, maxLen = 100): string[] {
  const words = raw
    .slice(0, maxLen)
    .normalize("NFC")
    .replace(/[,()"\\%*]/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/\.+$/, ""))
    .map((word) => (/[a-z0-9]/i.test(word) ? word.replace(/[^\x20-\x7e]|'/gu, "_") : word))
    .filter(Boolean);
  const named = words.filter((word) => /[\p{L}\p{N}]/u.test(word));
  return named.length > 0 ? named : words;
}
