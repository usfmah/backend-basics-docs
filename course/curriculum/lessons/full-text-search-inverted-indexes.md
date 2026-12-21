## Prerequisites and Learning Objectives

Before starting this lesson, review [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees), [Query Execution, Cost Estimation, and EXPLAIN ANALYZE](/lesson/query-execution-explain-plans), and [Cache Stampedes, Stale Data, and Redis Internals and Failure Modes](/lesson/cache-stampedes-consistency-redis).

By the end of this lesson, you will be able to:

- Explain why SQL `LIKE '%phrase%'` defeats B-tree indexes and forces expensive full-table scans plus TOAST decompression.
- Design and trace an **inverted index** (term dictionary mapping normalized lexemes to sorted postings lists containing document IDs, term frequencies, and token positions).
- Trace every stage of a **text analysis pipeline**: character filtering, tokenization, case folding, stop-word removal, and stemming vs lemmatization.
- Execute **boolean `AND`/`OR` queries** via two-pointer postings intersections and **exact phrase queries** via positional offset matching.
- Derive and compute **TF-IDF** and **Okapi BM25** relevance scores, explaining why term-frequency saturation ($k_1$) and document-length normalization ($b$) beat raw word counts.
- Build and run a complete mini inverted-index and BM25 search engine from scratch in Node.js 24.

---

## The Motivating Engineering Problem: Why `LIKE '%term%'` Breaks Down

After Milestone 6, every `INDEXED` document in DocuFlow has its full text stored in `documents.extracted_text`—perhaps 20 KB to 500 KB of prose per PDF. Now users want a search bar: *"Find all documents in my workspace mentioning `incident response`."*

A developer who only knows basic SQL reaches for `ILIKE`:

```sql
SELECT id, title
FROM documents
WHERE workspace_id = 'ws_acme'
  AND status = 'INDEXED'
  AND (title ILIKE '%incident%' OR extracted_text ILIKE '%incident%');
```

Why does this query fall apart as soon as a workspace grows past a few thousand documents?

1. **B-trees cannot accelerate leading wildcards:** As you learned in [Database Storage Engines, WAL, and B-Tree Indexes](/lesson/storage-pages-wal-btrees), a B-tree sorts strings lexicographically from the **first character** (`"alpha"`, `"beta"`, `"incident..."`). A prefix query like `'incident%'` jumps straight to the `'i'` range. A substring query like `'%incident%'` could match `"an incident"`, `"post-incident"`, or `"zero-incident"`—words starting with `'a'`, `'p'`, `'z'`, or any character in the alphabet. Every single leaf page is eligible, so PostgreSQL discards the B-tree and performs an **$O(N)$ sequential scan**.
2. **TOAST decompression overhead:** Because `extracted_text` is large, PostgreSQL compresses and stores it out-of-line in TOAST pages. Running `ILIKE '%incident%'` forces PostgreSQL to read and decompress *every single document's entire text* on every search request.
3. **Zero linguistic awareness:** Searching for `running` fails to match `run` or `runs`. Searching for `incidents` fails to match `incident`.
4. **Zero relevance ranking:** `ILIKE` only produces a boolean (`true` or `false`). A 400-page manual that mentions `"incident"` once in a footnote ranks identically to a 2-page `"Incident Response Runbook"` whose title and first paragraph revolve around it.

Solving all four problems requires flipping the storage structure inside out: the **Inverted Index**.

---

## Forward Index vs Inverted Index

A regular database table is a **forward index**: it maps `documentId -> full text content`. Searching a forward index means opening every document and scanning its words.

An **inverted index** is like the alphabetical index at the back of a printed textbook. Instead of mapping documents to words, it maps **normalized terms (lexemes) -> the sorted list of documents (and word positions) where that term appears**.

```mermaid
flowchart LR
    subgraph Forward["Forward Index (Table Rows)"]
        D1["doc_1: 'Incident response runbook for database failover'"]
        D2["doc_2: 'Quarterly database backup verification'"]
        D3["doc_3: 'Post-incident review: failover latency'"]
    end

    subgraph Pipeline["Text Analysis Pipeline"]
        A["Filter -> Tokenize -> Lowercase -> Stop-words -> Stem"]
    end

    subgraph Inverted["Inverted Index (Dictionary -> Postings Lists)"]
        T1["'databas' -> [ (doc_1, tf=1, pos=[4]), (doc_2, tf=1, pos=[2]) ]"]
        T2["'failov'  -> [ (doc_1, tf=1, pos=[5]), (doc_3, tf=1, pos=[4]) ]"]
        T3["'incid'   -> [ (doc_1, tf=1, pos=[1]), (doc_3, tf=1, pos=[2]) ]"]
        T4["'respons' -> [ (doc_1, tf=1, pos=[2]) ]"]
    end

    Forward --> Pipeline
    Pipeline --> Inverted
```

