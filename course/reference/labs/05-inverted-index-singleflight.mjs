const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from',
  'in', 'into', 'is', 'it', 'no', 'not', 'of', 'on', 'or', 'such', 'that',
  'the', 'their', 'then', 'there', 'these', 'they', 'this', 'to', 'was',
  'will', 'with',
]);

export function tokenize(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

/**
 * In-memory inverted index with Okapi BM25 ranking.
 * Demonstrates the core mechanics behind PostgreSQL GIN indexes and Elasticsearch.
 */
export class InvertedIndex {
  #postings = new Map(); // term -> Map<docId, termFrequency>
  #docLengths = new Map(); // docId -> tokenCount
  #docs = new Map(); // docId -> { id, title, text }
  #totalTokens = 0;

  constructor({ k1 = 1.5, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
  }

  get size() {
    return this.#docs.size;
  }

  addDocument(id, title, text = '') {
    if (this.#docs.has(id)) {
      this.removeDocument(id);
    }

    const tokens = tokenize(`${title} ${text}`);
    this.#docs.set(id, { id, title, text });
    this.#docLengths.set(id, tokens.length);
    this.#totalTokens += tokens.length;

    const termCounts = new Map();
    for (const term of tokens) {
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
    }

    for (const [term, tf] of termCounts) {
      let postingList = this.#postings.get(term);
      if (!postingList) {
        postingList = new Map();
        this.#postings.set(term, postingList);
      }
      postingList.set(id, tf);
    }
  }

  removeDocument(id) {
    if (!this.#docs.has(id)) return false;
    const prevLength = this.#docLengths.get(id) ?? 0;
    this.#totalTokens -= prevLength;
    this.#docLengths.delete(id);
    this.#docs.delete(id);

    for (const [term, postingList] of this.#postings) {
      postingList.delete(id);
      if (postingList.size === 0) {
        this.#postings.delete(term);
      }
    }
    return true;
  }

  search(query, { limit = 10 } = {}) {
    const queryTerms = Array.from(new Set(tokenize(query)));
    if (queryTerms.length === 0 || this.#docs.size === 0) return [];

    const N = this.#docs.size;
    const avgDocLen = this.#totalTokens / N || 1;
    const scores = new Map();

    for (const term of queryTerms) {
      const postingList = this.#postings.get(term);
      if (!postingList) continue;

      const df = postingList.size;
      // BM25+ smoothed IDF ensures non-negative weights even in tiny corpora
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const [docId, tf] of postingList) {
        const docLen = this.#docLengths.get(docId) ?? 0;
        const numerator = tf * (this.k1 + 1);
        const denominator =
          tf + this.k1 * (1 - this.b + this.b * (docLen / avgDocLen));
        const bm25TermScore = idf * (numerator / denominator);
        scores.set(docId, (scores.get(docId) ?? 0) + bm25TermScore);
      }
    }

    return Array.from(scores.entries())
      .map(([id, score]) => ({
        id,
        title: this.#docs.get(id).title,
        score: Number(score.toFixed(6)),
      }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);
  }
}

/**
 * Singleflight request coalescer.
 * Deduplicates concurrent expensive lookups for the same key to prevent cache stampedes.
 */
export class Singleflight {
  #inflight = new Map();

  async do(key, workFn) {
    if (this.#inflight.has(key)) {
      return this.#inflight.get(key);
    }

    const promise = Promise.resolve()
      .then(() => workFn())
      .finally(() => {
        this.#inflight.delete(key);
      });

    this.#inflight.set(key, promise);
    return promise;
  }

  get inflightCount() {
    return this.#inflight.size;
  }
}
