import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  InvertedIndex,
  Singleflight,
} from './05-inverted-index-singleflight.mjs';

describe('Lab 05: Inverted Index (BM25) and Singleflight Coalescing', () => {
  it('tokenizes text by lowercasing, stripping punctuation, and removing stop words', () => {
    assert.deepEqual(
      tokenize('The PostgreSQL GIN index, and the B-Tree!'),
      ['postgresql', 'gin', 'index', 'tree'],
    );
  });

  it('ranks documents with BM25 and updates cleanly on delete/reindex', () => {
    const index = new InvertedIndex();
    index.addDocument(
      'doc_1',
      'PostgreSQL Indexing Guide',
      'GIN indexes accelerate full text search queries in PostgreSQL databases.',
    );
    index.addDocument(
      'doc_2',
      'Redis Caching Patterns',
      'Singleflight prevents cache stampedes when Redis keys expire under load.',
    );
    index.addDocument(
      'doc_3',
      'PostgreSQL Transaction Isolation',
      'PostgreSQL uses MVCC snapshots. Full text search is covered elsewhere.',
    );

    const results = index.search('PostgreSQL GIN search');
    assert.equal(results.length, 2);
    assert.equal(
      results[0].id,
      'doc_1',
      'document containing rare term "gin" plus both other query terms must rank first',
    );
    assert.ok(results[0].score > results[1].score);

    // Removing doc_1 immediately removes it from search results
    assert.equal(index.removeDocument('doc_1'), true);
    const afterRemoval = index.search('gin');
    assert.deepEqual(afterRemoval, []);
  });

  it('coalesces concurrent callers for the same key and cleans up after completion', async () => {
    const sf = new Singleflight();
    let backendCalls = 0;

    const loadCounts = async (workspaceId) => {
      backendCalls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { workspaceId, total: 42, callNumber: backendCalls };
    };

    // 10 concurrent callers for the same key trigger only 1 backend query
    const results = await Promise.all(
      Array.from({ length: 10 }, () => sf.do('counts:acme', () => loadCounts('acme'))),
    );

    assert.equal(backendCalls, 1);
    assert.equal(sf.inflightCount, 0);
    for (const res of results) {
      assert.deepEqual(res, { workspaceId: 'acme', total: 42, callNumber: 1 });
    }

    // Distinct keys execute independently in parallel
    const [alpha, beta] = await Promise.all([
      sf.do('counts:alpha', () => loadCounts('alpha')),
      sf.do('counts:beta', () => loadCounts('beta')),
    ]);
    assert.equal(alpha.workspaceId, 'alpha');
    assert.equal(beta.workspaceId, 'beta');
    assert.equal(backendCalls, 3);
  });

  it('clears failed in-flight entries so subsequent retries can succeed', async () => {
    const sf = new Singleflight();
    let attempt = 0;

    const flaky = async () => {
      attempt++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (attempt === 1) throw new Error('temporary db blip');
      return 'recovered';
    };

    const [first, second] = await Promise.allSettled([
      sf.do('key', flaky),
      sf.do('key', flaky),
    ]);
    assert.equal(first.status, 'rejected');
    assert.equal(second.status, 'rejected');
    assert.equal(attempt, 1);
    assert.equal(sf.inflightCount, 0);

    const retryResult = await sf.do('key', flaky);
    assert.equal(retryResult, 'recovered');
    assert.equal(attempt, 2);
  });
});