An inverted index consists of two primary structures:
1. **The Term Dictionary (Vocabulary):** Stores every unique normalized term (lexeme) in the corpus—typically backed by a B-tree, hash table, or Finite State Transducer (FST)—together with its **document frequency** $df(t)$ (how many documents contain term $t$) and a pointer to its postings list.
2. **The Postings Lists:** For each term, a sorted array of **postings** ordered by `docId`. Each posting stores:
   - `docId`: the matching document identifier
   - `tf` (term frequency): how many times the term appeared in that document
   - `positions`: sorted integer offsets `[p1, p2, ...]` recording *where* in the document the term occurred (needed for phrase queries and proximity ranking)

Now finding every document containing `"incident"` no longer scans 1,000,000 documents—it does one $O(\log V)$ or $O(1)$ dictionary lookup for `"incid"` and reads only the compact postings list of matching IDs!

---

## The Text Analysis Pipeline

Raw human text is messy: `"Running PostgreSQL's Fail-Over (v17) — Incidents!"` must match a user typing `"run failover incident"`. Both **indexed documents** and **incoming search queries** pass through the *same* (or compatible) analysis pipeline so their terms collide in the dictionary.

```mermaid
flowchart LR
    Raw["Raw Text: 'Running Fail-Over (v17)!'"] --> CF["1. Character Filter (Unicode NFKC, strip HTML)"]
    CF --> Tok["2. Tokenizer (split word boundaries)"]
    Tok --> Low["3. Case Folding (lowercase)"]
    Low --> Stop["4. Stop-Word Filter (drop 'the', 'of', 'for')"]
    Stop --> Stem["5. Stemmer / Lemmatizer ('running' -> 'run')"]
    Stem --> Lex["Indexed Lexemes + Positions"]
```

### 1. Character Filtering
Operates on the raw character stream before splitting words:
- Applies Unicode normalization (e.g., NFKC) so visually identical characters map to the same code points.
- Strips HTML tags or control characters (such as stray `\0` bytes or PDF ligatures like `ﬁ` -> `fi`).

### 2. Tokenization
Breaks the character stream into discrete **tokens** along with their sequential **positions** (`0, 1, 2, ...`):
- `"Post-incident review: 2026"` -> `["Post", "incident", "review", "2026"]`.
- Good tokenizers handle domain edge cases thoughtfully: keeping email addresses (`ops@acme.com`), version numbers (`v17`), or hyphenated identifiers intact or emitting both compound and split tokens depending on search needs.

### 3. Case Folding (Lowercasing)
Normalizes `"Incident"`, `"INCIDENT"`, and `"incident"` to `"incident"` so searches are case-insensitive.

### 4. Stop-Word Removal
Common grammatical glue words (`"the"`, `"and"`, `"of"`, `"is"`, `"in"`, `"to"`) appear in almost every English document. Storing their postings lists bloats index size and slows down queries without distinguishing documents.

**Important subtlety:** Removing stop-words still preserves **position gaps**! Look at `"to be or not to be"` or `"flight to London"`:
- `"flight"` is at position `0`, `"to"` (stop-word) is skipped, `"london"` is at position `2`.
- Dropping stop-words shrinks index size, though modern engines (including Elasticsearch with default `standard` analyzer) often *keep* stop-words and rely on IDF weighting (below) so exact phrases like `"to be or not to be"` still work! PostgreSQL's `'english'` text search configuration strips English stop-words by default.

### 5. Stemming vs Lemmatization
Both reduce inflected word forms to a common root, with different trade-offs:
- **Stemming (algorithmic suffix stripping):** Uses fast, language-specific rules (such as the **Porter** or **Snowball** stemmer) to chop suffixes:
  - `"indexing"`, `"indexed"`, `"indexes"`, `"index"` -> `"index"`
  - `"operational"`, `"operations"`, `"operating"` -> `"oper"`
  - Notice `"oper"` is not a real English word—that is totally fine! Because queries go through the exact same stemmer, searching for `"operation"` also becomes `"oper"` and matches cleanly.
  - Fast and tiny in memory, occasionally **over-stems** (`"university"` and `"universe"` -> `"univers"`) or **under-stems** (`"ran"` vs `"run"`).
- **Lemmatization (morphological / dictionary analysis):** Uses vocabulary and part-of-speech rules to produce valid dictionary base words (**lemmas**): `"ran"` -> `"run"`, `"better"` -> `"good"`. More accurate linguistically, but significantly slower and requires language dictionaries.

