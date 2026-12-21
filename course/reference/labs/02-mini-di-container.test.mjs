import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Container, DIError } from './02-mini-di-container.mjs';

const CONFIG = Symbol('CONFIG');
const CLOCK = Symbol('CLOCK');

class InMemoryRepo {
  constructor() {
    this.rows = [];
  }
  save(entry) {
    this.rows.push(entry);
    return entry;
  }
}

class RequestTracer {
  static counter = 0;
  constructor() {
    this.traceId = `trace_${++RequestTracer.counter}`;
  }
}

class DocumentService {
  constructor(repo, clock, config) {
    this.repo = repo;
    this.clock = clock;
    this.config = config;
  }

  create(title) {
    return this.repo.save({
      title,
      workspace: this.config.defaultWorkspace,
      createdAt: this.clock(),
    });
  }
}

describe('Lab 02: Mini DI Container', () => {
  it('resolves constructor dependencies and enforces singleton vs transient scopes', () => {
    RequestTracer.counter = 0;
    const container = new Container();

    container
      .register(CONFIG, { useValue: { defaultWorkspace: 'acme' } })
      .register(CLOCK, { useValue: () => '2026-01-01T00:00:00.000Z' })
      .register(InMemoryRepo, { useClass: InMemoryRepo, scope: 'singleton' })
      .register(RequestTracer, { useClass: RequestTracer, scope: 'transient' })
      .register(DocumentService, {
        useClass: DocumentService,
        deps: [InMemoryRepo, CLOCK, CONFIG],
      });

    const svcA = container.resolve(DocumentService);
    const svcB = container.resolve(DocumentService);
    assert.strictEqual(svcA, svcB, 'singleton services must share one instance');
    assert.strictEqual(svcA.repo, container.resolve(InMemoryRepo));

    const record = svcA.create('Quarterly Plan');
    assert.deepEqual(record, {
      title: 'Quarterly Plan',
      workspace: 'acme',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const tracer1 = container.resolve(RequestTracer);
    const tracer2 = container.resolve(RequestTracer);
    assert.notStrictEqual(
      tracer1,
      tracer2,
      'transient providers must construct a fresh instance per resolve',
    );
    assert.notEqual(tracer1.traceId, tracer2.traceId);
  });

  it('supports test double overrides and clean restoration', () => {
    const container = new Container();
    container
      .register(CONFIG, { useValue: { defaultWorkspace: 'prod' } })
      .register(CLOCK, { useValue: () => 'real-time' })
      .register(InMemoryRepo, { useClass: InMemoryRepo })
      .register(DocumentService, {
        useClass: DocumentService,
        deps: [InMemoryRepo, CLOCK, CONFIG],
      });

    // Warm the singleton cache before overriding
    const prodSvc = container.resolve(DocumentService);
    assert.equal(prodSvc.create('A').createdAt, 'real-time');

    const recorded = [];
    const fakeRepo = {
      save(entry) {
        recorded.push(entry);
        return { ...entry, mocked: true };
      },
    };

    container
      .override(InMemoryRepo, { useValue: fakeRepo })
      .override(CLOCK, { useValue: () => '2026-05-01T12:00:00.000Z' });

    const testSvc = container.resolve(DocumentService);
    const result = testSvc.create('Spec');
    assert.equal(result.mocked, true);
    assert.equal(result.createdAt, '2026-05-01T12:00:00.000Z');
    assert.equal(recorded.length, 1);

    container.resetOverrides();
    const restoredSvc = container.resolve(DocumentService);
    assert.equal(restoredSvc.create('B').createdAt, 'real-time');
  });

  it('detects circular dependencies and unknown tokens', () => {
    const container = new Container();

    class A {}
    class B {}
    container
      .register(A, { useClass: A, deps: [B] })
      .register(B, { useClass: B, deps: [A] });

    assert.throws(
      () => container.resolve(A),
      (err) => err instanceof DIError && /Circular dependency.*A -> B -> A/.test(err.message),
    );

    assert.throws(
      () => container.resolve('MISSING_DEP'),
      (err) => err instanceof DIError && /No provider registered/.test(err.message),
    );
  });
});
