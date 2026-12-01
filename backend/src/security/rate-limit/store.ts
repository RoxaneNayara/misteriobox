/**
 * Armazenamento dos contadores do limitador (Issue #41).
 *
 * Contadores de janela fixa: `increment` soma 1 e devolve o total da janela atual de forma
 * atômica; a janela começa no primeiro incremento e expira sozinha. A implementação em memória
 * serve apenas para desenvolvimento e testes: em produção, várias instâncias serverless exigem um
 * armazenamento compartilhado (Upstash Redis, em etapa posterior).
 */
export interface CounterState {
  count: number;
  /** Momento (ms desde a época) em que a janela atual termina. */
  resetAt: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<CounterState>;
  get(key: string): Promise<CounterState | null>;
  reset(key: string): Promise<void>;
  /**
   * Métricas agregadas (risco R2): soma 1 ao campo `field` do hash `key`. Com `ttlSeconds`, define
   * também a expiração do hash **na mesma operação atômica** (o limitador pede isso só na primeira
   * escrita do dia por instância, ou de novo se ela falhar).
   */
  incrementMetric(key: string, field: string, ttlSeconds?: number): Promise<void>;
}

export type Clock = () => number;

/** Contadores em memória do processo (somente local e testes). */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly counters = new Map<string, CounterState>();

  constructor(private readonly now: Clock = Date.now) {}

  private current(key: string): CounterState | null {
    const state = this.counters.get(key);
    if (!state) return null;
    if (state.resetAt <= this.now()) {
      this.counters.delete(key);
      return null;
    }
    return state;
  }

  async increment(key: string, windowMs: number): Promise<CounterState> {
    const existing = this.current(key);
    const next = existing
      ? { count: existing.count + 1, resetAt: existing.resetAt }
      : { count: 1, resetAt: this.now() + windowMs };
    this.counters.set(key, next);
    return { ...next };
  }

  async get(key: string): Promise<CounterState | null> {
    const state = this.current(key);
    return state ? { ...state } : null;
  }

  async reset(key: string): Promise<void> {
    this.counters.delete(key);
  }

  private readonly metrics = new Map<string, { fields: Map<string, number>; expiresAt?: number }>();

  async incrementMetric(key: string, field: string, ttlSeconds?: number): Promise<void> {
    const hash = this.metrics.get(key) ?? { fields: new Map<string, number>() };
    hash.fields.set(field, (hash.fields.get(field) ?? 0) + 1);
    if (ttlSeconds !== undefined) hash.expiresAt = this.now() + ttlSeconds * 1000;
    this.metrics.set(key, hash);
  }

  /** Leitura das métricas agregadas (somente testes e desenvolvimento). */
  readMetrics(key: string): { fields: Record<string, number>; expiresAt?: number } | null {
    const hash = this.metrics.get(key);
    if (!hash) return null;
    return { fields: Object.fromEntries(hash.fields), expiresAt: hash.expiresAt };
  }
}