---

## Executing Queries on Postings Lists

Because every postings list is **strictly sorted by `docId`**, search engines combine multiple query terms using classic merge algorithms rather than nested loops.

### Boolean `AND` (Two-Pointer Intersection)
Query: `database AND failover`.
- `postings("databas") = [1, 2, 9, 14, 20]`
- `postings("failov")  = [1, 3, 14, 25]`

Walk two pointers `i` and `j` forward simultaneously:
- `1 === 1` -> emit `doc_1`, advance both.
- `2 < 3` -> advance `i`.
- `9 > 3` -> advance `j` (`14`).
- `9 < 14` -> advance `i` (`14`).
- `14 === 14` -> emit `doc_14`, advance both.

Total time: **$O(|A| + |B|)$**! Even better, real search engines (Lucene, PostgreSQL GIN) add **skip pointers** so intersecting a rare term (50 postings) with a common term (500,000 postings) jumps past whole blocks in $O(|A| \log |B|)$.

### Boolean `OR` (Sorted Union)
Walk both pointers, always emitting the smaller `docId` and deduplicating equal IDs, also in $O(|A| + |B|)$.

### Exact Phrase Queries via Positional Intersection
Query: `"incident response"` (meaning `"incid"` immediately followed by `"respons"`).
1. First intersect the `docId`s of `"incid"` and `"respons"`.
2. For each candidate document in the intersection, take the two sorted position arrays:
   - `pos("incid")   = [1, 18, 42]`
   - `pos("respons") = [2, 31, 43]`
3. Run a two-pointer scan checking whether `posB === posA + 1`:
   - `1` and `2` -> `2 === 1 + 1` -> **Phrase match!**
   - Even proximity searches like `"incident" WITHIN 3 WORDS OF "runbook"` simply test `1 <= posB - posA <= 3`!

---

## Relevance Ranking: From TF-IDF to Okapi BM25

Finding *which* documents match is only half the job. If 5,000 documents contain `"database"` and `"failover"`, which 10 belong on page 1?

### Intuition 1: Term Frequency (TF)
A document mentioning `"failover"` 8 times is likely more about failover than a document mentioning it once.

### Intuition 2: Inverse Document Frequency (IDF)
Not all query words carry equal signal. If a user searches `"the database failover report"` across 10,000 corporate PDFs:
- `"report"` appears in 8,000 documents -> weak discriminator (low IDF).
- `"failover"` appears in only 12 documents -> strong discriminator (high IDF).

In **TF-IDF**, a term's weight multiplies its frequency in the document by the log-rarity across the corpus:

$$\text{IDF}(t) = \ln\left(\frac{N - df(t) + 0.5}{df(t) + 0.5} + 1\right)$$

