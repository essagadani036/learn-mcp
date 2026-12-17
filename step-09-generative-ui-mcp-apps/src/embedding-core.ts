// Embedding rules shared by the Worker (src/embed.ts) and the Node scripts
// (scripts/embed.ts, scripts/eval-retrieval.ts). Nothing here touches the
// network, so the test embedder runs in unit tests and CI with no Cloudflare
// login and no cost.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type Embedder = (texts: string[]) => Promise<number[][]>;

/**
 * Checks every vector before it is stored or compared: one vector per text,
 * exactly 1,024 finite numbers each. A wrong length is a configuration bug
 * (a different model, or a truncated response), and pgvector would reject the
 * row on insert anyway, so failing loudly here names the real problem.
 */
export function assertEmbeddings(
  texts: string[],
  vectors: unknown,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `The embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${texts.length} text(s).`,
    );
  }

  return vectors.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding ${index} has ${Array.isArray(vector) ? vector.length : "no"} dimensions; ${EMBEDDING_MODEL} must return ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    for (const value of vector) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(
          `Embedding ${index} contains a value that is not a finite number.`,
        );
      }
    }
    return vector as number[];
  });
}

// Words that carry no meaning for matching. Kept small on purpose: a small
// list is easy to check, and missing a stop word only adds a little noise.
const STOP_WORDS = new Set([
  "a", "about", "after", "again", "all", "am", "an", "and", "any", "are",
  "as", "at", "be", "because", "been", "before", "being", "between", "both",
  "but", "by", "can", "could", "did", "do", "does", "doing", "done", "each",
  "few", "for", "from", "further", "had", "has", "have", "having", "he",
  "her", "here", "hers", "him", "his", "how", "i", "if", "in", "into", "is",
  "it", "its", "just", "me", "might", "more", "most", "must", "my", "no",
  "nor", "not", "now", "of", "on", "once", "only", "or", "other", "our",
  "out", "over", "own", "same", "she", "should", "so", "some", "such",
  "than", "that", "the", "their", "them", "then", "there", "these", "they",
  "this", "those", "through", "to", "too", "under", "until", "up", "very",
  "was", "we", "were", "what", "when", "where", "which", "while", "who",
  "whom", "why", "will", "with", "would", "you", "your",
]);

// A deliberately rough stemmer: enough to treat "returns", "returned" and
// "return" as one word, which is what makes a word-overlap embedder a
// believable stand-in for a real one in tests.
function stem(word: string): string {
  let stemmed = word;
  if (stemmed.length > 4 && stemmed.endsWith("ies")) {
    stemmed = `${stemmed.slice(0, -3)}y`;
  } else if (stemmed.length > 5 && stemmed.endsWith("ing")) {
    stemmed = stemmed.slice(0, -3);
  } else if (stemmed.length > 4 && stemmed.endsWith("ed")) {
    stemmed = stemmed.slice(0, -2);
  } else if (stemmed.length > 4 && stemmed.endsWith("es")) {
    stemmed = stemmed.slice(0, -2);
  } else if (
    stemmed.length > 3 &&
    stemmed.endsWith("s") &&
    !stemmed.endsWith("ss")
  ) {
    stemmed = stemmed.slice(0, -1);
  }
  if (stemmed.length > 4 && stemmed.endsWith("e")) {
    stemmed = stemmed.slice(0, -1);
  }
  return stemmed;
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length) {
    throw new Error(
      `Cannot compare a ${left.length}-dimensional vector with a ${right.length}-dimensional one.`,
    );
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The deterministic test embedder: a hashed bag of stemmed words (plus each
 * long word's four-letter prefix, so "approve" and "approval" still meet),
 * projected into 1,024 dimensions and scaled to unit length.
 *
 * It knows nothing about meaning, so it is not a real embedding: it only
 * makes tests and CI exercise the real pgvector queries, thresholds and
 * row-level security without a network call or a Cloudflare login. The real
 * model is @cf/baai/bge-m3, and only its run measures retrieval quality.
 */
export function embedTextForTest(text: string): number[] {
  const features = new Map<string, number>();
  const add = (feature: string, weight: number) => {
    features.set(feature, (features.get(feature) ?? 0) + weight);
  };

  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (raw.length < 2 || STOP_WORDS.has(raw)) continue;
    const stemmed = stem(raw);
    add(`w:${stemmed}`, 1);
    if (stemmed.length >= 5) add(`p:${stemmed.slice(0, 4)}`, 0.35);
  }

  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const [feature, weight] of features) {
    const hash = fnv1a(feature);
    const index = hash % EMBEDDING_DIMENSIONS;
    const sign = (hash >>> 16) & 1 ? 1 : -1;
    vector[index] += sign * weight;
  }

  const norm = Math.sqrt(
    vector.reduce((sum, value) => sum + value * value, 0),
  );
  if (norm === 0) {
    // A text made only of stop words or punctuation still gets a unit vector,
    // so cosine distance never divides by zero.
    vector[0] = 1;
    return vector;
  }
  return vector.map((value) => value / norm);
}

export async function testEmbedder(texts: string[]): Promise<number[][]> {
  const vectors = texts.map((text) => embedTextForTest(text));
  return assertEmbeddings(texts, vectors);
}
