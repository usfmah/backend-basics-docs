/**
 * Minimal Inversion of Control (IoC) Dependency Injection Container.
 *
 * Supports:
 * - Class providers with explicit constructor dependency tokens
 * - Factory providers and static value providers
 * - Singleton (default) and transient scopes
 * - Circular dependency detection with full resolution chain
 * - Non-destructive test double overrides and reset
 */

export class DIError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DIError';
  }
}

function tokenLabel(token) {
  if (typeof token === 'function') return token.name || '<anonymous class>';
  if (typeof token === 'symbol') return token.toString();
  return String(token);
}

export class Container {
  #providers = new Map();
  #overrides = new Map();
  #singletons = new Map();

  /**
   * Register a provider for a token.
   *
   * Provider shapes:
   * - `{ useClass: ClassCtor, deps?: Token[], scope?: 'singleton' | 'transient' }`
   * - `{ useFactory: (...deps) => instance, deps?: Token[], scope?: 'singleton' | 'transient' }`
   * - `{ useValue: any }`
   */
  register(token, provider) {
    if (!provider || typeof provider !== 'object') {
      throw new DIError(`Invalid provider for token "${tokenLabel(token)}"`);
    }
    const hasClass = 'useClass' in provider;
    const hasFactory = 'useFactory' in provider;
    const hasValue = 'useValue' in provider;
    if (Number(hasClass) + Number(hasFactory) + Number(hasValue) !== 1) {
      throw new DIError(
        `Provider for "${tokenLabel(token)}" must specify exactly one of useClass, useFactory, or useValue`,
      );
    }

    const scope = provider.scope ?? 'singleton';
    if (scope !== 'singleton' && scope !== 'transient') {
      throw new DIError(`Unsupported scope "${scope}" for "${tokenLabel(token)}"`);
    }

    this.#providers.set(token, { ...provider, scope });
    this.#singletons.delete(token);
    return this;
  }

  /**
   * Override an existing (or new) token with a test double without losing
   * the underlying production registration.
   */
  override(token, provider) {
    this.#overrides.set(token, { scope: 'singleton', ...provider });
    // Clear cached singletons so downstream dependents pick up the override.
    this.#singletons.clear();
    return this;
  }

  /**
   * Remove all test overrides and clear cached singletons.
   */
  resetOverrides() {
    this.#overrides.clear();
    this.#singletons.clear();
    return this;
  }

  resolve(token, stack = []) {
    const provider = this.#overrides.get(token) ?? this.#providers.get(token);
    if (!provider) {
      throw new DIError(`No provider registered for token "${tokenLabel(token)}"`);
    }

    if (stack.includes(token)) {
      const cycle = [...stack, token].map(tokenLabel).join(' -> ');
      throw new DIError(`Circular dependency detected: ${cycle}`);
    }

    if ('useValue' in provider) {
      return provider.useValue;
    }

    if (provider.scope === 'singleton' && this.#singletons.has(token)) {
      return this.#singletons.get(token);
    }

    const nextStack = [...stack, token];
    const deps = (provider.deps ?? []).map((depToken) =>
      this.resolve(depToken, nextStack),
    );

    const instance =
      'useClass' in provider
        ? new provider.useClass(...deps)
        : provider.useFactory(...deps);

    if (provider.scope === 'singleton') {
      this.#singletons.set(token, instance);
    }

    return instance;
  }
}