where $N$ is the total number of documents in the corpus and $df(t)$ is the number of documents containing term $t$. (The `+ 0.5` and `+ 1` smoothing terms come from Lucene's BM25 variant, guaranteeing non-negative scores even when a term appears in more than half of all documents.)

### Why Raw TF-IDF Fails — and How Okapi BM25 Fixes It

Plain TF-IDF has two well-known flaws:

1. **Unbounded term frequency (keyword stuffing):** Is a document mentioning `"failover"` 100 times really 10x more relevant than one mentioning it 10 times? No—past a certain point, extra repetitions yield **diminishing returns**.
2. **Bias toward huge documents:** A 200-page PDF naturally contains more occurrences of every word than a crisp 1-page incident report, unfairly burying concise, focused documents.

**Okapi BM25** (Best Matching 25—the default ranking algorithm in Elasticsearch/Lucene and modern IR systems) solves both flaws with two tunable parameters:

$$\text{BM25}(D, Q) = \sum_{t \in Q} \text{IDF}(t) \cdot \frac{f(t, D) \cdot (k_1 + 1)}{f(t, D) + k_1 \cdot \left(1 - b + b \cdot \frac{|D|}{\text{avgdl}}\right)}$$

Let's unpack every piece so it feels completely transparent:
- $f(t, D)$: raw count of term $t$ in document $D$.
- $|D|$: total token length of document $D$, and $\text{avgdl}$: average token length across all documents in the corpus.
- **$k_1$ (saturation parameter, typically `1.2` to `1.5`):** Controls how fast term frequency saturates. As $f(t, D) \to \infty$, the fraction approaches an asymptote of $k_1 + 1$ (e.g., `2.2`). Going from 1 occurrence to 3 occurrences gives a big boost; going from 30 to 300 barely moves the needle!
- **$b$ (length normalization parameter, typically `0.75`, range `[0, 1]`):**
  - If $b = 0$: length normalization is disabled.
  - If $b = 1$: full length penalty proportional to $|D| / \text{avgdl}$.
  - At $b = 0.75$: a document twice as long as average gets a larger denominator, requiring proportionally more mentions of $t$ to outrank a concise document.
- **Field boosting:** In real document systems like DocuFlow, a match in `title` is far stronger evidence of relevance than a match buried in `extracted_text`. You multiply title term scores by a boost weight (e.g., `2.0x`–`3.0x`)—exactly analogous to PostgreSQL's `setweight(..., 'A')` vs `'B'` that we use in [PostgreSQL Full-Text Search vs Elasticsearch and Indexing Pipelines](/lesson/postgres-fts-vs-elasticsearch).

---

## Executable Local Experiment: Building an Inverted Index + BM25 Engine from Scratch

Let's write a complete, dependency-free search engine in Node.js 24 implementing:
1. A multi-stage text analyzer (lowercasing, tokenization, stop-word removal, lightweight suffix stemming)
2. An inverted index storing postings with `docId`, `tf`, and token `positions`
3. Exact phrase search via positional intersection
4. Okapi BM25 ranked search with title field boosting

- **Filename:** `mini-search-engine.mjs`
- **Dependencies:** Node.js 24 built-ins only
- **Command:** `node mini-search-engine.mjs`

**Build `full-text-search-inverted-indexes-lab.mjs` in order.** Modify the named file at the section indicated by its existing declarations. Every snippet is partial. Append each part to the previous one and preserve open scopes and indentation. Keep existing imports and add only those required by the first part. Do not run an incomplete file. After the final part, run the verification command shown in the surrounding lesson.

**Part 1 of 7 · mini-search-engine.mjs.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit establishes the file boundary and its initial dependencies. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
// mini-search-engine.mjs
// Run: node mini-search-engine.mjs

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'to', 'with',
]);

// Lightweight educational suffix stemmer (real engines use Snowball/Porter)
function lightStem(word) {
  if (word.length <= 3) return word;
  return word
    .replace(/(ingly|edly|ation|ments|ment|ing|ied|ies|ed|es|s)$/, (m) => {
      if (m === 'ies' || m === 'ied') return 'y';
      return '';
    });
}

function analyze(text) {
  const rawTokens = text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];

```

**Check this part.** Run: node mini-search-engine.mjs const STOP_WORDS = new Set([ Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-full-text-search-inverted-indexes-0212-practice-1" type="testing-challenge" title="Verify the failure boundary in full-text-search-inverted-indexes-lab.mjs"}
**Your task.** Trace one success and one failure through the unit you just added to `full-text-search-inverted-indexes-lab.mjs`. Identify which state can change before the response is sent, then add a focused assertion for the invariant that must still hold if the next I/O operation rejects.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 2 of 7 · const tokens = [];.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
  const tokens = [];
  for (let pos = 0; pos < rawTokens.length; pos++) {
    const raw = rawTokens[pos];
    if (STOP_WORDS.has(raw)) continue;
    const term = lightStem(raw);
    if (term.length > 0) {
      // Preserve original position so stop-words do not create false adjacencies
      tokens.push({ term, pos });
    }
  }
  return tokens;
}

class MiniSearchEngine {
  constructor({ k1 = 1.2, b = 0.75, titleBoost = 2.5 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.titleBoost = titleBoost;
    this.docs = new Map();       // docId -> { id, workspaceId, title, body, length }
    this.postings = new Map();   // term -> Map<docId, { tf, titleTf, positions }>
    this.totalLength = 0;
  }

  addDocument({ id, workspaceId, title, body }) {
    const titleTokens = analyze(title);
    const bodyTokens = analyze(body);
    // Offset body positions so a title-end word cannot form a phrase with body-start word
    const bodyOffset = titleTokens.length + 10;

```

