// Turns what an AI client typed into an FTS5 query.
// Clients send sentences. Requiring every word (AND) would usually match nothing, so terms are
// joined with OR and BM25 ranks chunks that match more, and rarer, terms higher. Stopwords are
// dropped so OR doesn't match everything.

const STOPWORDS = new Set(
  // English
  ("the and for are was were what when where which who whom why how did does had has have about into from with that this these those " +
    "you your our out not but can could should would will any all its his her their there then than them they been being also just " +
    // Portuguese
    "que com para por uma uns umas dos das nos nas num numa pelo pela pelos pelas sobre como quando onde qual quais quem porque " +
    "foi foram era eram ser estar esta este esse essa isso isto aquele aquela meu minha seu sua nao sim mais muito tambem")
    .split(" "),
);

const MAX_TERMS = 16;

/** Lowercase words of 3+ letters or digits, without accents, stopwords or repeats. */
export function terms(input: string): string[] {
  const words = input
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)].slice(0, MAX_TERMS);
}

/**
 * The FTS5 MATCH expression for a query, or null when no searchable term is left.
 * Each term is a quoted prefix ("rail"*): only letters and digits survive, so nothing the
 * caller typed can break the FTS5 syntax.
 */
export function buildFtsQuery(input: string): string | null {
  const t = terms(input);
  return t.length ? t.map((w) => `"${w}"*`).join(" OR ") : null;
}