**Check this part.** for (let pos = 0; pos < rawTokens.length; pos++) { const raw = rawTokens[pos]; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 3 of 7 · const length = titleTokens.length + bodyTokens.length;.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
    const length = titleTokens.length + bodyTokens.length;
    this.docs.set(id, { id, workspaceId, title, body, length });
    this.totalLength += length;

    const record = (term, pos, isTitle) => {
      if (!this.postings.has(term)) this.postings.set(term, new Map());
      const docMap = this.postings.get(term);
      if (!docMap.has(id)) docMap.set(id, { tf: 0, titleTf: 0, positions: [] });
      const posting = docMap.get(id);
      posting.tf += 1;
      if (isTitle) posting.titleTf += 1;
      posting.positions.push(pos);
    };

    for (const { term, pos } of titleTokens) record(term, pos, true);
    for (const { term, pos } of bodyTokens) record(term, pos + bodyOffset, false);
  }

  idf(term) {
    const N = this.docs.size;
    const df = this.postings.get(term)?.size ?? 0;
    return Math.log((N - df + 0.5) / (df + 0.5) + 1);
  }

  searchBM25(workspaceId, query) {
    const queryTerms = [...new Set(analyze(query).map((t) => t.term))];
    if (queryTerms.length === 0) return [];

    const avgdl = this.totalLength / Math.max(1, this.docs.size);
    const scores = new Map(); // docId -> score

```

**Check this part.** const length = titleTokens.length + bodyTokens.length; this.docs.set(id, { id, workspaceId, title, body, length }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 4 of 7 · for (const term of queryTerms) {.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
    for (const term of queryTerms) {
      const docMap = this.postings.get(term);
      if (!docMap) continue;
      const idfScore = this.idf(term);

      for (const [docId, posting] of docMap.entries()) {
        const doc = this.docs.get(docId);
        // Tenant isolation filter!
        if (doc.workspaceId !== workspaceId) continue;

        const weightedTf = (posting.tf - posting.titleTf) + posting.titleTf * this.titleBoost;
        const denom = weightedTf + this.k1 * (1 - this.b + this.b * (doc.length / avgdl));
        const termScore = idfScore * ((weightedTf * (this.k1 + 1)) / denom);
        scores.set(docId, (scores.get(docId) ?? 0) + termScore);
      }
    }

    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([docId, score]) => ({
        id: docId,
        title: this.docs.get(docId).title,
        score: Number(score.toFixed(4)),
      }));
  }

  searchExactPhrase(workspaceId, phrase) {
    const tokens = analyze(phrase);
    if (tokens.length === 0) return [];

```

**Check this part.** for (const term of queryTerms) { const docMap = this.postings.get(term); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::exercise{id="guided-full-text-search-inverted-indexes-0212-practice-2" type="testing-challenge" title="Verify the failure boundary in full-text-search-inverted-indexes-lab.mjs"}
**Your task.** Review the resource and failure paths assembled so far in `full-text-search-inverted-indexes-lab.mjs`. Add a test that simulates the named boundary failing once, and assert both the caller-visible result and that no resource, lock, or temporary state remains owned afterward.

**Constraints.** Use the lesson’s existing test framework. Keep the fixture isolated. Do not invoke external services or change public behavior to make the assertion pass.

**Acceptance criteria.** The test fails when the cleanup or invariant check is removed, passes after it is restored, and closes any handle it opens.

:::hint{title="Follow the awaited operation"}
Find the first awaited operation in the unit. Make its test double reject after acquisition or before commit, then inspect the cleanup branch.
:::

:::hint{title="Assert state as well as status"}
Query or inspect the fixture after the failure. A response code alone cannot prove that a row or resource was cleaned up.
:::

:::solution
Write the failure test around the existing operation, return a rejected promise from its injected dependency, then assert the domain or HTTP failure expected by the surrounding lesson. In a finally block, close the application or connection. Afterward query the isolated fixture and assert that the uncommitted row is absent or the acquired resource has been released. This solution intentionally leaves the exact method and fixture names to the test framework already introduced in this lesson.

**Why this works.** It proves the postcondition after failure and leaves production behavior unchanged. A mock-only test can prove control flow, while an integration test is needed to prove database rollback or pool cleanup.

**Verification.** Remove the cleanup or rollback temporarily and run only this test. Confirm it fails, restore the code, then run the lesson’s complete test command.
:::
::::

**Part 5 of 7 · Compute relative offsets from the first token in the phrase.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
    // Compute relative offsets from the first token in the phrase
    const basePos = tokens[0].pos;
    const firstMap = this.postings.get(tokens[0].term);
    if (!firstMap) return [];

    const matches = [];
    for (const [docId, firstPosting] of firstMap.entries()) {
      const doc = this.docs.get(docId);
      if (doc.workspaceId !== workspaceId) continue;

      // Candidate start positions in this document
      let validStarts = firstPosting.positions;
      for (let i = 1; i < tokens.length; i++) {
        const expectedDelta = tokens[i].pos - basePos;
        const nextPosting = this.postings.get(tokens[i].term)?.get(docId);
        if (!nextPosting) {
          validStarts = [];
          break;
        }
        const nextSet = new Set(nextPosting.positions);
        validStarts = validStarts.filter((p) => nextSet.has(p + expectedDelta));
        if (validStarts.length === 0) break;
      }

```

**Check this part.** Compute relative offsets from the first token in the phrase const basePos = tokens[0].pos; Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 6 of 7 · if (validStarts.length > 0) {.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
      if (validStarts.length > 0) {
        matches.push({ id: docId, title: doc.title, positions: validStarts });
      }
    }
    return matches;
  }
}

// --- Seed a small multi-tenant corpus ---
const engine = new MiniSearchEngine();

engine.addDocument({
  id: 'doc_1',
  workspaceId: 'ws_acme',
  title: 'Database Failover Incident Runbook',
  body: 'When the primary PostgreSQL database fails, trigger failover immediately and log the incident timeline.',
});
engine.addDocument({
  id: 'doc_2',
  workspaceId: 'ws_acme',
  title: 'Annual Engineering Handbook 2026',
  body: 'This long handbook covers onboarding, laptops, vacation policy, office badges, travel expenses, code style, meetings, and briefly notes that an incident happened once during a database upgrade years ago.',
});
engine.addDocument({
  id: 'doc_3',
  workspaceId: 'ws_acme',
  title: 'Incident Response Escalation Matrix',
  body: 'Severity 1 incidents require immediate incident response from the on-call backend engineer.',
});
engine.addDocument({
  id: 'doc_4',
```

**Check this part.** if (validStarts.length > 0) { matches.push({ id: docId, title: doc.title, positions: validStarts }); Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

**Part 7 of 7 · workspaceId: 'ws_other',.** Add this immediately after the preceding part in `full-text-search-inverted-indexes-lab.mjs`. This unit continues the same class, function, or executable flow. Keep all earlier declarations. The next unit relies on the names introduced here.

```js part=guided-full-text-search-inverted-indexes-0212
  workspaceId: 'ws_other',
  title: 'Secret Database Failover Keys',
  body: 'Confidential failover credentials belonging to another workspace.',
});

console.log('--- 1. BM25 Ranked Search: "database failovers" (ws_acme) ---');
console.log(engine.searchBM25('ws_acme', 'database failovers'));

console.log('\n--- 2. Exact Phrase Search: "incident response" (ws_acme) ---');
console.log(engine.searchExactPhrase('ws_acme', 'incident response'));

console.log('\n--- 3. Exact Phrase Search: "database incident" (should NOT match doc_1) ---');
console.log(engine.searchExactPhrase('ws_acme', 'database incident'));
```

**Check this part.** title: 'Secret Database Failover Keys', body: 'Confidential failover credentials belonging to another workspace.', Keep failure handling beside the operation it protects. Where the code awaits I/O, follow both the success path and the rejection path before continuing. Run the lesson’s stated check after the full file has been assembled.

::::complete-implementation{id="guided-full-text-search-inverted-indexes-0212" file="full-text-search-inverted-indexes-lab.mjs" title="Complete full-text-search-inverted-indexes-lab.mjs reference" assembled="true"}
The following reference is assembled from the ordered parts above. Compare it after completing the lesson’s verification step.

```js
// mini-search-engine.mjs
// Run: node mini-search-engine.mjs

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'to', 'with',
]);

// Lightweight educational suffix stemmer (real engines use Snowball/Porter)
function lightStem(word) {
  if (word.length <= 3) return word;
  return word
    .replace(/(ingly|edly|ation|ments|ment|ing|ied|ies|ed|es|s)$/, (m) => {
      if (m === 'ies' || m === 'ied') return 'y';
      return '';
    });
}

function analyze(text) {
  const rawTokens = text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];

  const tokens = [];
  for (let pos = 0; pos < rawTokens.length; pos++) {
    const raw = rawTokens[pos];
    if (STOP_WORDS.has(raw)) continue;
    const term = lightStem(raw);
    if (term.length > 0) {
      // Preserve original position so stop-words do not create false adjacencies
      tokens.push({ term, pos });
    }
  }
  return tokens;
}

class MiniSearchEngine {
  constructor({ k1 = 1.2, b = 0.75, titleBoost = 2.5 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.titleBoost = titleBoost;
    this.docs = new Map();       // docId -> { id, workspaceId, title, body, length }
    this.postings = new Map();   // term -> Map<docId, { tf, titleTf, positions }>
    this.totalLength = 0;
  }

  addDocument({ id, workspaceId, title, body }) {
    const titleTokens = analyze(title);
    const bodyTokens = analyze(body);
    // Offset body positions so a title-end word cannot form a phrase with body-start word
    const bodyOffset = titleTokens.length + 10;

    const length = titleTokens.length + bodyTokens.length;
    this.docs.set(id, { id, workspaceId, title, body, length });
    this.totalLength += length;

    const record = (term, pos, isTitle) => {
      if (!this.postings.has(term)) this.postings.set(term, new Map());
      const docMap = this.postings.get(term);
      if (!docMap.has(id)) docMap.set(id, { tf: 0, titleTf: 0, positions: [] });
      const posting = docMap.get(id);
      posting.tf += 1;
      if (isTitle) posting.titleTf += 1;
      posting.positions.push(pos);
    };

    for (const { term, pos } of titleTokens) record(term, pos, true);
    for (const { term, pos } of bodyTokens) record(term, pos + bodyOffset, false);
  }

  idf(term) {
    const N = this.docs.size;
    const df = this.postings.get(term)?.size ?? 0;
    return Math.log((N - df + 0.5) / (df + 0.5) + 1);
  }

  searchBM25(workspaceId, query) {
    const queryTerms = [...new Set(analyze(query).map((t) => t.term))];
    if (queryTerms.length === 0) return [];

    const avgdl = this.totalLength / Math.max(1, this.docs.size);
    const scores = new Map(); // docId -> score

    for (const term of queryTerms) {
      const docMap = this.postings.get(term);
      if (!docMap) continue;
      const idfScore = this.idf(term);

      for (const [docId, posting] of docMap.entries()) {
        const doc = this.docs.get(docId);
        // Tenant isolation filter!
        if (doc.workspaceId !== workspaceId) continue;

        const weightedTf = (posting.tf - posting.titleTf) + posting.titleTf * this.titleBoost;
        const denom = weightedTf + this.k1 * (1 - this.b + this.b * (doc.length / avgdl));
        const termScore = idfScore * ((weightedTf * (this.k1 + 1)) / denom);
        scores.set(docId, (scores.get(docId) ?? 0) + termScore);
      }
    }

    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([docId, score]) => ({
        id: docId,
        title: this.docs.get(docId).title,
        score: Number(score.toFixed(4)),
      }));
  }

  searchExactPhrase(workspaceId, phrase) {
    const tokens = analyze(phrase);
    if (tokens.length === 0) return [];

    // Compute relative offsets from the first token in the phrase
    const basePos = tokens[0].pos;
    const firstMap = this.postings.get(tokens[0].term);
    if (!firstMap) return [];

    const matches = [];
    for (const [docId, firstPosting] of firstMap.entries()) {
      const doc = this.docs.get(docId);
      if (doc.workspaceId !== workspaceId) continue;

      // Candidate start positions in this document
      let validStarts = firstPosting.positions;
      for (let i = 1; i < tokens.length; i++) {
        const expectedDelta = tokens[i].pos - basePos;
        const nextPosting = this.postings.get(tokens[i].term)?.get(docId);
        if (!nextPosting) {
          validStarts = [];
          break;
        }
        const nextSet = new Set(nextPosting.positions);
        validStarts = validStarts.filter((p) => nextSet.has(p + expectedDelta));
        if (validStarts.length === 0) break;
      }

      if (validStarts.length > 0) {
        matches.push({ id: docId, title: doc.title, positions: validStarts });
      }
    }
    return matches;
  }
}

// --- Seed a small multi-tenant corpus ---
const engine = new MiniSearchEngine();

engine.addDocument({
  id: 'doc_1',
  workspaceId: 'ws_acme',
  title: 'Database Failover Incident Runbook',
  body: 'When the primary PostgreSQL database fails, trigger failover immediately and log the incident timeline.',
});
engine.addDocument({
  id: 'doc_2',
  workspaceId: 'ws_acme',
  title: 'Annual Engineering Handbook 2026',
  body: 'This long handbook covers onboarding, laptops, vacation policy, office badges, travel expenses, code style, meetings, and briefly notes that an incident happened once during a database upgrade years ago.',
});
engine.addDocument({
  id: 'doc_3',
  workspaceId: 'ws_acme',
  title: 'Incident Response Escalation Matrix',
  body: 'Severity 1 incidents require immediate incident response from the on-call backend engineer.',
});
engine.addDocument({
  id: 'doc_4',
  workspaceId: 'ws_other',
  title: 'Secret Database Failover Keys',
  body: 'Confidential failover credentials belonging to another workspace.',
});

console.log('--- 1. BM25 Ranked Search: "database failovers" (ws_acme) ---');
console.log(engine.searchBM25('ws_acme', 'database failovers'));

console.log('\n--- 2. Exact Phrase Search: "incident response" (ws_acme) ---');
console.log(engine.searchExactPhrase('ws_acme', 'incident response'));

console.log('\n--- 3. Exact Phrase Search: "database incident" (should NOT match doc_1) ---');
console.log(engine.searchExactPhrase('ws_acme', 'database incident'));
```
::::
### Expected Output

```text
--- 1. BM25 Ranked Search: "database failovers" (ws_acme) ---
[
  { id: 'doc_1', title: 'Database Failover Incident Runbook', score: 1.7596 },
  { id: 'doc_2', title: 'Annual Engineering Handbook 2026', score: 0.2768 }
]

--- 2. Exact Phrase Search: "incident response" (ws_acme) ---
[
  {
    id: 'doc_3',
    title: 'Incident Response Escalation Matrix',
    positions: [ 0, 19 ]
  }
]

--- 3. Exact Phrase Search: "database incident" (should NOT match doc_1) ---
[]
```

Look at everything working together in 150 lines of plain JavaScript:
- Searching `"database failovers"` (plural) stemmed to `"failov"` and matched `"failover"` in `doc_1`.
- `doc_1` outranked `doc_2` decisively (`1.7596` vs `0.2768`) thanks to matching both terms, shorter document length, and the `titleBoost` multiplier.
- `doc_4` (from `ws_other`) was completely excluded even though it matched both `"database"` and `"failover"`.
- Phrase search `"incident response"` matched `doc_3` at both title position `0` and body position `19` (after the 10-position title/body gap), while `"database incident"` returned `[]` because those words were never adjacent.

---

## Common Mistakes and Production Failure Scenarios

1. **Analyzer mismatch between index time and query time:** If you index documents with an English stemmer (`"indexing"` -> `"index"`) but query with a `'simple'` (unstemmed) analyzer (`"indexing"` stays `"indexing"`), searches silently return zero results! Always match your index and query text configurations.
2. **Global IDF leakage across tenants (subtle privacy edge case):** Notice in our mini engine that `idf(term)` was computed across *all* documents in the index, including `ws_other`. In high-security multi-tenant systems, global IDF can theoretically leak whether a rare secret word exists in another tenant's documents (a statistical side channel). For most SaaS applications this is negligible, while ultra-sensitive tenants use per-tenant indexes or strict workspace scoping.
3. **Forgetting position gaps between separate fields:** If you concatenate `title || ' ' || body` without a gap, a title ending in `"Incident"` and a body starting with `"Response..."` falsely match the exact phrase `"incident response"`! (In PostgreSQL, `setweight(to_tsvector(...), 'A') || setweight(to_tsvector(...), 'B')` automatically keeps positions contiguous, whereas separate fields in Elasticsearch apply a default `position_increment_gap: 100`.)
4. **Ignoring index bloat from junk tokens:** Indexing raw base64 blobs, UUIDs, or minified JavaScript extracted from PDFs explodes the term dictionary with millions of unique garbage tokens, destroying RAM efficiency. Cap extracted text length and sanitize binary artifacts before indexing.

---

## Exercises and Knowledge Checks

1. **BM25 Saturation Proof:** Using `mini-search-engine.mjs`, duplicate the word `"database"` 50 times inside `doc_2.body` and re-run query 1 (`"database failovers"`). Does `doc_2` manage to beat `doc_1`? Explain mathematically why $k_1$ and IDF protected the ranking.
2. **Proximity Search:** Extend `MiniSearchEngine` with `searchNear(workspaceId, termA, termB, maxDistance)` that returns documents where `termA` and `termB` appear within `maxDistance` tokens of each other (in either order). Test it on `"primary"` and `"failover"` with `maxDistance = 5`.
3. **Two-Pointer Intersection:** Write a standalone function `intersectSorted(a, b)` that intersects two sorted integer arrays in $O(|a| + |b|)$ without allocating a `Set`, and benchmark it against `Set` lookup on two 100,000-element arrays.
4. **Stop-Word Position Gap:** Why did `analyze()` record `pos` from the loop index of `rawTokens` *before* skipping stop-words instead of incrementing a separate counter only for non-stop words? Give a concrete phrase query that would produce a false positive if you removed the gap.

---

## References and Further Reading

- [Introduction to Information Retrieval — Manning, Raghavan, Schütze (Stanford NLP, free online textbook)](https://nlp.stanford.edu/IR-book/)
- [The Probabilistic Relevance Framework: BM25 and Beyond (Robertson & Zaragoza)](https://www.staff.city.ac.uk/~sbrp622/papers/foundations_bm25_review.pdf)
- [Snowball Stemming Algorithms](https://snowballstem.org/)
- [PostgreSQL Full Text Search Documentation](https://www.postgresql.org/docs/current/textsearch.html)
